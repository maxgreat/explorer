// Per-tab search: search box (debounced), "Subfolders"/"Folders" toggles and streamed results.
// Each running search object doubles as its token: events for a search that is no longer the
// tab's current one are dropped.

import * as api from './api.js';
import { state, activeTab, saveState } from './state.js';
import { baseName, formatCount } from './format.js';
import { focusList } from './filelist.js';

const DEBOUNCE_MS = 200;
const FLUSH_MS = 150;

let input;
let recursiveButton;
let dirsButton;
let handlers;
const debounce = { tab: null, timer: 0 };

/**
 * Binds the search box and its toggles.
 * @param {{
 *   onReset: (tab: object) => void,
 *   onResults: (tab: object) => void,
 *   onError: (message: string) => void,
 * }} callbacks `onReset`: a search started or ended; `onResults`: new results or completion
 */
export function initSearch(callbacks) {
  handlers = callbacks;
  input = document.getElementById('search');
  recursiveButton = document.getElementById('toggle-recursive');
  dirsButton = document.getElementById('toggle-dirs');
  input.addEventListener('input', onInput);
  input.addEventListener('keydown', onInputKey);
  recursiveButton.addEventListener('click', () => toggleSetting('recursive'));
  dirsButton.addEventListener('click', () => toggleSetting('includeDirs'));
  renderToggles();
}

/**
 * Syncs the box with a tab: its query (if searching) and "Search in <folder>" placeholder.
 * @param {object} tab
 */
export function showSearchOf(tab) {
  const query = tab.search ? tab.search.query : '';
  if (input.value !== query) input.value = query;
  input.placeholder = `Search in ${baseName(tab.path)}`;
}

/** Focuses the search box and selects its text (⌘F). */
export function focusSearch() {
  input.focus();
  input.select();
}

/**
 * Starts (or restarts) a search of the tab's folder. The backend cancels the tab's previous search.
 * @param {object} tab
 * @param {string} query
 */
export function startSearch(tab, query) {
  const { recursive, includeDirs, showHidden } = state.settings;
  if (tab.search) clearTimeout(tab.search.flushTimer);
  const root = tab.path;
  const search = { query, root, results: [], pending: [], running: true, summary: null, error: null, flushTimer: 0 };
  tab.search = search;
  resetView(tab);
  const onMessage = (message) => onEvent(tab, search, message);
  api.search(tab.id, { root, query, recursive, includeDirs, showHidden }, onMessage)
    .catch((err) => onFailure(tab, search, err));
  handlers.onReset(tab);
}

/**
 * Leaves search mode for a tab, cancelling its backend search if still running.
 * @param {object} tab
 */
export function stopSearch(tab) {
  if (debounce.tab === tab) clearTimeout(debounce.timer);
  const search = tab.search;
  if (!search) return;
  clearTimeout(search.flushTimer);
  tab.search = null;
  resetView(tab);
  if (search.running) api.cancelSearch(tab.id).catch(() => {});
}

/** Re-runs the query of every tab in search mode (a setting it depends on changed). */
export function rerunSearches() {
  for (const tab of state.tabs) {
    if (tab.search) startSearch(tab, tab.search.query);
  }
}

/**
 * Status-bar text for a search: progress, then the summary.
 * @param {object} search a tab's `search` object
 * @returns {string}
 */
export function searchStatus(search) {
  if (search.error) return 'Search failed';
  if (search.running) return `Searching… ${search.results.length.toLocaleString()} found`;
  const { total, truncated, elapsedMs, unreadable } = search.summary;
  let text = `${formatCount(total, 'result')} in ${(elapsedMs / 1000).toFixed(2)} s`;
  if (truncated) text += ` · first ${search.results.length.toLocaleString()} shown`;
  if (unreadable) text += ` · ${formatCount(unreadable, 'folder')} unreadable`;
  return text;
}

function resetView(tab) {
  tab.selection = new Set();
  tab.anchor = null;
  tab.lead = null;
  tab.scrollTop = 0;
}

function onInput() {
  const tab = activeTab();
  const query = input.value;
  clearTimeout(debounce.timer);
  debounce.tab = tab;
  debounce.timer = setTimeout(() => applyQuery(tab, query), DEBOUNCE_MS);
}

function applyQuery(tab, query) {
  debounce.tab = null;
  if (!state.tabs.includes(tab)) return;
  if (query.trim()) {
    startSearch(tab, query);
  } else if (tab.search) {
    stopSearch(tab);
    handlers.onReset(tab);
  }
}

function onInputKey(event) {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  clearTimeout(debounce.timer);
  input.value = '';
  applyQuery(activeTab(), '');
  focusList();  // so arrows, Backspace, ⌘W… work again right away
}

function toggleSetting(flag) {
  state.settings[flag] = !state.settings[flag];
  saveState();
  renderToggles();
  rerunSearches();
}

function renderToggles() {
  recursiveButton.setAttribute('aria-pressed', String(state.settings.recursive));
  dirsButton.setAttribute('aria-pressed', String(state.settings.includeDirs));
}

function onEvent(tab, search, message) {
  if (tab.search !== search) return;  // late event from an older search
  if (message.event === 'batch') {
    search.pending = search.pending.concat(message.data.entries);
    scheduleFlush(tab, search);
  } else if (message.event === 'done') {
    clearTimeout(search.flushTimer);
    flush(search);
    search.running = false;
    search.summary = message.data;
    handlers.onResults(tab);
  }
}

/** Results are appended (and so re-sorted and re-rendered) at most every FLUSH_MS. */
function scheduleFlush(tab, search) {
  if (search.flushTimer) return;
  search.flushTimer = setTimeout(() => {
    search.flushTimer = 0;
    if (tab.search !== search) return;
    flush(search);
    handlers.onResults(tab);
  }, FLUSH_MS);
}

function flush(search) {
  for (const entry of search.pending) search.results.push(entry);
  search.pending = [];
}

function onFailure(tab, search, err) {
  if (tab.search !== search) return;
  clearTimeout(search.flushTimer);
  search.running = false;
  search.error = err.message;
  handlers.onResults(tab);
  handlers.onError(err.message);
}
