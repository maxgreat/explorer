// Virtualized file table: only visible rows (+ overscan) exist in the DOM, recycled from a pool.
// Also owns selection, keyboard navigation and drag-and-drop (source and drop targets).

import { state, activeTab, visibleEntries, indexOfPath, selectedEntries, saveState } from './state.js';
import { formatDate, formatSize, isFolder, isSameOrInside, parentOf, relativeParent } from './format.js';

const ROW_HEIGHT = 24;
const OVERSCAN = 8;
const DRAG_TYPE = 'application/x-explorer-paths';
const SVG_NS = 'http://www.w3.org/2000/svg';

let list;
let rowsEl;
let header;
let message;
let handlers;
const slots = [];            // pooled rows: { el, use, name, folder, modified, size, opened, entry, index }
let frame = 0;               // pending requestAnimationFrame id
let pendingCollapse = null;  // selected row clicked without modifiers: collapse selection on click (not on drag)
let lastClickPath = null;    // row hit by the first click of a potential double-click
let dragState = null;        // { paths } of our drag in progress; getData() is empty during dragover
let dropHighlight = null;    // element currently highlighted as a drop target

/**
 * Binds the list to the DOM.
 * @param {{
 *   onOpen: (entry: object) => void,
 *   onOpenInNewTab: (path: string) => void,
 *   onReveal: (entry: object) => void,
 *   onMove: (paths: string[], destDir: string) => void,
 *   onSelectionChange: () => void,
 * }} callbacks
 */
export function initFileList(callbacks) {
  handlers = callbacks;
  list = document.getElementById('list');
  rowsEl = document.getElementById('rows');
  header = document.getElementById('list-header');
  message = document.getElementById('list-message');
  list.addEventListener('scroll', onScroll, { passive: true });
  list.addEventListener('keydown', onKeyDown);
  list.addEventListener('mousedown', onMouseDown);
  list.addEventListener('click', onClick);
  list.addEventListener('dblclick', onDoubleClick);
  list.addEventListener('auxclick', onAuxClick);
  rowsEl.addEventListener('dragstart', onDragStart);
  document.addEventListener('dragend', endDrag);
  window.addEventListener('resize', scheduleRender);
  dropZone(list, resolveListDrop, (paths, dest) => handlers.onMove(paths, dest));
}

/** Re-renders the visible rows now (after a data, selection or setting change). */
export function renderList() {
  cancelScheduledRender();
  renderNow(false);
}

/** Renders the active tab and restores its saved scroll position (tab switch / navigation). */
export function showActiveTab() {
  cancelScheduledRender();
  renderNow(true);
}

/** Gives keyboard focus to the list without scrolling the page. */
export function focusList() {
  list.focus({ preventScroll: true });
}

/** Selects every visible entry of the active tab (⌘A). */
export function selectAll() {
  const tab = activeTab();
  const view = visibleEntries(tab);
  tab.selection = new Set(view.map((entry) => entry.path));
  tab.anchor = view.length ? view[0].path : null;
  tab.lead = view.length ? view[view.length - 1].path : null;
  selectionChanged();
}

/**
 * Scrolls so the row for `path` is fully visible.
 * @param {string} path
 */
export function scrollToPath(path) {
  const index = indexOfPath(activeTab(), path);
  if (index < 0) return;
  scrollToIndex(index);
  renderList();
}

/** @returns {boolean} true while one of our rows is being dragged */
export function isDragging() {
  return dragState !== null;
}

/**
 * Makes `el` accept dropped rows. `resolve(event)` returns `{ target, dest }` (element to highlight,
 * destination folder) for the pointer position, or null. Drops that would be no-ops or would move a
 * folder into itself are refused.
 * @param {HTMLElement} el
 * @param {(event: DragEvent) => ({target: HTMLElement, dest: string} | null)} resolve
 * @param {(paths: string[], destDir: string) => void} onDrop
 */
export function dropZone(el, resolve, onDrop) {
  el.addEventListener('dragover', (event) => {
    const hit = dropHit(event, resolve);
    highlight(hit && hit.target);
    if (!hit) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  });
  el.addEventListener('dragleave', (event) => {
    if (!el.contains(event.relatedTarget)) highlight(null);
  });
  el.addEventListener('drop', (event) => {
    event.preventDefault();
    const hit = dropHit(event, resolve);
    const paths = dragState && dragState.paths;
    endDrag();
    if (hit) onDrop(paths, hit.dest);
  });
}

// ---------------------------------------------------------------------------------------------
// Rendering

/** Scrolling and resizing render at most once per animation frame. */
function scheduleRender() {
  if (!frame) {
    frame = requestAnimationFrame(() => {
      frame = 0;
      renderNow(false);
    });
  }
}

function cancelScheduledRender() {
  cancelAnimationFrame(frame);
  frame = 0;
}

function renderNow(restoreScroll) {
  const tab = activeTab();
  const view = visibleEntries(tab);
  list.classList.toggle('searching', Boolean(tab.search));
  renderHeader();
  rowsEl.style.height = `${view.length * ROW_HEIGHT}px`;
  if (restoreScroll) list.scrollTop = tab.scrollTop;
  message.hidden = !tab.error || Boolean(tab.search);
  message.textContent = tab.error || '';
  renderRows(tab, view);
}

function renderHeader() {
  const { sortKey, sortDir } = state.settings;
  for (const col of header.querySelectorAll('.col[data-sort]')) {
    const active = col.dataset.sort === sortKey;
    col.classList.toggle('sorted', active);
    col.querySelector('.arrow').textContent = active ? (sortDir === 'asc' ? '▲' : '▼') : '';
  }
}

function renderRows(tab, view) {
  const top = list.scrollTop;
  const first = Math.max(0, Math.floor(top / ROW_HEIGHT) - OVERSCAN);
  const last = Math.min(view.length, Math.ceil((top + list.clientHeight) / ROW_HEIGHT) + OVERSCAN);
  while (slots.length < last - first) slots.push(createSlot());
  // Index i always maps to slot i % pool size, so rows that stay visible keep their content.
  const used = new Set();
  for (let i = first; i < last; i += 1) {
    const slot = slots[i % slots.length];
    fillSlot(slot, view[i], i, tab);
    used.add(slot);
  }
  for (const slot of slots) if (!used.has(slot)) parkSlot(slot);
}

function createSlot() {
  const el = document.createElement('div');
  el.draggable = true;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'icon');
  const use = document.createElementNS(SVG_NS, 'use');
  svg.append(use);
  const name = element('span', 'label');
  const nameCell = element('div', 'cell cell-name');
  nameCell.append(svg, name);
  const slot = {
    el, use, name,
    folder: element('div', 'cell cell-folder'),
    modified: element('div', 'cell'),
    size: element('div', 'cell cell-size'),
    opened: element('div', 'cell'),
    entry: null,
    index: -1,
  };
  el.append(nameCell, slot.folder, slot.modified, slot.size, slot.opened);
  parkSlot(slot);
  rowsEl.append(el);
  return slot;
}

function element(tag, className) {
  const el = document.createElement(tag);
  el.className = className;
  return el;
}

function fillSlot(slot, entry, index, tab) {
  if (slot.entry !== entry) writeSlot(slot, entry, tab);
  const el = slot.el;
  if (slot.index !== index) {
    slot.index = index;
    el.style.transform = `translateY(${index * ROW_HEIGHT}px)`;
    el.classList.toggle('odd', index % 2 === 1);
  }
  el.classList.toggle('selected', tab.selection.has(entry.path));
  el.classList.toggle('cut', Boolean(state.cut && state.cut.has(entry.path)));
}

function writeSlot(slot, entry, tab) {
  const folder = isFolder(entry);
  slot.entry = entry;
  slot.index = -1;
  slot.el.hidden = false;
  slot.el.className = ['row', folder && 'folder', entry.isPackage && 'package', entry.isSymlink && 'symlink']
    .filter(Boolean).join(' ');
  slot.el.dataset.path = entry.path;
  slot.use.setAttribute('href', folder ? '#i-folder' : entry.isPackage ? '#i-app' : '#i-file');
  slot.name.textContent = entry.name;
  slot.folder.textContent = tab.search ? relativeParent(tab.search.root, entry.path) : '';
  slot.modified.textContent = formatDate(entry.modified);
  slot.size.textContent = formatSize(entry.size);
  slot.opened.textContent = formatDate(entry.lastOpened);
}

/** Unused pool rows stay in the DOM (a dragged row must not be detached) but stop being `.row`s. */
function parkSlot(slot) {
  if (slot.el.className === 'row-spare') return;
  slot.entry = null;
  slot.index = -1;
  slot.el.className = 'row-spare';
  slot.el.removeAttribute('data-path');
  slot.el.hidden = true;
}

/** Adjusts scrollTop so row `index` is fully visible below the sticky header (caller renders). */
function scrollToIndex(index) {
  const headerHeight = header.offsetHeight;
  const rowTop = index * ROW_HEIGHT;
  if (rowTop < list.scrollTop) list.scrollTop = rowTop;
  else if (headerHeight + rowTop + ROW_HEIGHT > list.scrollTop + list.clientHeight) {
    list.scrollTop = headerHeight + rowTop + ROW_HEIGHT - list.clientHeight;
  }
}

function onScroll() {
  activeTab().scrollTop = list.scrollTop;
  scheduleRender();
}

// ---------------------------------------------------------------------------------------------
// Selection

function selectionChanged() {
  renderList();
  handlers.onSelectionChange();
}

function selectOnly(tab, path) {
  tab.selection = new Set([path]);
  tab.anchor = path;
  tab.lead = path;
}

function toggleOne(tab, path) {
  if (!tab.selection.delete(path)) tab.selection.add(path);
  tab.anchor = path;
  tab.lead = path;
}

function selectRange(tab, index) {
  const view = visibleEntries(tab);
  let from = indexOfPath(tab, tab.anchor);
  if (from < 0) {
    from = index;
    tab.anchor = view[index].path;
  }
  const [lo, hi] = from <= index ? [from, index] : [index, from];
  tab.selection = new Set(view.slice(lo, hi + 1).map((entry) => entry.path));
  tab.lead = view[index].path;
}

function clearSelection(tab) {
  if (!tab.selection.size) return;
  tab.selection = new Set();
  tab.anchor = null;
  tab.lead = null;
  selectionChanged();
}

/** Entry shown by the row under `target`, or null (header, empty space). */
function entryAt(target) {
  const row = target.closest('.row');
  if (!row) return null;
  const tab = activeTab();
  const index = indexOfPath(tab, row.dataset.path);
  return index >= 0 ? visibleEntries(tab)[index] : null;
}

/** Selected entry under the keyboard cursor, else the first selected one (Enter opens it). */
function leadEntry(tab) {
  const index = tab.selection.has(tab.lead) ? indexOfPath(tab, tab.lead) : -1;
  return index >= 0 ? visibleEntries(tab)[index] : selectedEntries(tab)[0] || null;
}

// ---------------------------------------------------------------------------------------------
// Mouse

function onMouseDown(event) {
  pendingCollapse = null;
  if (event.button !== 0 || event.target.closest('#list-header') || onScrollbar(event)) return;
  const tab = activeTab();
  const entry = entryAt(event.target);
  if (!entry) return clearSelection(tab);
  if (event.metaKey) toggleOne(tab, entry.path);
  else if (event.shiftKey) selectRange(tab, indexOfPath(tab, entry.path));
  else if (!tab.selection.has(entry.path)) selectOnly(tab, entry.path);
  else {
    pendingCollapse = entry.path;  // keep a multi-selection intact in case this press starts a drag
    return;
  }
  selectionChanged();
}

/** True when the press is on the list's own (non-overlay) scrollbar. */
function onScrollbar(event) {
  return event.clientX - list.getBoundingClientRect().left >= list.clientWidth;
}

function onClick(event) {
  const col = event.target.closest('#list-header .col[data-sort]');
  if (col) return sortBy(col.dataset.sort);
  const entry = entryAt(event.target);
  if (event.detail === 1) lastClickPath = entry && entry.path;
  if (!entry) return;
  if (pendingCollapse === entry.path) {
    selectOnly(activeTab(), entry.path);
    selectionChanged();
  }
  pendingCollapse = null;
  const plainClick = !event.metaKey && !event.shiftKey;  // ⌘/⇧-click only changes the selection
  if (plainClick && event.target.closest('.cell-folder') && activeTab().search) {
    lastClickPath = null;  // the view changes under the pointer; don't treat a second click as a double-click
    handlers.onReveal(entry);
  }
}

function onDoubleClick(event) {
  const entry = entryAt(event.target);
  if (entry && entry.path === lastClickPath) handlers.onOpen(entry);
}

function onAuxClick(event) {
  if (event.button !== 1) return;
  const entry = entryAt(event.target);
  if (!entry || !isFolder(entry)) return;
  event.preventDefault();
  handlers.onOpenInNewTab(entry.path);
}

function sortBy(key) {
  const settings = state.settings;
  if (settings.sortKey === key) {
    settings.sortDir = settings.sortDir === 'asc' ? 'desc' : 'asc';
  } else {
    settings.sortKey = key;
    settings.sortDir = key === 'name' ? 'asc' : 'desc';  // dates and sizes: newest / biggest first
  }
  saveState();
  renderList();
}

// ---------------------------------------------------------------------------------------------
// Keyboard (plain keys only; ⌘/⌥ shortcuts are global, see main.js)

// Each move maps (cursor index or -1, row count, rows per page) to the wanted index.
const CURSOR_MOVES = new Map([
  ['ArrowDown', (i) => i + 1],
  ['ArrowUp', (i, count) => (i < 0 ? count - 1 : i - 1)],
  ['Home', () => 0],
  ['End', (i, count) => count - 1],
  ['PageDown', (i, count, page) => Math.max(i, 0) + page],
  ['PageUp', (i, count, page) => Math.max(i, 0) - page],
]);

function onKeyDown(event) {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const move = CURSOR_MOVES.get(event.key);
  if (move) {
    event.preventDefault();
    moveCursor(move, event.shiftKey);
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const entry = leadEntry(activeTab());
    if (entry) handlers.onOpen(entry);
  }
}

function moveCursor(move, extend) {
  const tab = activeTab();
  const view = visibleEntries(tab);
  if (!view.length) return;
  const wanted = move(indexOfPath(tab, tab.lead), view.length, pageSize());
  const index = Math.min(Math.max(wanted, 0), view.length - 1);
  if (extend) selectRange(tab, index);
  else selectOnly(tab, view[index].path);
  scrollToIndex(index);
  selectionChanged();
}

function pageSize() {
  return Math.max(1, Math.floor((list.clientHeight - header.offsetHeight) / ROW_HEIGHT) - 1);
}

// ---------------------------------------------------------------------------------------------
// Drag and drop

function onDragStart(event) {
  const entry = entryAt(event.target);
  if (!entry) return;
  const tab = activeTab();
  pendingCollapse = null;
  if (!tab.selection.has(entry.path)) {
    selectOnly(tab, entry.path);
    selectionChanged();
  }
  const paths = selectedEntries(tab).map((selected) => selected.path);
  dragState = { paths };
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(paths));
}

function endDrag() {
  dragState = null;
  highlight(null);
}

function dropHit(event, resolve) {
  if (!dragState) return null;
  const hit = resolve(event);
  return hit && canDrop(dragState.paths, hit.dest) ? hit : null;
}

/** Refuses moving an item into itself/its subtree and drops where nothing would move. */
function canDrop(paths, dest) {
  return paths.every((path) => !isSameOrInside(dest, path)) && paths.some((path) => parentOf(path) !== dest);
}

/**
 * Folder rows take the drop; anything else in the list means "this tab's folder". Not in search
 * results: they come from many folders, so a drop on a file row there must not move anything.
 */
function resolveListDrop(event) {
  const row = event.target.closest('.row');
  const entry = row && entryAt(row);
  if (entry && isFolder(entry)) return { target: row, dest: entry.path };
  const tab = activeTab();
  return tab.error || tab.search ? null : { target: list, dest: tab.path };
}

function highlight(el) {
  if (dropHighlight && dropHighlight !== el) dropHighlight.classList.remove('drop-target');
  dropHighlight = el || null;
  // Re-added on every dragover: a re-render may have reset the row's classes.
  if (dropHighlight) dropHighlight.classList.add('drop-target');
}
