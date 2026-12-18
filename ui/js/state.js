// App state (tabs, active tab, settings), derived views and persistence in localStorage.

import { compareEntries } from './format.js';

const STORAGE_KEY = 'explorer.v1';
const SORT_KEYS = ['name', 'modified', 'size', 'lastOpened'];

/**
 * The single mutable app state shared by all modules.
 * `cut` is a Set of paths marked with ⌘X (session only); `home` comes from places() ("~" until then).
 */
export const state = {
  tabs: [],
  activeIndex: 0,
  settings: {
    sortKey: 'name',
    sortDir: 'asc',
    showHidden: false,
    recursive: false,
    includeDirs: false,
  },
  cut: null,
  home: '~',
};

let nextTabId = 1;

/**
 * Creates a tab object (not added to `state.tabs`).
 * @param {string} path
 */
export function createTab(path) {
  return {
    id: nextTabId++,
    path,
    back: [],
    forward: [],
    selection: new Set(),
    anchor: null,      // path where Shift ranges start
    lead: null,        // path the keyboard cursor is on
    scrollTop: 0,
    search: null,      // { query, root, results, pending, running, summary, error, token, flushTimer }
    entries: [],
    error: null,       // message when the folder can't be read
    stamp: null,       // last dir_stamp seen, for change polling
    loadToken: 0,      // increments per navigation so stale loads are dropped
    pendingPath: null, // target of the navigation still loading (Back/Forward build on it)
    view: null,        // memoized sorted + filtered entries (see visibleEntries)
  };
}

/** @returns {object} the active tab */
export function activeTab() {
  return state.tabs[state.activeIndex];
}

/**
 * Entries shown for a tab (search results or folder listing), filtered by the hidden setting
 * and sorted. Memoized per tab: rebuilt when the source array or a setting changes; entries
 * appended to the same source (streamed search results) are sorted and merged in.
 * @param {object} tab
 * @returns {object[]}
 */
export function visibleEntries(tab) {
  return memoView(tab).entries;
}

/**
 * Number of entries filtered out because they are hidden.
 * @param {object} tab
 */
export function hiddenCount(tab) {
  return memoView(tab).hidden;
}

/**
 * Index of `path` in the tab's visible entries, or -1.
 * @param {object} tab
 * @param {string|null} path
 */
export function indexOfPath(tab, path) {
  const view = memoView(tab);
  if (!view.index) view.index = new Map(view.entries.map((entry, i) => [entry.path, i]));
  const i = path == null ? undefined : view.index.get(path);
  return i === undefined ? -1 : i;
}

/**
 * Selected entries that are currently visible, in display order.
 * @param {object} tab
 * @returns {object[]}
 */
export function selectedEntries(tab) {
  const entries = visibleEntries(tab);
  return [...tab.selection]
    .map((path) => indexOfPath(tab, path))
    .filter((i) => i >= 0)
    .sort((a, b) => a - b)
    .map((i) => entries[i]);
}

function memoView(tab) {
  const source = tab.search ? tab.search.results : tab.entries;
  const { sortKey, sortDir, showHidden } = state.settings;
  const key = `${sortKey}|${sortDir}|${showHidden}`;
  let view = tab.view;
  if (!view || view.source !== source || view.key !== key) {
    view = { source, key, length: 0, entries: [], hidden: 0, index: null };
  }
  if (view.length !== source.length) view = extendView(view, source);
  tab.view = view;
  return view;
}

/** Filters and sorts the source entries the view hasn't seen yet, then merges them in. */
function extendView(view, source) {
  const { sortKey, sortDir, showHidden } = state.settings;
  const compare = compareEntries(sortKey, sortDir);
  const fresh = source.slice(view.length);
  const added = (showHidden ? fresh : fresh.filter((entry) => !entry.isHidden)).sort(compare);
  return {
    source,
    key: view.key,
    length: source.length,
    entries: mergeSorted(view.entries, added, compare),
    hidden: view.hidden + fresh.length - added.length,
    index: null,
  };
}

function mergeSorted(a, b, compare) {
  if (!a.length) return b;
  const merged = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) merged.push(compare(b[j], a[i]) < 0 ? b[j++] : a[i++]);
  while (i < a.length) merged.push(a[i++]);
  while (j < b.length) merged.push(b[j++]);
  return merged;
}

/** Writes tab paths, active index and settings to localStorage. */
export function saveState() {
  const data = { tabs: state.tabs.map((tab) => tab.path), active: state.activeIndex, ...state.settings };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    // Storage full or unavailable: persistence is best-effort.
  }
}

/**
 * Applies saved settings to `state.settings` and returns the saved tabs.
 * Invalid or missing data falls back to defaults.
 * @returns {{paths: string[], active: number}}
 */
export function restoreState() {
  const data = readStorage();
  applySettings(data);
  const paths = Array.isArray(data.tabs) ? data.tabs.filter((p) => typeof p === 'string' && p) : [];
  const active = Number.isInteger(data.active) && data.active >= 0 && data.active < paths.length ? data.active : 0;
  return { paths, active };
}

function readStorage() {
  try {
    const data = JSON.parse(localStorage.getItem(STORAGE_KEY));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function applySettings(data) {
  const settings = state.settings;
  if (SORT_KEYS.includes(data.sortKey)) settings.sortKey = data.sortKey;
  if (data.sortDir === 'asc' || data.sortDir === 'desc') settings.sortDir = data.sortDir;
  for (const flag of ['showHidden', 'recursive', 'includeDirs']) {
    if (typeof data[flag] === 'boolean') settings[flag] = data[flag];
  }
}
