// The only module that talks to the Tauri backend. Every function returns a Promise; failures
// reject with an Error whose message is the backend's human-readable text.

function core() {
  return window.__TAURI__.core;
}

async function call(command, args) {
  try {
    return await core().invoke(command, args);
  } catch (err) {
    throw new Error(typeof err === 'string' ? err : (err && err.message) || String(err));
  }
}

/**
 * Lists a folder (all entries, hidden included, unsorted).
 * @param {string} path absolute or "~"-relative
 * @returns {Promise<{path: string, entries: object[]}>}
 */
export function listDir(path) {
  return call('list_dir', { path });
}

/**
 * Cheap change detector for a folder.
 * @param {string} path
 * @returns {Promise<string|null>} opaque stamp, null if unreadable
 */
export function dirStamp(path) {
  return call('dir_stamp', { path });
}

/**
 * Starts a streaming search; events arrive through `onEvent` as
 * {event:'batch', data:{entries}} then exactly one {event:'done', data:{...}}.
 * @param {number} tabId a new search for the same tab cancels the previous one
 * @param {{root: string, query: string, recursive: boolean, includeDirs: boolean, showHidden: boolean}} params
 * @param {(message: object) => void} onEvent
 * @returns {Promise<void>} resolves once the search has started
 */
export function search(tabId, params, onEvent) {
  const channel = new (core().Channel)();
  channel.onmessage = onEvent;
  const { root, query, recursive, includeDirs, showHidden } = params;
  return call('search', { tabId, root, query, recursive, includeDirs, showHidden, onEvent: channel });
}

/**
 * Cancels the running search of a tab (no-op if none).
 * @param {number} tabId
 * @returns {Promise<void>}
 */
export function cancelSearch(tabId) {
  return call('cancel_search', { tabId });
}

/**
 * Opens a file or package with its default application.
 * @param {string} path
 * @returns {Promise<void>}
 */
export function openPath(path) {
  return call('open_path', { path });
}

/**
 * Moves items into a folder, never overwriting.
 * @param {string[]} paths
 * @param {string} destDir
 * @returns {Promise<{moved: string[], failed: {path: string, reason: string}[]}>}
 */
export function moveItems(paths, destDir) {
  return call('move_items', { paths, destDir });
}

/**
 * Sidebar places (home, desktop, documents, downloads) and mounted volumes.
 * @returns {Promise<{name: string, path: string, kind: string}[]>}
 */
export function places() {
  return call('places');
}
