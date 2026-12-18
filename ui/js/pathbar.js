// Path bar: clickable breadcrumbs that turn into an editable path field (click empty area or ⌘L).

import { baseName, parentOf } from './format.js';
import { dropZone, focusList } from './filelist.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

let bar;
let crumbsEl;
let input;
let handlers;
let currentPath = '/';
let editing = false;

/**
 * Binds the path bar.
 * @param {{
 *   onNavigate: (path: string) => void,
 *   onSubmit: (text: string) => void,
 *   onMove: (paths: string[], destDir: string) => void,
 * }} callbacks `onSubmit` navigates to the typed path; a successful navigation calls renderPathbar
 */
export function initPathbar(callbacks) {
  handlers = callbacks;
  bar = document.getElementById('pathbar');
  crumbsEl = document.getElementById('crumbs');
  input = document.getElementById('path-input');
  bar.addEventListener('click', onBarClick);
  input.addEventListener('keydown', onInputKey);
  input.addEventListener('blur', stopEditing);
  dropZone(crumbsEl, resolveDrop, (paths, dest) => handlers.onMove(paths, dest));
}

/**
 * Shows the breadcrumbs for `path` (ends any editing).
 * @param {string} path
 */
export function renderPathbar(path) {
  currentPath = path;
  stopEditing();
  crumbsEl.replaceChildren(...crumbElements(path));
}

/** Switches to the editable field with the full path selected (⌘L). */
export function editPath() {
  editing = true;
  input.value = currentPath;
  crumbsEl.hidden = true;
  input.hidden = false;
  input.focus();
  input.select();
}

function stopEditing() {
  if (!editing) return;
  editing = false;
  const hadFocus = document.activeElement === input;
  input.hidden = true;
  crumbsEl.hidden = false;
  if (hadFocus) focusList();
}

/** Ancestors of `path` from the root down, e.g. "/", "/Users", "/Users/me". */
function ancestors(path) {
  const chain = [];
  for (let p = path; ; p = parentOf(p)) {
    chain.unshift(p);
    if (p === '/') return chain;
  }
}

function crumbElements(path) {
  const elements = [];
  for (const crumbPath of ancestors(path)) {
    if (elements.length) elements.push(separator());
    elements.push(crumb(crumbPath));
  }
  return elements;
}

function crumb(path) {
  const el = document.createElement('span');
  el.className = 'crumb';
  el.dataset.path = path;
  el.title = path;
  if (path === '/') el.append(rootIcon());
  else el.textContent = baseName(path);
  return el;
}

function rootIcon() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'icon stroke');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', '#i-volume');
  svg.append(use);
  return svg;
}

function separator() {
  const el = document.createElement('span');
  el.className = 'crumb-sep';
  el.textContent = '›';
  return el;
}

function onBarClick(event) {
  if (editing) return;
  const target = event.target.closest('.crumb');
  if (target) handlers.onNavigate(target.dataset.path);
  else editPath();
}

function onInputKey(event) {
  if (event.key === 'Escape') {
    event.preventDefault();
    stopEditing();
  } else if (event.key === 'Enter') {
    event.preventDefault();
    // Success re-renders the bar (ending the edit); on failure the field stays open.
    handlers.onSubmit(input.value.trim());
  }
}

function resolveDrop(event) {
  const target = event.target.closest('.crumb');
  return target ? { target, dest: target.dataset.path } : null;
}
