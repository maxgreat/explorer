// Mock Tauri backend for the headless UI harness — injected at document start, before the app.
// Provides window.__TAURI__.core = { invoke, Channel } over an in-memory filesystem rooted at
// /Users/test, following the command contract in SPEC.md ("Commands"), and window.__mock so
// scenarios can inspect calls, change the filesystem and tune search timing.
//
// Contract fidelity: every invoke() validates that the argument keys are EXACTLY the documented
// camelCase keys (and value types). A violation rejects with an Error naming the command and keys
// and is reported to the native harness, which fails the run — this catches JS⇄Rust drift.
// Backend errors reject with a plain string, like Tauri does for Result<T, String>.
(() => {
  'use strict';

  const HOME = '/Users/test';
  const MAX_RESULTS = 50_000;
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const PERMISSION_HINT = ' — grant access in System Settings › Privacy & Security';

  const DEFAULT_OPTIONS = Object.freeze({
    latencyMs: 0, // delay before an invoke() settles
    batchSize: 200, // entries per search "batch" event
    batchDelayMs: 10, // delay before each search event
    leakAfterCancel: false, // a cancelled search still delivers one late batch (race simulation)
    leakDelayMs: 500, // … that long after the cancel, followed by its "done" event
    slowPaths: null, // { "<path arg>": extraMs } added to list_dir / dir_stamp for those paths
  });

  /** An error the real backend would return; invoke() rejects with its message string. */
  class BackendError extends Error {}

  // ================================================================== Channel

  let nextChannelId = 1;

  /** Same surface as @tauri-apps/api/core Channel: id, onmessage (get/set), toJSON. */
  class Channel {
    #onmessage = () => {};

    constructor(onmessage) {
      this.id = nextChannelId++;
      if (onmessage) this.onmessage = onmessage;
    }

    set onmessage(handler) {
      this.#onmessage = handler;
    }

    get onmessage() {
      return this.#onmessage;
    }

    toJSON() {
      return `__CHANNEL__:${this.id}`;
    }
  }

  // ================================================================== command contract

  const is = {
    string: (v) => typeof v === 'string',
    bool: (v) => typeof v === 'boolean',
    u32: (v) => Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff,
    strings: (v) => Array.isArray(v) && v.every((s) => typeof s === 'string'),
    channel: (v) => v instanceof Channel,
  };

  /** Exact JS argument keys (and value checks) of every backend command. */
  const CONTRACT = {
    list_dir: { path: is.string },
    dir_stamp: { path: is.string },
    search: {
      tabId: is.u32,
      root: is.string,
      query: is.string,
      recursive: is.bool,
      includeDirs: is.bool,
      showHidden: is.bool,
      onEvent: is.channel,
    },
    cancel_search: { tabId: is.u32 },
    open_path: { path: is.string },
    move_items: { paths: is.strings, destDir: is.string },
    places: {},
  };

  const brief = (value) => {
    if (value instanceof Channel) return 'Channel';
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  };

  /** Throws an Error naming the command and the offending keys unless `args` matches exactly. */
  function validateArgs(cmd, args = {}) {
    const schema = CONTRACT[cmd];
    if (!schema) throw new Error(`invoke("${cmd}"): unknown command; known: ${Object.keys(CONTRACT).join(', ')}`);
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      throw new Error(`invoke("${cmd}"): args must be an object, got ${brief(args)}`);
    }
    const expected = Object.keys(schema);
    const unknown = Object.keys(args).filter((k) => !Object.hasOwn(schema, k));
    const missing = expected.filter((k) => !Object.hasOwn(args, k));
    const invalid = expected.filter((k) => Object.hasOwn(args, k) && !schema[k](args[k]));
    if (!unknown.length && !missing.length && !invalid.length) return;
    const problems = [];
    if (unknown.length) problems.push(`unknown keys [${unknown.join(', ')}]`);
    if (missing.length) problems.push(`missing keys [${missing.join(', ')}]`);
    if (invalid.length) problems.push(`invalid values ${invalid.map((k) => `${k}=${brief(args[k])}`).join(', ')}`);
    throw new Error(`invoke("${cmd}"): ${problems.join('; ')}; expected exactly {${expected.join(', ')}}`);
  }

  // ================================================================== paths

  /** Like expand_path + normalization: trims, expands ~, resolves . and .., strips trailing /. */
  function normalizePath(input) {
    let path = String(input).trim();
    if (path === '~' || path.startsWith('~/')) path = HOME + path.slice(1);
    if (!path.startsWith('/')) throw new BackendError(`Not an absolute path: ${String(input).trim()}`);
    const parts = [];
    for (const segment of path.split('/')) {
      if (segment === '..') parts.pop();
      else if (segment && segment !== '.') parts.push(segment);
    }
    return `/${parts.join('/')}`;
  }

  const parentOf = (path) => path.slice(0, path.lastIndexOf('/')) || '/';
  const baseName = (path) => path.slice(path.lastIndexOf('/') + 1);
  const joinPath = (dir, name) => (dir === '/' ? `/${name}` : `${dir}/${name}`);

  // ================================================================== in-memory filesystem
  // Node: { name, dir, pkg, link, ufHidden, locked, size, modified, lastOpened, rev, children }

  let root = null; // filesystem root node, rebuilt by reset()
  let state = null; // calls, options and running searches, rebuilt by reset()

  function makeNode(name, props = {}) {
    const dir = Boolean(props.dir || props.pkg);
    return {
      name,
      dir,
      pkg: Boolean(props.pkg),
      link: Boolean(props.link),
      ufHidden: Boolean(props.ufHidden),
      locked: Boolean(props.locked),
      size: dir ? null : props.size ?? 0,
      modified: props.modified ?? Date.now(),
      lastOpened: props.lastOpened ?? null,
      rev: 0,
      children: dir ? new Map() : null,
    };
  }

  /** Node at a normalized absolute path, or null. */
  function lookup(path) {
    let node = root;
    for (const segment of path.split('/')) {
      if (!segment) continue;
      node = node.children?.get(segment);
      if (!node) return null;
    }
    return node;
  }

  /** Creates the node at `path` (and missing parent folders) without touching timestamps. */
  function insert(path, props) {
    const parentPath = parentOf(path);
    let parent = lookup(parentPath);
    if (!parent) parent = insert(parentPath, { dir: true });
    if (!parent.dir) throw new Error(`mock fs: parent of ${path} is not a folder`);
    const node = makeNode(baseName(path), props);
    parent.children.set(node.name, node);
    parent.rev++;
    return node;
  }

  /** Records a change of a folder's contents (what bumps its mtime and so its dir_stamp). */
  function touchDir(node) {
    node.modified = Date.now();
    node.rev++;
  }

  const isHidden = (node) => node.name.startsWith('.') || node.ufHidden;
  const isFolder = (node) => node.dir && !node.pkg;

  /** Entry exactly as the Rust backend serializes it (camelCase). */
  function toEntry(node, path) {
    return {
      name: node.name,
      path,
      isDir: node.dir,
      isPackage: node.pkg,
      isSymlink: node.link,
      isHidden: isHidden(node),
      size: node.dir ? null : node.size,
      modified: node.modified,
      lastOpened: node.lastOpened,
    };
  }

  const entriesOf = (path, node) => [...node.children.values()].map((child) => toEntry(child, joinPath(path, child.name)));

  // ================================================================== seed content

  /** Realistic home folder for tests and screenshots; dates are relative to `now`. */
  function buildFs(now) {
    root = makeNode('', { dir: true, modified: now - 400 * DAY });
    const ago = (days) => (days == null ? null : Math.round(now - days * DAY));
    const at = (path) => normalizePath(path);
    const dir = (path, modifiedDays, extra = {}) => insert(at(path), { dir: true, modified: ago(modifiedDays), ...extra });
    const pkg = (path, modifiedDays, openedDays = null) =>
      insert(at(path), { pkg: true, modified: ago(modifiedDays), lastOpened: ago(openedDays) });
    const file = (path, size, modifiedDays, openedDays = null, extra = {}) =>
      insert(at(path), { size, modified: ago(modifiedDays), lastOpened: ago(openedDays), ...extra });

    dir('/Users', 100);
    dir('~', 0.01);

    dir('~/Applications', 30);
    pkg('~/Applications/Safari.app', 40, 0.05);
    file('~/Applications/Safari.app/Contents/Info.plist', 1_532, 40);
    dir('~/Applications/Utilities', 60);
    pkg('~/Applications/Utilities/Disk Helper.app', 60, 12);

    dir('~/Desktop', 0.02);
    file('~/Desktop/Screenshot 2026-12-15 at 09.41.12.png', 2_481_337, 1.03, 1.0);
    file('~/Desktop/todo.txt', 312, 0.01, 0.005);
    file('~/Desktop/network diagram.png', 845_120, 6);
    file('~/Desktop/Meeting notes.md', 4_812, 3, 2.5);

    dir('~/Documents', 0.5);
    dir('~/Documents/Personal', 20);
    file('~/Documents/Personal/Été à Paris.jpg', 3_204_882, 120, 100);
    file('~/Documents/Personal/CV 2026.pdf', 182_004, 60);
    dir('~/Documents/Work', 1);
    dir('~/Documents/Work/Invoices', 10);
    file('~/Documents/Work/Invoices/invoice 2026-01.pdf', 88_231, 300, 290);
    file('~/Documents/Work/Invoices/invoice 2026-11.pdf', 91_557, 30);
    pkg('~/Documents/Work/Budget.numbers', 2, 1.9);
    file('~/Documents/Work/Budget.numbers/Data/report data.bin', 64_000, 2);
    pkg('~/Documents/Work/Roadmap.key', 15);
    file('~/Documents/report 1.pdf', 1_200_000, 5, 4);
    file('~/Documents/report 2.pdf', 2_400_000, 4);
    file('~/Documents/report 10.pdf', 10_000_000, 3, 0.2);
    file('~/Documents/CAFÉ menu.txt', 1_234, 400);
    pkg('~/Documents/Notes.rtfd', 7, 6);
    file('~/Documents/Taxes 2025.pdf', 550_321, 200, 199);

    dir('~/Downloads', 0.2);
    file('~/Downloads/installer.dmg', 734_003_200, 0.2);
    file('~/Downloads/archive.zip', 45_678_901, 9, 8);
    file('~/Downloads/photo.jpeg', 5_123_456, 15, 14);
    file('~/Downloads/Été.mp3', 7_340_032, 33);
    dir('~/Downloads/old stuff', 90);
    file('~/Downloads/old stuff/readme.txt', 900, 90);

    dir('~/Music', 25);
    pkg('~/Music/Music Library.musiclibrary', 25, 1);
    file('~/Music/Song.mp3', 6_000_000, 25, 24);

    dir('~/Pictures', 3);
    pkg('~/Pictures/Photos Library.photoslibrary', 3, 2);
    dir('~/Pictures/Vacation', 70);
    file('~/Pictures/Vacation/beach 1.jpg', 3_100_000, 70, 69);
    file('~/Pictures/Vacation/beach 2.jpg', 2_900_000, 70);
    file('~/Pictures/Vacation/beach 10.jpg', 3_300_000, 70);

    dir('~/Projects', 0.3);
    dir('~/Projects/explorer', 0.3);
    file('~/Projects/explorer/README.md', 2_048, 0.3, 0.3);
    dir('~/Projects/explorer/src', 0.4);
    file('~/Projects/explorer/src/main.rs', 3_456, 0.4, 0.4);
    pkg('~/Projects/Explorer.xcodeproj', 11, 10);
    dir('~/Projects/website', 45);
    file('~/Projects/website/index.html', 5_120, 45, 44);

    dir('~/Library', 1, { ufHidden: true });
    dir('~/Library/Preferences', 1);
    file('~/Library/Preferences/com.example.plist', 4_096, 1);
    dir('~/Library/Caches', 0.1);
    file('~/.zshrc', 1_024, 12, 0.5);
    dir('~/.config', 30);
    file('~/.config/settings.json', 640, 30);

    file('~/notes-link.txt', 120, 2, null, { link: true });

    dir('~/Locked', 50, { locked: true });
    file('~/Locked/secret.txt', 99, 50);

    dir('~/Big', 2);
    for (let i = 1; i <= 20_000; i++) {
      file(`~/Big/Item ${i}.txt`, 100 + ((i * 7919) % 5_000_000), (i % 500) / 10, i % 3 ? (i % 700) / 10 : null);
    }

    dir('/Volumes', 5);
    dir('/Volumes/USB Key', 5);
    dir('/Volumes/USB Key/Backup 2026', 5);
    file('/Volumes/USB Key/movie.mov', 1_500_000_000, 40, 39);
  }

  // ================================================================== commands

  function readableDir(path) {
    const node = lookup(path);
    if (!node) throw new BackendError(`No such folder: ${path}`);
    if (!node.dir) throw new BackendError(`Not a folder: ${path}`);
    if (node.locked) throw new BackendError(`Permission denied: ${path}${PERMISSION_HINT}`);
    return node;
  }

  function listDir({ path }) {
    const normalized = normalizePath(path);
    return { path: normalized, entries: entriesOf(normalized, readableDir(normalized)) };
  }

  /**
   * Opaque change detector, like the backend's mtime+nlink string. Like the backend (a plain
   * stat), it only returns null when the path does not exist; a locked folder still has a stamp.
   */
  function dirStamp({ path }) {
    let node;
    try {
      node = lookup(normalizePath(path));
    } catch {
      return null;
    }
    if (!node) return null;
    return node.dir ? `${node.modified}:${node.rev}:${node.children.size}` : `${node.modified}:0`;
  }

  function openPath({ path }) {
    const normalized = normalizePath(path);
    const node = lookup(normalized);
    if (!node) throw new BackendError(`Could not open ${normalized}: The file ${normalized} does not exist.`);
    node.lastOpened = Date.now();
    state.opened.push(normalized);
    return null;
  }

  /**
   * Moves one item, checking in the backend's order (ops.rs move_one); returns its new path,
   * null when skipped (already there), or throws the backend's reason.
   */
  function moveOne(source, dest, destNode) {
    const src = normalizePath(source);
    if (src === '/') throw new BackendError(`Not a movable path: ${src}`);
    if (parentOf(src) === dest) return null;
    if (dest === src || dest.startsWith(`${src}/`)) throw new BackendError('Cannot move a folder into itself');
    const name = baseName(src);
    if (destNode.children.has(name)) throw new BackendError(`An item named “${name}” already exists in ${baseName(dest) || dest}`);
    const node = lookup(src);
    if (!node) throw new BackendError('The item no longer exists');
    if (destNode.locked) throw new BackendError('Permission denied');
    const parent = lookup(parentOf(src));
    parent.children.delete(node.name);
    destNode.children.set(node.name, node);
    touchDir(parent);
    touchDir(destNode);
    return joinPath(dest, node.name);
  }

  /** Like the backend, an unusable destination fails the whole call; items then fail one by one. */
  function moveItems({ paths, destDir }) {
    const dest = normalizePath(destDir);
    const destNode = lookup(dest);
    if (!destNode) throw new BackendError(`No such folder: ${dest}`);
    if (!destNode.dir) throw new BackendError(`Not a folder: ${dest}`);
    const report = { moved: [], failed: [] };
    for (const path of paths) {
      try {
        const moved = moveOne(path, dest, destNode);
        if (moved) report.moved.push(moved);
      } catch (err) {
        if (!(err instanceof BackendError)) throw err;
        report.failed.push({ path, reason: err.message });
      }
    }
    return report;
  }

  function places() {
    const list = [{ name: 'Home', path: HOME, kind: 'home' }];
    for (const [name, kind] of [['Desktop', 'desktop'], ['Documents', 'documents'], ['Downloads', 'downloads']]) {
      const path = joinPath(HOME, name);
      if (lookup(path)) list.push({ name, path, kind });
    }
    const volumes = [...(lookup('/Volumes')?.children.values() ?? [])].filter((v) => !isHidden(v));
    const key = (volume) => volume.name.toLowerCase(); // the backend sorts by lowercased name
    volumes.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
    for (const volume of volumes) list.push({ name: volume.name, path: joinPath('/Volumes', volume.name), kind: 'volume' });
    return list;
  }

  // ================================================================== search

  /** NFD → drop combining marks → lowercase (so "ete" matches "Été"). */
  const fold = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const termsOf = (query) => fold(query).split(/\s+/).filter(Boolean);
  const nameMatches = (name, terms) => {
    const folded = fold(name);
    return terms.every((term) => folded.includes(term));
  };

  /** Walks like the backend: hidden skipped unless showHidden, packages never descended. */
  function collectMatches(rootPath, rootNode, terms, { recursive, includeDirs, showHidden }) {
    const matches = [];
    let unreadable = 0;
    const visit = (dirPath, dirNode) => {
      for (const child of dirNode.children.values()) {
        if (matches.length > MAX_RESULTS) return;
        if (isHidden(child) && !showHidden) continue;
        const path = joinPath(dirPath, child.name);
        if ((includeDirs || !isFolder(child)) && nameMatches(child.name, terms)) matches.push(toEntry(child, path));
        if (!recursive || !isFolder(child) || child.link) continue;
        if (child.locked) unreadable++;
        else visit(path, child);
      }
    };
    if (terms.length) visit(rootPath, rootNode);
    return { matches, unreadable };
  }

  function chunk(items, size) {
    const chunks = [];
    for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
    return chunks;
  }

  function startSearch({ tabId, root: rootArg, query, recursive, includeDirs, showHidden, onEvent }) {
    // Like the backend: registering the new search cancels the tab's previous one even when the
    // new root then turns out to be unreadable.
    cancelSearch(tabId);
    const rootPath = normalizePath(rootArg);
    const rootNode = readableDir(rootPath);
    const { matches, unreadable } = collectMatches(rootPath, rootNode, termsOf(query), { recursive, includeDirs, showHidden });
    const run = {
      tabId,
      channel: onEvent,
      started: Date.now(),
      batches: chunk(matches.slice(0, MAX_RESULTS), state.options.batchSize),
      truncated: matches.length > MAX_RESULTS,
      unreadable,
      total: 0,
      cancelled: false,
      timer: 0,
    };
    state.searches.set(tabId, run);
    state.running.add(run);
    scheduleStep(run, state.options.batchDelayMs);
    return null;
  }

  function scheduleStep(run, delay) {
    run.timer = setTimeout(() => step(run), delay);
  }

  /** Delivers the next batch, or the single final "done" event. */
  function step(run) {
    const batch = run.batches.shift();
    if (!batch) {
      finishSearch(run);
      return;
    }
    run.total += batch.length;
    run.channel.onmessage({ event: 'batch', data: { entries: batch } });
    scheduleStep(run, state.options.batchDelayMs);
  }

  function finishSearch(run) {
    state.running.delete(run);
    if (state.searches.get(run.tabId) === run) state.searches.delete(run.tabId);
    run.channel.onmessage({
      event: 'done',
      data: {
        total: run.total,
        truncated: run.truncated && !run.cancelled,
        cancelled: run.cancelled,
        elapsedMs: Date.now() - run.started,
        unreadable: run.unreadable,
      },
    });
  }

  function cancelSearch(tabId) {
    const run = state.searches.get(tabId);
    if (!run) return null;
    state.searches.delete(tabId);
    run.cancelled = true;
    clearTimeout(run.timer);
    const { leakAfterCancel, leakDelayMs } = state.options;
    run.batches.length = leakAfterCancel ? Math.min(run.batches.length, 1) : 0;
    scheduleStep(run, leakAfterCancel ? leakDelayMs : 0);
    return null;
  }

  // ================================================================== invoke

  const COMMANDS = {
    list_dir: listDir,
    dir_stamp: dirStamp,
    search: startSearch,
    cancel_search: ({ tabId }) => cancelSearch(tabId),
    open_path: openPath,
    move_items: moveItems,
    places,
  };

  function reportContractViolation(message) {
    state.contractErrors.push(message);
    window.webkit?.messageHandlers?.harness?.postMessage({ type: 'contract', message });
  }

  /** JSON copy of the args as sent over IPC (Channels become "__CHANNEL__:<id>"). */
  const recordedArgs = (args) => JSON.parse(JSON.stringify(args ?? {}));

  /** Extra latency for list_dir / dir_stamp on a path listed in the slowPaths option. */
  function extraDelay(cmd, args) {
    const slow = state.options.slowPaths;
    if (!slow || (cmd !== 'list_dir' && cmd !== 'dir_stamp')) return 0;
    return slow[args.path] || 0;
  }

  /** window.__TAURI__.core.invoke: validates, records, then settles asynchronously like IPC. */
  function invoke(cmd, args = {}, _options = undefined) {
    try {
      validateArgs(cmd, args);
    } catch (err) {
      reportContractViolation(err.message);
      return Promise.reject(err);
    }
    const call = { cmd, args: recordedArgs(args), at: performance.now(), settled: false };
    state.calls.push(call);
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        call.settled = true;
        try {
          resolve(COMMANDS[cmd](args));
        } catch (err) {
          if (err instanceof BackendError) reject(err.message);
          else reject(err); // a bug in the mock itself: surface it as an Error
        }
      }, state.options.latencyMs + extraDelay(cmd, args));
    });
  }

  // ================================================================== scenario API

  /** Restores the seed filesystem, default options and empty call logs. */
  function reset() {
    for (const run of state?.running ?? []) clearTimeout(run.timer);
    state = {
      calls: [],
      opened: [],
      contractErrors: [],
      options: { ...DEFAULT_OPTIONS },
      searches: new Map(),
      running: new Set(),
    };
    buildFs(Date.now());
    // A scenario can make paths slow for the NEXT page load (e.g. to test restoring saved tabs).
    try {
      const slow = localStorage.getItem('__slowPaths');
      if (slow) {
        state.options.slowPaths = JSON.parse(slow);
        localStorage.removeItem('__slowPaths');
      }
    } catch {}
  }

  function configure(options) {
    for (const key of Object.keys(options)) {
      if (!Object.hasOwn(DEFAULT_OPTIONS, key)) throw new Error(`__mock.configure: unknown option "${key}"`);
    }
    Object.assign(state.options, options);
  }

  function existingNode(path) {
    const node = lookup(normalizePath(path));
    if (!node) throw new Error(`mock fs: no such path ${path}`);
    return node;
  }

  /** Adds a file (or folder with {dir: true}) as an external change: bumps the parent's stamp. */
  function addItem(path, props = {}) {
    const normalized = normalizePath(path);
    if (lookup(normalized)) throw new Error(`mock fs: ${normalized} already exists`);
    const node = insert(normalized, { modified: Date.now(), size: 1_000, ...props });
    touchDir(lookup(parentOf(normalized)));
    return toEntry(node, normalized);
  }

  function removeItem(path) {
    const normalized = normalizePath(path);
    const parent = existingNode(parentOf(normalized));
    if (!parent.children.delete(baseName(normalized))) throw new Error(`mock fs: no such path ${normalized}`);
    touchDir(parent);
  }

  reset();

  window.__TAURI__ = { core: { invoke, Channel } };

  window.__mock = Object.freeze({
    HOME,
    MAX_RESULTS,
    // calls made by the app
    get calls() {
      return state.calls;
    },
    get opened() {
      return state.opened;
    },
    get contractErrors() {
      return state.contractErrors;
    },
    callsTo: (cmd) => state.calls.filter((call) => call.cmd === cmd),
    clearCalls: () => {
      state.calls.length = 0;
    },
    /** Number of invoke() calls (of `cmd`, or of any command) that have not settled yet. */
    inFlight: (cmd) => state.calls.filter((call) => !call.settled && (!cmd || call.cmd === cmd)).length,
    // behaviour
    reset,
    configure,
    searchIdle: () => state.running.size === 0,
    validateArgs,
    normalizePath,
    // filesystem (no calls recorded)
    exists: (path) => lookup(normalizePath(path)) !== null,
    entry: (path) => {
      const normalized = normalizePath(path);
      const node = lookup(normalized);
      return node ? toEntry(node, normalized) : null;
    },
    list: (path) => {
      const normalized = normalizePath(path);
      return entriesOf(normalized, existingNode(normalized));
    },
    addFile: (path, props = {}) => addItem(path, { ...props, dir: false, pkg: false }),
    addDir: (path, props = {}) => addItem(path, { ...props, dir: true }),
    remove: removeItem,
    touch: (path) => touchDir(existingNode(path)),
    setLocked: (path, locked) => {
      existingNode(path).locked = Boolean(locked);
    },
  });
})();
