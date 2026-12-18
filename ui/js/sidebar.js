// Sidebar: standard places and mounted volumes. Places are navigation and drop targets.

import { dropZone } from './filelist.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  home: '#i-home',
  desktop: '#i-desktop',
  documents: '#i-documents',
  downloads: '#i-downloads',
  volume: '#i-volume',
};

let sidebar;
let handlers;
let activePath = null;

/**
 * Binds the sidebar.
 * @param {{
 *   onNavigate: (path: string) => void,
 *   onOpenInNewTab: (path: string) => void,
 *   onMove: (paths: string[], destDir: string) => void,
 * }} callbacks
 */
export function initSidebar(callbacks) {
  handlers = callbacks;
  sidebar = document.getElementById('sidebar');
  sidebar.addEventListener('click', (event) => {
    const place = event.target.closest('.place');
    if (place) handlers.onNavigate(place.dataset.path);
  });
  sidebar.addEventListener('auxclick', (event) => {
    const place = event.target.closest('.place');
    if (event.button !== 1 || !place) return;
    event.preventDefault();
    handlers.onOpenInNewTab(place.dataset.path);
  });
  dropZone(sidebar, resolveDrop, (paths, dest) => handlers.onMove(paths, dest));
}

/**
 * Renders the places, then the volumes under a "Devices" heading.
 * @param {{name: string, path: string, kind: string}[]} places
 */
export function renderPlaces(places) {
  const standard = places.filter((place) => place.kind !== 'volume');
  const volumes = places.filter((place) => place.kind === 'volume');
  sidebar.replaceChildren(...section('Places', standard), ...section('Devices', volumes));
  markActivePlace(activePath);
}

/**
 * Highlights the place whose path is `path` (kept across re-renders).
 * @param {string|null} path
 */
export function markActivePlace(path) {
  activePath = path;
  for (const place of sidebar.querySelectorAll('.place')) {
    place.classList.toggle('active', place.dataset.path === path);
  }
}

function section(title, places) {
  if (!places.length) return [];
  const heading = document.createElement('div');
  heading.className = 'sidebar-heading';
  heading.textContent = title;
  return [heading, ...places.map(placeElement)];
}

function placeElement(place) {
  const el = document.createElement('div');
  el.className = 'place';
  el.dataset.path = place.path;
  el.title = place.path;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'icon stroke');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', ICONS[place.kind] || ICONS.volume);
  svg.append(use);
  const name = document.createElement('span');
  name.className = 'place-name';
  name.textContent = place.name;
  el.append(svg, name);
  return el;
}

function resolveDrop(event) {
  const place = event.target.closest('.place');
  return place ? { target: place, dest: place.dataset.path } : null;
}
