// Entry point: wires the modules together and owns navigation, moves, the status bar,
// global shortcuts and change polling.

import * as api from './api.js';
import {
  state, activeTab, createTab, restoreState, saveState, visibleEntries, hiddenCount, selectedEntries,
} from './state.js';
import { baseName, formatCount, formatSize, isFolder, isSameOrInside, parentOf } from './format.js';
import { initFileList, renderList, showActiveTab, focusList, selectAll, scrollToPath } from './filelist.js';
import { initTabs, renderTabs } from './tabs.js';
import { initSidebar, renderPlaces, markActivePlace } from './sidebar.js';
import { initPathbar, renderPathbar, editPath } from './pathbar.js';
import {
  initSearch, showSearchOf, focusSearch, startSearch, stopSearch, rerunSearches, searchStatus,
} from './search.js';

const POLL_MS = 1500;
const MESSAGE_MS = 6000;

const status = { message: null, timer: 0 };
let polling = false;

function byId(id) {
  return document.getElementById(id);
}

// ---------------------------------------------------------------------------------------------
// Startup

async function start() {
  const saved = restoreState();
  const places = await fetchPlaces();
  state.tabs = (saved.paths.length ? saved.paths : [state.home]).map(createTab);
  state.activeIndex = saved.active;
  initModules();
  bindGlobalEvents();
  // Each tab loads on its own, so one slow folder (sleeping disk, network share) blocks nothing.
  // Started before the first render: each marks itself as loading synchronously.
  state.tabs.forEach(restoreTab);
  renderPlaces(places);
  renderAll();
  focusList();
  setInterval(pollActiveFolder, POLL_MS);
}

/** Loads a restored tab; a folder that no longer opens falls back to home. */
async function restoreTab(tab) {
  const token = ++tab.loadToken;
  tab.pendingPath = tab.path;
  let folder = await readFolder(tab.path);
  if (folder.error) folder = await readFolder(state.home);
  if (token !== tab.loadToken) return;  // the user navigated meanwhile
  tab.pendingPath = null;
  applyFolder(tab, folder);
  renderTab(tab);
}

function initModules() {
  initFileList({
    onOpen: openEntry,
    onOpenInNewTab: (path) => openTab(path, false),
    onReveal: (entry) => navigate(activeTab(), parentOf(entry.path), { select: entry.path }),
    onMove: moveItems,
    onSelectionChange: renderStatus,
  });
  initTabs({
    onSelect: selectTab,
    onClose: closeTab,
    onNew: () => openTab(activeTab().path, true),
    onMove: moveItems,
  });
  initSidebar({
    onNavigate: (path) => navigate(activeTab(), path),
    onOpenInNewTab: (path) => openTab(path, false),
    onMove: moveItems,
  });
  initPathbar({
    onNavigate: (path) => navigate(activeTab(), path),
    onSubmit: (text) => navigate(activeTab(), text, { strict: true }),
    onMove: moveItems,
  });
  initSearch({
    onReset: renderTab,
    onResults: (tab) => {
      if (tab === activeTab()) renderListAndStatus();
    },
    onError: (text) => flash(text, true),
  });
}

function bindGlobalEvents() {
  document.addEventListener('keydown', onKeyDown);
  // WebKit's default menu offers "Reload", which would wipe all state.
  document.addEventListener('contextmenu', (event) => {
    if (!isTextInput(event.target)) event.preventDefault();
  });
  // Clicking chrome (buttons, tabs, sidebar, path bar) must not take focus from the list or a field.
  document.addEventListener('mousedown', (event) => {
    if (!event.target.closest('input, #list')) event.preventDefault();
  });
  window.addEventListener('focus', () => {
    reload(activeTab());
    refreshPlaces();
  });
  byId('back').addEventListener('click', goBack);
  byId('forward').addEventListener('click', goForward);
  byId('up').addEventListener('click', goUp);
  byId('toggle-hidden').addEventListener('click', toggleHidden);
}

async function fetchPlaces() {
  try {
    const places = await api.places();
    const home = places.find((place) => place.kind === 'home');
    if (home) state.home = home.path;
    return places;
  } catch (err) {
    flash(err.message, true);
    return [];
  }
}

async function refreshPlaces() {
  renderPlaces(await fetchPlaces());
}

// ---------------------------------------------------------------------------------------------
// Folders and navigation

/** Reads a folder listing and its change stamp. Never throws: failures land in `error`. */
async function readFolder(path) {
  const [listing, stamp] = await Promise.all([
    api.listDir(path).catch((err) => ({ error: err.message })),
    api.dirStamp(path).catch(() => null),
  ]);
  if (listing.error) return { path, entries: [], error: listing.error, stamp };
  return { path: listing.path, entries: listing.entries, error: null, stamp };
}

function applyFolder(tab, folder) {
  tab.path = folder.path;
  tab.entries = folder.entries;
  tab.error = folder.error;
  tab.stamp = folder.stamp;
}

/**
 * Shows `path` in `tab`. A folder that can't be read is still shown (with its error) unless
 * `strict`, in which case the error goes to the status bar and the tab is left unchanged.
 * Only the latest navigation of a tab is applied.
 */
async function navigate(tab, path, { select = null, history = 'push', strict = false } = {}) {
  const token = ++tab.loadToken;
  tab.pendingPath = path;
  const folder = await readFolder(path);
  if (token !== tab.loadToken) return;
  tab.pendingPath = null;
  if (strict && folder.error) return flash(folder.error, true);
  stopSearch(tab);
  if (history === 'push' && folder.path !== tab.path) {
    tab.back.push(tab.path);
    tab.forward = [];
  }
  applyFolder(tab, folder);
  tab.selection = new Set(select ? [select] : []);
  tab.anchor = select;
  tab.lead = select;
  tab.scrollTop = 0;
  saveState();
  if (tab !== activeTab()) return renderTabs();
  renderAll();
  focusList();
  if (select) scrollToPath(select);
}

function goBack() {
  stepHistory(activeTab(), 'back', 'forward');
}

function goForward() {
  stepHistory(activeTab(), 'forward', 'back');
}

/**
 * Moves one step through the history. The stacks change at once (not when the folder has
 * loaded), so pressing Back twice quickly really goes back two steps.
 */
function stepHistory(tab, from, to) {
  if (!tab[from].length) return;
  const target = tab[from].pop();
  tab[to].push(tab.pendingPath || tab.path);
  renderToolbar(tab);
  navigate(tab, target, { history: 'none' });
}

/** Goes to the parent folder and selects the folder we came from. */
function goUp() {
  const tab = activeTab();
  if (tab.path !== '/') navigate(tab, parentOf(tab.path), { select: tab.path });
}

/** Re-reads a tab's folder, keeping selection and scroll position. */
async function reload(tab) {
  const { path, loadToken } = tab;
  const folder = await readFolder(path);
  if (tab.loadToken !== loadToken || tab.path !== path) return;  // a navigation happened meanwhile
  applyFolder(tab, folder);
  if (tab === activeTab()) renderListAndStatus();
}

/** Re-runs the tab's search, or reloads its folder when it is not searching (⌘R / F5, moves). */
function refresh(tab) {
  if (tab.search) startSearch(tab, tab.search.query);
  else reload(tab);
}

function refreshActive() {
  refresh(activeTab());
}

/** Reloads the active folder when its stamp changes (visible window, folder mode only). */
async function pollActiveFolder() {
  const tab = activeTab();
  if (polling || document.hidden || tab.search) return;
  polling = true;
  const path = tab.path;
  const stamp = await api.dirStamp(path).catch(() => null);
  polling = false;
  if (tab.path === path && !tab.search && stamp !== tab.stamp) reload(tab);
}

function openEntry(entry) {
  if (isFolder(entry)) navigate(activeTab(), entry.path);
  else openFile(activeTab(), entry.path);
}

async function openFile(tab, path) {
  try {
    await api.openPath(path);
    if (!tab.search) reload(tab);  // picks up the new "Last opened" date
  } catch (err) {
    flash(err.message, true);
  }
}

function toggleHidden() {
  state.settings.showHidden = !state.settings.showHidden;
  saveState();
  renderToolbar(activeTab());
  rerunSearches();
  renderListAndStatus();
}

// ---------------------------------------------------------------------------------------------
// Tabs

function openTab(path, activate) {
  const tab = createTab(path);
  state.tabs.push(tab);
  if (activate) state.activeIndex = state.tabs.length - 1;
  renderTab(tab);
  navigate(tab, path, { history: 'none' });
}

function closeTab(index) {
  if (state.tabs.length < 2) return;
  const [tab] = state.tabs.splice(index, 1);
  stopSearch(tab);
  if (state.activeIndex > index || state.activeIndex === state.tabs.length) state.activeIndex -= 1;
  saveState();
  renderAll();
}

function selectTab(index) {
  if (index < 0 || index >= state.tabs.length || index === state.activeIndex) return;
  state.activeIndex = index;
  saveState();
  renderAll();
  focusList();
}

function cycleTab(step) {
  const count = state.tabs.length;
  selectTab((state.activeIndex + step + count) % count);
}

// ---------------------------------------------------------------------------------------------
// Moving (drag-and-drop and ⌘X / ⌘V)

async function moveItems(paths, destDir) {
  try {
    const report = await api.moveItems(paths, destDir);
    reportMove(report, destDir);
    forgetMovedFromCut(paths, report, destDir);
  } catch (err) {
    flash(err.message, true);
  }
  refreshAfterMove(paths, destDir);
}

/**
 * Reloads every tab a move can affect: tabs showing a source folder, the destination, or a
 * folder that was itself moved away; and re-runs searches whose root contains any of them.
 */
function refreshAfterMove(paths, destDir) {
  const folders = [destDir, ...paths.map(parentOf)];
  for (const tab of state.tabs) {
    if (folders.includes(tab.path) || paths.some((path) => isSameOrInside(tab.path, path))) reload(tab);
    if (tab.search && folders.some((folder) => isSameOrInside(folder, tab.search.root))) {
      startSearch(tab, tab.search.query);
    }
  }
}

/** Items moved away (by paste or by drag) are no longer waiting to be pasted. */
function forgetMovedFromCut(paths, { failed }, destDir) {
  if (!state.cut) return;
  const failedPaths = new Set(failed.map((failure) => failure.path));
  for (const path of paths) {
    if (!failedPaths.has(path) && parentOf(path) !== destDir) state.cut.delete(path);
  }
  if (!state.cut.size) state.cut = null;
  renderMessage();
  renderList();
}

function reportMove({ moved, failed }, destDir) {
  const movedText = moved.length ? `Moved ${formatCount(moved.length, 'item')} to ${baseName(destDir)}` : '';
  if (!failed.length) {
    flash(movedText || `Already in ${baseName(destDir)}`);
    return;
  }
  const first = `Couldn’t move “${baseName(failed[0].path)}”: ${failed[0].reason}`;
  const more = failed.length > 1 ? ` (and ${failed.length - 1} more)` : '';
  flash([movedText, first + more].filter(Boolean).join(' · '), true);
}

function cutSelection() {
  const paths = selectedEntries(activeTab()).map((entry) => entry.path);
  if (!paths.length) return;
  state.cut = new Set(paths);
  clearFlash();
  renderList();
}

function paste() {
  if (state.cut) moveItems([...state.cut], activeTab().path);
}

function cancelCut() {
  if (!state.cut) return;
  state.cut = null;
  renderMessage();
  renderList();
}

// ---------------------------------------------------------------------------------------------
// Rendering

function renderAll() {
  const tab = activeTab();
  renderTabs();
  renderToolbar(tab);
  renderPathbar(tab.path);
  markActivePlace(tab.path);
  showSearchOf(tab);
  showActiveTab();
  renderStatus();
}

/** Re-renders after `tab` changed: everything if it is the visible tab, else just the tab bar. */
function renderTab(tab) {
  if (tab === activeTab()) renderAll();
  else renderTabs();
}

function renderListAndStatus() {
  renderList();
  renderStatus();
}

function renderToolbar(tab) {
  byId('back').disabled = !tab.back.length;
  byId('forward').disabled = !tab.forward.length;
  byId('up').disabled = tab.path === '/';
  byId('toggle-hidden').setAttribute('aria-pressed', String(state.settings.showHidden));
}

function renderStatus() {
  const tab = activeTab();
  const summary = tab.search ? searchStatus(tab.search) : folderStatus(tab);
  const selection = selectionStatus(selectedEntries(tab));
  byId('status-info').textContent = selection ? `${summary} · ${selection}` : summary;
}

function folderStatus(tab) {
  if (tab.pendingPath && !tab.entries.length && !tab.error) return 'Loading…';
  const items = formatCount(visibleEntries(tab).length, 'item');
  const hidden = hiddenCount(tab);
  return hidden ? `${items} (${hidden.toLocaleString()} hidden)` : items;
}

/** "3 selected (12.4 MB)"; the size counts files only (folders and packages have none). */
function selectionStatus(entries) {
  if (!entries.length) return '';
  const count = `${entries.length.toLocaleString()} selected`;
  const files = entries.filter((entry) => entry.size != null);
  if (!files.length) return count;
  return `${count} (${formatSize(files.reduce((sum, entry) => sum + entry.size, 0))})`;
}

/** Shows a transient message on the right of the status bar for MESSAGE_MS. */
function flash(text, isError = false) {
  clearTimeout(status.timer);
  status.message = { text, isError };
  status.timer = setTimeout(clearFlash, MESSAGE_MS);
  renderMessage();
}

function clearFlash() {
  clearTimeout(status.timer);
  status.message = null;
  renderMessage();
}

/** The transient message if any, else the pending-cut hint. */
function renderMessage() {
  const cutHint = state.cut && { text: `${formatCount(state.cut.size, 'item')} ready to move — paste with ⌘V` };
  const message = status.message || cutHint;
  const el = byId('status-message');
  el.textContent = message ? message.text : '';
  el.classList.toggle('error', Boolean(message && message.isError));
}

// ---------------------------------------------------------------------------------------------
// Global keyboard shortcuts (never while typing in a field; list keys live in filelist.js)

const COMMAND_KEYS = new Map([
  ['t', () => openTab(activeTab().path, true)],
  ['w', () => closeTab(state.activeIndex)],
  ['[', goBack],
  [']', goForward],
  ['ArrowUp', goUp],
  ['l', editPath],
  ['f', focusSearch],
  ['r', refreshActive],
  ['a', selectAll],
  ['x', cutSelection],
  ['v', paste],
]);
const OPTION_KEYS = new Map([['ArrowLeft', goBack], ['ArrowRight', goForward], ['ArrowUp', goUp]]);
const PLAIN_KEYS = new Map([['Backspace', goBack], ['F5', refreshActive], ['Escape', cancelCut]]);

function onKeyDown(event) {
  if (isTextInput(event.target)) return;
  const action = shortcutFor(event);
  if (!action) return;
  event.preventDefault();  // keep the native Edit menu (Select All, Paste…) from acting too
  action();
}

function shortcutFor(event) {
  const { metaKey: cmd, ctrlKey: ctrl, altKey: alt, shiftKey: shift } = event;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (ctrl && !cmd && !alt && key === 'Tab') return () => cycleTab(shift ? -1 : 1);
  if (ctrl) return null;
  if (cmd && shift && !alt) return event.key === '.' || event.code === 'Period' ? toggleHidden : null;
  if (cmd && !alt) return COMMAND_KEYS.get(key) || tabNumberShortcut(event);
  if (alt && !cmd && !shift) return OPTION_KEYS.get(key);
  if (!cmd && !alt && !shift) return PLAIN_KEYS.get(key);
  return null;
}

/** ⌘1…⌘9 select a tab (by physical key, so it also works on non-QWERTY layouts). */
function tabNumberShortcut(event) {
  const match = /^Digit([1-9])$/.exec(event.code);
  return match ? () => selectTab(Number(match[1]) - 1) : null;
}

function isTextInput(target) {
  return Boolean(target && target.matches && target.matches('input, textarea'));
}

start();
