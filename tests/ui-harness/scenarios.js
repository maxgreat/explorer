// UI scenarios for Explorer, run by harness.swift in a real WKWebView against mock-tauri.js.
// Every scenario runs in a freshly loaded page (fresh mock filesystem, empty localStorage) and
// uses only the stable DOM hooks from SPEC.md ("DOM hooks the tests rely on") plus dispatched
// DOM events. Expected listings come from the mock filesystem (window.__mock), so moves and
// external changes are reflected automatically.
(() => {
  'use strict';

  const { scenario, waitFor, assert, assertEqual, show, describeEl, sleep } = window.__harness;
  const { click, dblclick, middleClick, key, typeText, drag, snapshot } = window.__harness;
  const mock = window.__mock;

  const HOME = mock.HOME;
  const DESKTOP = `${HOME}/Desktop`;
  const DOCUMENTS = `${HOME}/Documents`;
  const DOWNLOADS = `${HOME}/Downloads`;
  const WORK = `${DOCUMENTS}/Work`;
  const BIG = `${HOME}/Big`;
  const LOCKED = `${HOME}/Locked`;
  const VOLUME = '/Volumes/USB Key';
  const REPORTS = ['report 1.pdf', 'report 2.pdf', 'report 10.pdf'].map((name) => `${DOCUMENTS}/${name}`);

  // ================================================================ DOM queries (spec hooks)

  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => [...document.querySelectorAll(selector)];
  const baseName = (path) => path.slice(path.lastIndexOf('/') + 1);
  const parentOf = (path) => path.slice(0, path.lastIndexOf('/')) || '/';
  const top = (el) => el.getBoundingClientRect().top;

  const list = () => $('#list');
  /** Rendered rows in visual order (a virtualized list may reuse elements out of DOM order). */
  const rows = () => $$('#list .row').sort((a, b) => top(a) - top(b));
  const rowPaths = () => rows().map((r) => r.dataset.path);
  const rowNames = () => rowPaths().map(baseName);
  const hasRow = (name) => rowNames().includes(name);
  const selectedNames = () => rows().filter((r) => r.classList.contains('selected')).map((r) => baseName(r.dataset.path));
  const tabs = () => $$('#tabs .tab');
  const activeTab = () => $('#tabs .tab.active');
  const activeTabIndex = () => tabs().indexOf(activeTab());
  const places = () => $$('#sidebar .place');
  const crumbs = () => $$('#pathbar .crumb');
  const currentPath = () => crumbs().at(-1)?.dataset.path;
  const statusText = () => ($('#status')?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const pressed = (selector) => $(selector)?.getAttribute('aria-pressed') === 'true';
  const header = (sortKey) => $(`#list-header .col[data-sort="${sortKey}"]`);
  const isVisible = (el) => Boolean(el) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const folderColumnVisible = () => $$('#list-header .col').some((c) => c.textContent.trim() === 'Folder' && isVisible(c));
  const sameMembers = (a, b) => show([...a].sort()) === show([...b].sort());

  function row(name) {
    const found = rows().find((r) => baseName(r.dataset.path) === name);
    assert(found, `no row named "${name}" (rows: ${rowNames().join(', ') || 'none'})`);
    return found;
  }

  function place(path) {
    const found = places().find((p) => p.dataset.path === path);
    assert(found, `no .place with data-path="${path}" (places: ${places().map((p) => p.dataset.path).join(', ')})`);
    return found;
  }

  function crumb(path) {
    const found = crumbs().find((c) => c.dataset.path === path);
    assert(found, `no .crumb with data-path="${path}" (crumbs: ${crumbs().map((c) => c.dataset.path).join(', ')})`);
    return found;
  }

  /** The element a real click would hit at a point of `container` that holds no `avoid` element. */
  function emptySpotIn(container, avoid, { x, y }) {
    const el = document.elementFromPoint(x, y);
    assert(el && container.contains(el) && !el.closest(avoid), `no empty area in ${describeEl(container)} (hit ${describeEl(el)})`);
    return el;
  }

  function emptyListSpot() {
    const box = list().getBoundingClientRect();
    const lastRow = rows().at(-1).getBoundingClientRect();
    return emptySpotIn(list(), '.row', { x: box.left + box.width / 2, y: Math.min(box.bottom - 4, lastRow.bottom + 30) });
  }

  function emptyPathbarSpot() {
    const box = $('#pathbar').getBoundingClientRect();
    return emptySpotIn($('#pathbar'), '.crumb', { x: box.right - 6, y: box.top + box.height / 2 });
  }

  const listingState = () => `path=${currentPath()} rows=[${rowNames().join(', ')}] status="${statusText()}"`;

  // ================================================================ waiting helpers

  const visiblePaths = (dir, showHidden) => mock.list(dir).filter((e) => showHidden || !e.isHidden).map((e) => e.path);

  /**
   * Waits until no backend call is pending and the rows are exactly `paths`. Waiting for the
   * calls to settle matters: e.g. a new tab may briefly show the previous tab's identical rows.
   */
  async function waitForRows(paths, what = `rows [${paths.map(baseName).join(', ')}]`, timeout = 5000) {
    const expected = typeof paths === 'function' ? paths : () => paths;
    await waitFor(() => mock.inFlight() === 0 && sameMembers(rowPaths(), expected()), what, { timeout, state: listingState });
  }

  /** Waits until the rows are exactly the contents of `dir` per the mock filesystem. */
  async function waitForListing(dir, { showHidden = false, timeout } = {}) {
    const what = `rows to list ${dir}${showHidden ? ' including hidden items' : ''}`;
    await waitForRows(() => visiblePaths(dir, showHidden), what, timeout);
  }

  async function waitForSelection(names, what = `selection [${names.join(', ')}]`) {
    await waitFor(() => sameMembers(selectedNames(), names), what, { state: () => `selected=[${selectedNames().join(', ')}]` });
  }

  async function waitForStatus(pattern, what = `status matching ${pattern}`) {
    await waitFor(() => pattern.test(statusText()), what, { state: () => `status="${statusText()}"` });
  }

  /**
   * Waits for a recorded invoke() call of `cmd` whose args satisfy `match`; returns the call.
   * Fails fast on a contract violation (such calls are rejected and never recorded).
   */
  async function waitForCall(cmd, match = () => true, what = `a ${cmd} call`, timeout = 5000) {
    const state = () => `${cmd} calls: ${show(mock.callsTo(cmd).map((c) => c.args))}`;
    const found = () => mock.callsTo(cmd).find((call) => match(call.args));
    await waitFor(() => mock.contractErrors.length > 0 || found(), what, { timeout, state });
    assert(mock.contractErrors.length === 0, `contract violation: ${mock.contractErrors[0]}`);
    return found();
  }

  async function appReady() {
    await waitForListing(HOME);
    await waitFor(() => places().length >= 4, 'sidebar places', { state: () => `${places().length} .place elements` });
  }

  /** Double-clicks the folder row `name` and waits for its contents. */
  async function openFolder(name) {
    const target = row(name).dataset.path;
    dblclick(row(name));
    await waitForListing(target);
    return target;
  }

  async function goToPlace(path) {
    click(place(path));
    await waitForListing(path);
  }

  // ================================================================ sort rules (SPEC "Layout")

  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const isFolderEntry = (entry) => entry.isDir && !entry.isPackage;

  /** First violation of the sort rules within one group (folders or files), or ''. */
  function groupViolation(group, sortKey, dir) {
    const value = (entry) => entry[sortKey];
    const firstEmpty = group.findIndex((e) => value(e) == null);
    if (firstEmpty >= 0 && group.slice(firstEmpty).some((e) => value(e) != null)) {
      return `an item without ${sortKey} is listed before one with a value`;
    }
    for (let i = 1; i < group.length; i++) {
      const [a, b] = [group[i - 1], group[i]];
      if (value(a) == null || value(b) == null) continue;
      const order = sortKey === 'name' ? collator.compare(a.name, b.name) : value(a) - value(b);
      if (dir === 'asc' ? order > 0 : order < 0) return `"${a.name}" is listed before "${b.name}"`;
    }
    return '';
  }

  /** Checks the rendered order: folders first, then each group by key/dir, empty values last. */
  function sortViolation(sortKey, dir) {
    const entries = rowPaths().map((path) => mock.entry(path));
    const firstFile = entries.findIndex((e) => !isFolderEntry(e));
    if (firstFile >= 0 && entries.slice(firstFile).some(isFolderEntry)) return 'a folder is listed after a file';
    return (
      groupViolation(entries.filter(isFolderEntry), sortKey, dir) ||
      groupViolation(entries.filter((e) => !isFolderEntry(e)), sortKey, dir)
    );
  }

  async function waitForSort(sortKey, dir) {
    await waitFor(() => rows().length > 1 && !sortViolation(sortKey, dir), `rows sorted by ${sortKey} ${dir}`, {
      state: () => `${sortViolation(sortKey, dir)}; rows=[${rowNames().join(', ')}]`,
    });
  }

  // ================================================================ startup + hidden files

  scenario('startup: lists home; sidebar shows only Home, Desktop, Documents, Downloads and volumes', async () => {
    await appReady();
    assertEqual(places().map((p) => p.dataset.path), [HOME, DESKTOP, DOCUMENTS, DOWNLOADS, VOLUME], 'sidebar .place paths');
    const sidebarText = $('#sidebar').textContent;
    for (const word of ['Applications', 'Tags', 'Recents', 'iCloud', 'Shared']) {
      assert(!sidebarText.includes(word), `sidebar mentions "${word}"`);
    }
    assertEqual(tabs().length, 1, 'tab count');
    assertEqual(activeTabIndex(), 0, 'active tab index');
    assertEqual(currentPath(), HOME, 'last breadcrumb data-path');
    assert(!isVisible($('#path-input')), '#path-input is visible while not editing');
    for (const id of ['#toggle-recursive', '#toggle-dirs', '#toggle-hidden']) assertEqual(pressed(id), false, `${id} aria-pressed`);
    assertEqual(mock.normalizePath(mock.callsTo('list_dir')[0].args.path), HOME, 'first list_dir path');
    assert(mock.callsTo('places').length > 0, 'places was never invoked');
    await waitForSort('name', 'asc');
    assert(!folderColumnVisible(), 'Folder column is visible outside search mode');
  });

  scenario('hidden files: toggle button and Cmd+Shift+. show and hide dot files and UF_HIDDEN items', async () => {
    await appReady();
    await waitForStatus(/\b3 hidden\b/, 'status to count the 3 hidden items');
    click($('#toggle-hidden'));
    await waitForListing(HOME, { showHidden: true });
    assertEqual(pressed('#toggle-hidden'), true, '#toggle-hidden aria-pressed after click');
    click($('#toggle-hidden'));
    await waitForListing(HOME);
    assertEqual(pressed('#toggle-hidden'), false, '#toggle-hidden aria-pressed after second click');

    list().focus();
    const shortcut = key('.', { meta: true, shift: true });
    await waitForListing(HOME, { showHidden: true });
    assert(shortcut.defaultPrevented, 'Cmd+Shift+. keydown was not preventDefault()ed');
    key('.', { meta: true, shift: true });
    await waitForListing(HOME);
  });

  // ================================================================ sorting

  scenario('sort: name uses natural order with folders first; clicking again toggles direction', async () => {
    await appReady();
    await openFolder('Documents');
    await waitForSort('name', 'asc');
    assertEqual(rowNames().filter((n) => n.startsWith('report')), ['report 1.pdf', 'report 2.pdf', 'report 10.pdf'], 'natural order');
    click(header('name'));
    await waitForSort('name', 'desc');
    assertEqual(rowNames().slice(0, 2), ['Work', 'Personal'], 'folders first in descending order');
    click(header('name'));
    await waitForSort('name', 'asc');
  });

  for (const sortKey of ['modified', 'size', 'lastOpened']) {
    scenario(`sort: ${sortKey} sorts descending on first click, then ascending; empty values stay last`, async () => {
      await appReady();
      await openFolder('Documents');
      click(header(sortKey));
      await waitForSort(sortKey, 'desc');
      click(header(sortKey));
      await waitForSort(sortKey, 'asc');
    });
  }

  // ================================================================ navigation + opening

  scenario('navigation: open folder, back, forward, up re-selects the folder you came from', async () => {
    await appReady();
    await openFolder('Documents');
    await openFolder('Work');
    assertEqual(currentPath(), WORK, 'last breadcrumb after opening Work');
    click($('#back'));
    await waitForListing(DOCUMENTS);
    click($('#forward'));
    await waitForListing(WORK);
    click($('#up'));
    await waitForListing(DOCUMENTS);
    await waitForSelection(['Work'], '"Work" selected after going up');
    click($('#up'));
    await waitForListing(HOME);
    await waitForSelection(['Documents'], '"Documents" selected after going up');
    assertEqual(currentPath(), HOME, 'last breadcrumb after going up twice');
  });

  scenario('navigation keys: arrows move the selection, Enter opens, Cmd+[ Cmd+] Cmd+Up Backspace', async () => {
    await appReady();
    click(row('Documents'));
    await waitForSelection(['Documents']);
    const names = rowNames();
    const next = names[names.indexOf('Documents') + 1];
    key('ArrowDown');
    await waitForSelection([next], 'ArrowDown to select the next row');
    key('ArrowUp');
    await waitForSelection(['Documents'], 'ArrowUp to select the previous row');
    key('ArrowDown', { shift: true });
    await waitForSelection(['Documents', next], 'Shift+ArrowDown to extend the selection');

    click(row('Documents'));
    key('Enter');
    await waitForListing(DOCUMENTS);
    key('[', { meta: true });
    await waitForListing(HOME);
    key(']', { meta: true });
    await waitForListing(DOCUMENTS);
    key('ArrowUp', { meta: true });
    await waitForListing(HOME);
    key('Backspace');
    await waitForListing(DOCUMENTS);
  });

  scenario('open: double-click or Enter on a file or package calls open_path and stays in the folder', async () => {
    await appReady();
    await openFolder('Documents');
    dblclick(row('report 2.pdf'));
    await waitForCall('open_path', (a) => a.path === `${DOCUMENTS}/report 2.pdf`, 'open_path for report 2.pdf');
    dblclick(row('Notes.rtfd'));
    await waitForCall('open_path', (a) => a.path === `${DOCUMENTS}/Notes.rtfd`, 'open_path for the Notes.rtfd package');
    click(row('Taxes 2025.pdf'));
    key('Enter');
    await waitForCall('open_path', (a) => a.path === `${DOCUMENTS}/Taxes 2025.pdf`, 'open_path after Enter');
    await sleep(100);
    assertEqual(mock.opened.length, 3, 'number of open_path calls');
    assert(!mock.callsTo('list_dir').some((c) => c.args.path.endsWith('.rtfd')), 'the package was listed like a folder');
    await waitForListing(DOCUMENTS);
  });

  // ================================================================ tabs

  scenario('tabs: + and Cmd+T open the current folder, click and Cmd+1 switch, ×/middle-click/Cmd+W close, last tab stays', async () => {
    await appReady();
    click($('#new-tab'));
    await waitFor(() => tabs().length === 2 && activeTabIndex() === 1, 'a second, active tab after clicking #new-tab');
    await waitForListing(HOME);
    await openFolder('Documents');
    assertEqual(activeTab().title, DOCUMENTS, 'active tab title attribute');
    assert(activeTab().textContent.includes('Documents'), `tab label "${activeTab().textContent.trim()}" lacks the folder name`);

    click(tabs()[0]);
    await waitFor(() => activeTabIndex() === 0, 'first tab to become active');
    await waitForListing(HOME);
    click(tabs()[1]);
    await waitForListing(DOCUMENTS);

    const newTab = key('t', { meta: true });
    await waitFor(() => tabs().length === 3, 'a third tab after Cmd+T');
    assert(newTab.defaultPrevented, 'Cmd+T keydown was not preventDefault()ed');
    await waitForListing(DOCUMENTS);

    key('1', { meta: true });
    await waitFor(() => activeTabIndex() === 0, 'Cmd+1 to activate the first tab');
    await waitForListing(HOME);
    const closeTab = key('w', { meta: true });
    await waitFor(() => tabs().length === 2, 'Cmd+W to close the active tab');
    assert(closeTab.defaultPrevented, 'Cmd+W keydown was not preventDefault()ed');

    middleClick(tabs()[1]);
    await waitFor(() => tabs().length === 1, 'middle-click to close a tab');

    click($('#new-tab'));
    await waitFor(() => tabs().length === 2, 'a second tab again');
    const closeButton = tabs()[1].querySelector('.close, button, [aria-label^="Close" i]');
    assert(closeButton, `no × close control inside ${describeEl(tabs()[1])}`);
    click(closeButton);
    await waitFor(() => tabs().length === 1, '× to close the tab');

    key('w', { meta: true });
    middleClick(tabs()[0]);
    const lastClose = tabs()[0].querySelector('.close, button, [aria-label^="Close" i]');
    if (lastClose && isVisible(lastClose)) click(lastClose);
    await sleep(150);
    assertEqual(tabs().length, 1, 'tab count after trying to close the last tab');
    assert(rows().length > 0, 'the last tab still shows its folder');
  });

  // ================================================================ selection

  scenario('selection: click, Cmd-click toggles, Shift-click range, Cmd+A, empty click clears, inputs keep Cmd+A', async () => {
    await appReady();
    await openFolder('Documents');
    const names = rowNames();
    click(row(names[1]));
    await waitForSelection([names[1]]);
    click(row(names[3]), { meta: true });
    await waitForSelection([names[1], names[3]], 'Cmd-click to add a row');
    click(row(names[1]), { meta: true });
    await waitForSelection([names[3]], 'Cmd-click to remove a row');
    click(row(names[2]));
    click(row(names[5]), { shift: true });
    await waitForSelection(names.slice(2, 6), 'Shift-click to select a range from the anchor');
    await waitForStatus(/\b4 selected\b/);

    const selectAll = key('a', { meta: true });
    await waitForSelection(names, 'Cmd+A to select every row');
    assert(selectAll.defaultPrevented, 'Cmd+A keydown was not preventDefault()ed');

    click(emptyListSpot());
    await waitForSelection([], 'a click on empty list space to clear the selection');

    click(row(names[0]));
    await waitForSelection([names[0]]);
    const search = $('#search');
    search.focus();
    const inInput = key('a', { meta: true, target: search });
    assert(!inInput.defaultPrevented, 'Cmd+A inside #search was intercepted by the app');
    await sleep(50);
    assertEqual(selectedNames(), [names[0]], 'selection after Cmd+A inside #search');
  });

  // ================================================================ search

  scenario('search: debounced call with exact args, streamed results, Folder column, tab label, Esc restores', async () => {
    await appReady();
    await openFolder('Documents');
    const input = $('#search');
    assertEqual(input.placeholder, 'Search in Documents', '#search placeholder');
    mock.clearCalls();
    for (const text of ['r', 're', 'rep', 'repo', 'report']) {
      typeText(input, text);
      await sleep(30);
    }
    await sleep(70);
    assertEqual(mock.callsTo('search').length, 0, 'search calls within 100 ms of the last keystroke');
    const call = await waitForCall('search');
    await sleep(300);
    assertEqual(mock.callsTo('search').length, 1, 'search calls for one burst of typing');
    const { onEvent, tabId, ...flags } = call.args;
    assertEqual(flags, { root: DOCUMENTS, query: 'report', recursive: false, includeDirs: false, showHidden: false }, 'search args');
    assert(/^__CHANNEL__:\d+$/.test(onEvent) && Number.isInteger(tabId), `onEvent=${onEvent} tabId=${tabId}`);

    await waitForRows(REPORTS);
    assert(folderColumnVisible(), 'Folder column is not visible in search mode');
    await waitForStatus(/\b3 results\b/);
    assert(activeTab().textContent.includes('Search: report'), `tab label "${activeTab().textContent.trim()}" lacks "Search: report"`);

    key('Escape', { target: input });
    await waitForListing(DOCUMENTS);
    assertEqual(input.value, '', '#search value after Esc');
    assert(!folderColumnVisible(), 'Folder column still visible after leaving search');
  });

  scenario('search: Subfolders / Folders / hidden toggles re-run the query with the right flags', async () => {
    await appReady();
    const input = $('#search');
    typeText(input, 'report');
    await waitForCall('search', (a) => a.query === 'report' && !a.recursive, 'non-recursive search');
    await waitFor(() => mock.searchIdle() && rows().length === 0, 'no direct matches in home', { state: listingState });

    click($('#toggle-recursive'));
    assertEqual(pressed('#toggle-recursive'), true, '#toggle-recursive aria-pressed');
    await waitForCall('search', (a) => a.query === 'report' && a.recursive && !a.includeDirs, 'recursive re-run');
    await waitForRows(REPORTS);
    assert(row('report 1.pdf').textContent.includes('Documents'), 'Folder cell does not show "Documents"');

    typeText(input, 'work');
    await waitForCall('search', (a) => a.query === 'work' && a.recursive && !a.includeDirs);
    await waitForRows([`${DESKTOP}/network diagram.png`], 'only files match while Folders is off');
    click($('#toggle-dirs'));
    assertEqual(pressed('#toggle-dirs'), true, '#toggle-dirs aria-pressed');
    await waitForCall('search', (a) => a.query === 'work' && a.recursive && a.includeDirs, 'includeDirs re-run');
    await waitForRows([`${DESKTOP}/network diagram.png`, WORK], 'folders match while Folders is on');
    assert(row('Work').classList.contains('folder'), 'the Work result has no .folder class');

    typeText(input, 'ete');
    await waitForRows([`${DOCUMENTS}/Personal/Été à Paris.jpg`, `${DOWNLOADS}/Été.mp3`], 'accent-insensitive results');

    typeText(input, 'work');
    await waitForRows([`${DESKTOP}/network diagram.png`, WORK]);
    dblclick(row('Work'));
    await waitForListing(WORK);
    assertEqual(input.value, '', '#search value after opening a folder result');

    await goToPlace(HOME);
    click($('#toggle-hidden'));
    typeText(input, 'example');
    await waitForCall('search', (a) => a.query === 'example' && a.showHidden && a.recursive, 'search with showHidden');
    await waitForRows([`${HOME}/Library/Preferences/com.example.plist`]);
  });

  scenario('search: late events from a superseded search are ignored', async () => {
    await appReady();
    await openFolder('Documents');
    mock.configure({ batchDelayMs: 400, leakAfterCancel: true, leakDelayMs: 1200 });
    const input = $('#search');
    typeText(input, 'report');
    await waitForCall('search', (a) => a.query === 'report');
    typeText(input, 'taxes');
    await waitForCall('search', (a) => a.query === 'taxes');
    await waitFor(() => mock.searchIdle(), 'every mock search event to be delivered', { timeout: 6000 });
    await sleep(300);
    assertEqual(rowNames(), ['Taxes 2025.pdf'], 'rows after the old search delivered a late batch');
    await waitForStatus(/\b1 result\b/);
  });

  // ================================================================ moving between tabs

  scenario('move: Cmd+X then Cmd+V in another tab moves the items and refreshes both tabs', async () => {
    await appReady();
    await openFolder('Documents');
    click(row('report 1.pdf'));
    click(row('report 2.pdf'), { meta: true });
    const cut = key('x', { meta: true });
    assert(cut.defaultPrevented, 'Cmd+X keydown was not preventDefault()ed');
    await waitForStatus(/2 items ready to move/);

    key('t', { meta: true });
    await waitFor(() => tabs().length === 2, 'a second tab after Cmd+T');
    await goToPlace(DESKTOP);
    list().focus();
    const paste = key('v', { meta: true });
    assert(paste.defaultPrevented, 'Cmd+V keydown was not preventDefault()ed');
    const call = await waitForCall('move_items');
    assertEqual(call.args.destDir, DESKTOP, 'move_items destDir');
    assert(sameMembers(call.args.paths, REPORTS.slice(0, 2)), `move_items paths ${show(call.args.paths)}`);
    await waitForListing(DESKTOP);
    assert(hasRow('report 1.pdf') && hasRow('report 2.pdf'), 'moved files missing from the destination tab');
    await waitForStatus(/Moved 2 items to Desktop/);

    click(tabs()[activeTabIndex() === 0 ? 1 : 0]);
    await waitForListing(DOCUMENTS);
  });

  scenario('move: dragging a row onto another tab header and onto a folder row', async () => {
    await appReady();
    await openFolder('Documents');
    click($('#new-tab'));
    await waitFor(() => tabs().length === 2 && activeTabIndex() === 1, 'a second, active tab');
    await goToPlace(DOWNLOADS);
    click(tabs()[0]);
    await waitForListing(DOCUMENTS);

    drag(row('report 2.pdf'), tabs()[1]);
    const call = await waitForCall('move_items');
    assertEqual(call.args, { paths: [`${DOCUMENTS}/report 2.pdf`], destDir: DOWNLOADS }, 'move_items args for a tab drop');
    await waitForListing(DOCUMENTS);

    click(row('Taxes 2025.pdf'));
    drag(row('report 10.pdf'), row('Work'));
    await waitForCall('move_items', (a) => a.destDir === WORK, 'move_items onto the Work row');
    assertEqual(mock.callsTo('move_items').at(-1).args, { paths: [`${DOCUMENTS}/report 10.pdf`], destDir: WORK }, 'dragging an unselected row moves only that row');
    await waitForListing(DOCUMENTS);

    click(tabs()[1]);
    await waitForListing(DOWNLOADS);
    assert(hasRow('report 2.pdf'), 'the dropped file is missing from the Downloads tab');
  });

  scenario('move: dragging a search result onto a place re-runs the search (no stale paths)', async () => {
    await appReady();
    click($('#toggle-recursive'));
    typeText($('#search'), 'report');
    await waitForRows(REPORTS);
    drag(row('report 2.pdf'), place(DESKTOP));
    await waitForCall('move_items', (a) => a.destDir === DESKTOP, 'move_items onto the Desktop place');
    await waitForRows([REPORTS[0], `${DESKTOP}/report 2.pdf`, REPORTS[2]], 'results listing the moved file at its new path');
    await waitForStatus(/Moved 1 item to Desktop/);
  });

  scenario('move: a name clash is reported in red and nothing is overwritten', async () => {
    mock.addFile(`${DESKTOP}/report 1.pdf`, { size: 7 });
    await appReady();
    await openFolder('Documents');
    click(row('report 1.pdf'));
    key('x', { meta: true });
    await goToPlace(DESKTOP);
    list().focus();
    key('v', { meta: true });
    await waitForStatus(/Couldn’t move “report 1\.pdf”: An item named “report 1\.pdf” already exists in Desktop/);
    assert($('#status-message').classList.contains('error'), '#status-message lacks the .error class');
    assertEqual(mock.entry(`${DESKTOP}/report 1.pdf`).size, 7, 'size of the existing Desktop file');
    assert(mock.exists(`${DOCUMENTS}/report 1.pdf`), 'the source file is gone');
  });

  // ================================================================ large folders, path bar, errors

  scenario('virtualization: 20,000 files keep < 300 rows in the DOM and scrolling renders other rows', async () => {
    await appReady();
    dblclick(row('Big'));
    await waitFor(() => rows().length > 0 && rowPaths().every((p) => parentOf(p) === BIG), 'rows of the Big folder', {
      timeout: 10000,
      state: listingState,
    });
    await waitForStatus(/20[,.   ]?000 items/, 'status to count 20,000 items');
    assert(rows().length < 300, `${rows().length} .row elements in the DOM`);
    assertEqual(rowNames().slice(0, 3), ['Item 1.txt', 'Item 2.txt', 'Item 3.txt'], 'first rows (natural order)');
    const scroller = list();
    assert(scroller.scrollHeight > 20000 * 10, `#list scrollHeight ${scroller.scrollHeight} does not cover 20,000 rows`);

    const before = new Set(rowPaths());
    scroller.scrollTop = scroller.scrollHeight / 2;
    scroller.dispatchEvent(new Event('scroll'));
    await waitFor(() => rows().length > 0 && rowPaths().every((p) => !before.has(p)), 'other rows after scrolling to the middle', { state: listingState });
    assert(rows().length < 300, `${rows().length} .row elements in the DOM after scrolling`);
    const numbers = rowNames().map((n) => Number(n.match(/\d+/)?.[0]));
    assert(numbers.some((n) => n > 9000 && n < 11000), `rows after scrolling to the middle: ${rowNames().slice(0, 3).join(', ')}…`);
  });

  scenario('path bar: click to edit, "~/Documents" + Enter navigates, bad path keeps editing, Esc, crumbs', async () => {
    await appReady();
    const input = $('#path-input');
    click(emptyPathbarSpot());
    await waitFor(() => isVisible(input) && document.activeElement === input, '#path-input to show focused after clicking the path bar');
    assertEqual(input.value, HOME, '#path-input value');
    assertEqual([input.selectionStart, input.selectionEnd], [0, HOME.length], '#path-input selection');

    typeText(input, '~/Documents');
    key('Enter', { target: input });
    await waitForListing(DOCUMENTS);
    await waitFor(() => !isVisible(input), '#path-input to hide after Enter');
    assertEqual(currentPath(), DOCUMENTS, 'last breadcrumb');

    key('l', { meta: true });
    await waitFor(() => isVisible(input) && document.activeElement === input, 'Cmd+L to open the path editor');
    typeText(input, '~/Nope');
    key('Enter', { target: input });
    await waitForStatus(/No such folder/);
    assert(isVisible(input), '#path-input closed after an invalid path');
    key('Escape', { target: input });
    await waitFor(() => !isVisible(input), 'Esc to close the path editor');
    await waitForListing(DOCUMENTS);

    click(crumb(HOME));
    await waitForListing(HOME);
  });

  scenario('errors: an unreadable folder shows the error in the list, keeps its path, back works', async () => {
    await appReady();
    dblclick(row('Locked'));
    await waitFor(() => list().innerText.includes('Permission denied'), 'the permission error inside #list', {
      state: () => `#list text: ${list().innerText.slice(0, 200)}`,
    });
    assertEqual(rows().length, 0, 'rows shown for an unreadable folder');
    assertEqual(currentPath(), LOCKED, 'last breadcrumb for the unreadable folder');
    click($('#back'));
    await waitForListing(HOME);
    assert(!list().innerText.includes('Permission denied'), 'error text still shown after going back');
  });

  scenario('auto refresh: a dir_stamp change of the active folder reloads it', async () => {
    await appReady();
    const first = await waitForCall('dir_stamp', () => true, 'the first dir_stamp poll', 4000);
    assertEqual(mock.normalizePath(first.args.path), HOME, 'dir_stamp path');
    mock.addFile(`${HOME}/Fresh file.txt`, { size: 42 });
    await waitFor(() => hasRow('Fresh file.txt'), 'the new file after its folder changed', { timeout: 5000, state: listingState });
    mock.remove(`${HOME}/Fresh file.txt`);
    await waitFor(() => !hasRow('Fresh file.txt'), 'the removed file to disappear', { timeout: 5000, state: listingState });
  });

  scenario('sidebar: click navigates, middle-click on a place or folder row opens a new tab', async () => {
    await appReady();
    await goToPlace(DOCUMENTS);
    middleClick(place(DOWNLOADS));
    await waitFor(() => tabs().some((t) => t.title === DOWNLOADS), 'a tab for Downloads after middle-clicking the place', {
      state: () => `tabs: ${tabs().map((t) => t.title).join(', ')}`,
    });
    middleClick(row('Work'));
    await waitFor(() => tabs().some((t) => t.title === WORK), 'a tab for Work after middle-clicking the row', {
      state: () => `tabs: ${tabs().map((t) => t.title).join(', ')}`,
    });
    assertEqual(tabs().length, 3, 'tab count');
    await goToPlace(VOLUME);
  });

  // ================================================================ snapshots

  scenario('snapshot: home listing', async () => {
    await appReady();
    click(row('Documents'));
    await waitForSelection(['Documents']);
    await snapshot('home');
  });

  scenario('snapshot: search results', async () => {
    await appReady();
    click($('#toggle-recursive'));
    typeText($('#search'), 'report');
    await waitForRows(REPORTS);
    await waitForStatus(/\b3 results\b/);
    await snapshot('search');
  });

  // ================================================================ regressions (bugs found in review)

  const statusMsg = () => ($('#status-message')?.textContent ?? '').trim();

  function fireDrag(type, el, dataTransfer) {
    const r = el.getBoundingClientRect();
    const event = new DragEvent(type, {
      bubbles: true, cancelable: true, composed: true, view: window, dataTransfer,
      clientX: r.left + Math.min(12, r.width / 2), clientY: r.top + r.height / 2,
    });
    el.dispatchEvent(event);
    return event;
  }

  /** Like drag(), but returns whether the target accepted the drop instead of failing. */
  function tryDrag(source, target) {
    const dataTransfer = new DataTransfer();
    dataTransfer.effectAllowed = 'move';
    fireDrag('dragstart', source, dataTransfer);
    fireDrag('dragenter', target, dataTransfer);
    const over = fireDrag('dragover', target, dataTransfer);
    fireDrag(over.defaultPrevented ? 'drop' : 'dragleave', target, dataTransfer);
    fireDrag('dragend', source, dataTransfer);
    return over.defaultPrevented;
  }

  async function searchReports() {
    await appReady();
    click($('#toggle-recursive'));
    typeText($('#search'), 'report');
    await waitForRows(REPORTS);
  }

  scenario('regression: in search results, a drop on a file row (or on itself) moves nothing', async () => {
    await searchReports();
    mock.clearCalls();
    const onItself = tryDrag(row('report 1.pdf'), row('report 1.pdf'));
    const onOther = tryDrag(row('report 2.pdf'), row('report 10.pdf'));
    await sleep(200);
    assert(!onItself && !onOther, `drop accepted (on itself: ${onItself}, on another file: ${onOther})`);
    assertEqual(mock.callsTo('move_items').length, 0, 'move_items calls');
  });

  scenario('regression: Enter opens the selected item, not one just deselected with ⌘-click', async () => {
    await appReady();
    await openFolder('Documents');
    click(row('report 1.pdf'));
    click(row('report 2.pdf'), { meta: true });
    click(row('report 2.pdf'), { meta: true });
    await waitForSelection(['report 1.pdf']);
    list().focus();
    key('Enter');
    await waitFor(() => mock.opened.length === 1, 'one open_path call');
    assertEqual(show(mock.opened), show([`${DOCUMENTS}/report 1.pdf`]), 'opened');
  });

  scenario('regression: ⌘-click in the Folder column extends the selection and stays in search', async () => {
    await searchReports();
    click(row('report 1.pdf'));
    click(row('report 2.pdf').querySelector('.cell-folder'), { meta: true });
    await waitForSelection(['report 1.pdf', 'report 2.pdf']);
    assertEqual($('#search').value, 'report', 'search box');
  });

  scenario('regression: cut items moved another way stop being pending; same-folder paste keeps the cut', async () => {
    await appReady();
    await openFolder('Documents');
    click(row('report 1.pdf'));
    click(row('report 2.pdf'), { meta: true });
    key('x', { meta: true, target: list() });
    await waitFor(() => /2 items ready to move/.test(statusMsg()), 'cut hint for 2 items');
    key('v', { meta: true, target: list() });  // same folder: nothing to move
    await waitFor(() => /Already in Documents/.test(statusMsg()), '"Already in Documents" message');
    click(row('report 1.pdf'));
    drag(row('report 1.pdf'), row('Work'));  // one cut item leaves by drag
    await waitForCall('move_items', (args) => args.destDir === WORK);
    await waitFor(() => !hasRow('report 1.pdf'), 'report 1.pdf gone from Documents');
    assert(row('report 2.pdf').classList.contains('cut'), 'report 2.pdf should still be cut');
    await goToPlace(DESKTOP);
    key('v', { meta: true, target: list() });
    const call = await waitForCall('move_items', (args) => args.destDir === DESKTOP);
    assertEqual(show(call.args.paths), show([`${DOCUMENTS}/report 2.pdf`]), 'pasted paths');
  });

  scenario('regression: two quick Backs go back two steps, two quick Forwards come back', async () => {
    await appReady();
    await openFolder('Documents');
    await openFolder('Work');
    await openFolder('Invoices');
    mock.configure({ latencyMs: 80 });
    list().focus();
    key('Backspace');
    await sleep(20);
    key('Backspace');
    await waitForListing(DOCUMENTS);
    click($('#forward'));
    await sleep(20);
    click($('#forward'));
    await waitForListing(`${WORK}/Invoices`);
  });

  scenario('regression: moving a folder shown by another tab refreshes that tab at once', async () => {
    await appReady();
    click($('#new-tab'));
    await waitFor(() => tabs().length === 2 && activeTabIndex() === 1, 'second tab');
    await goToPlace(DOCUMENTS);
    await openFolder('Work');
    click(tabs()[0]);
    await waitForListing(HOME);
    await openFolder('Documents');
    drag(row('Work'), place(DESKTOP));
    await waitForCall('move_items');
    click(tabs()[1]);
    // Well before the 1.5 s change poll could have noticed.
    await waitFor(() => /No such folder/.test($('#list-message')?.textContent ?? ''), 'tab 2 reports its folder is gone', { timeout: 800 });
  });

  // The next two scenarios belong together: the first seeds saved state for the second page load.
  scenario('regression: restore: seed a saved tab on a slow volume', async () => {
    await appReady();
    localStorage.setItem('explorer.v1', JSON.stringify({ tabs: [HOME, VOLUME], active: 1 }));
    localStorage.setItem('__slowPaths', JSON.stringify({ [VOLUME]: 3000 }));
    localStorage.setItem('__keep', '1');
  });

  scenario('regression: restore: a slow tab does not block the window', async () => {
    await waitFor(() => tabs().length === 2, 'both tabs rendered', { timeout: 1500 });
    await waitForStatus(/Loading…/);
    click(tabs()[0]);
    const home = visiblePaths(HOME, false);
    await waitFor(() => sameMembers(rowPaths(), home), 'home tab usable while the other loads', { timeout: 1500 });
    click(tabs()[1]);
    // Compare rows directly: the slow volume's change poll keeps a call in flight most of the time.
    const volume = visiblePaths(VOLUME, false);
    await waitFor(() => sameMembers(rowPaths(), volume), 'volume tab loaded', { timeout: 6000 });
  });
})();
