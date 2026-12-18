// Tab bar: one `.tab` per tab, close buttons, "+" button, drop target and hover-to-switch while dragging.

import { state } from './state.js';
import { baseName } from './format.js';
import { dropZone, isDragging } from './filelist.js';

const HOVER_SWITCH_MS = 600;
const SVG_NS = 'http://www.w3.org/2000/svg';

let tabsEl;
let newTabButton;
let handlers;
const hover = { index: -1, timer: 0 };

/**
 * Binds the tab bar.
 * @param {{
 *   onSelect: (index: number) => void,
 *   onClose: (index: number) => void,
 *   onNew: () => void,
 *   onMove: (paths: string[], destDir: string) => void,
 * }} callbacks
 */
export function initTabs(callbacks) {
  handlers = callbacks;
  tabsEl = document.getElementById('tabs');
  newTabButton = document.getElementById('new-tab');
  tabsEl.addEventListener('click', onClick);
  tabsEl.addEventListener('auxclick', onAuxClick);
  tabsEl.addEventListener('dragover', onDragHover);
  tabsEl.addEventListener('dragleave', (event) => {
    if (!tabsEl.contains(event.relatedTarget)) cancelHover();
  });
  document.addEventListener('dragend', cancelHover);
  document.addEventListener('drop', cancelHover);
  dropZone(tabsEl, resolveDrop, (paths, dest) => handlers.onMove(paths, dest));
}

/** Rebuilds the tab elements from `state.tabs`. */
export function renderTabs() {
  for (const el of tabsEl.querySelectorAll('.tab')) el.remove();
  newTabButton.before(...state.tabs.map(tabElement));
}

function tabElement(tab, index) {
  const el = document.createElement('div');
  el.className = index === state.activeIndex ? 'tab active' : 'tab';
  el.dataset.index = String(index);
  el.title = tab.path;
  const label = document.createElement('span');
  label.className = 'tab-label';
  label.textContent = tab.search ? `Search: ${tab.search.query}` : baseName(tab.path);
  el.append(label);
  if (state.tabs.length > 1) el.append(closeButton());
  return el;
}

function closeButton() {
  const button = document.createElement('button');
  button.className = 'tab-close';
  button.title = 'Close tab (⌘W)';
  button.setAttribute('aria-label', 'Close tab');
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'icon stroke');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', '#i-close');
  svg.append(use);
  button.append(svg);
  return button;
}

/** Index of the tab element containing `target`, or -1. */
function tabIndexAt(target) {
  const el = target.closest('.tab');
  return el ? Number(el.dataset.index) : -1;
}

function onClick(event) {
  if (event.target.closest('#new-tab')) return handlers.onNew();
  const index = tabIndexAt(event.target);
  if (index < 0) return;
  if (event.target.closest('.tab-close')) handlers.onClose(index);
  else handlers.onSelect(index);
}

function onAuxClick(event) {
  const index = tabIndexAt(event.target);
  if (event.button !== 1 || index < 0) return;
  event.preventDefault();
  handlers.onClose(index);
}

/** Hovering an inactive tab for a moment while dragging switches to it. */
function onDragHover(event) {
  const index = tabIndexAt(event.target);
  if (!isDragging() || index < 0 || index === state.activeIndex) return cancelHover();
  if (hover.index === index) return;
  cancelHover();
  hover.index = index;
  hover.timer = setTimeout(() => {
    hover.index = -1;
    handlers.onSelect(index);
  }, HOVER_SWITCH_MS);
}

function cancelHover() {
  clearTimeout(hover.timer);
  hover.index = -1;
}

function resolveDrop(event) {
  const index = tabIndexAt(event.target);
  if (index < 0) return null;
  return { target: event.target.closest('.tab'), dest: state.tabs[index].path };
}
