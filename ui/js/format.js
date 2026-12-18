// Pure formatting, sorting and path helpers. No DOM, no Tauri: runs in plain JavaScriptCore.

const SIZE_UNITS = ['KB', 'MB', 'GB', 'TB', 'PB'];
const DATE_FORMAT = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/**
 * Human-readable size using decimal units like Finder (1 KB = 1000 bytes).
 * @param {number|null|undefined} bytes
 * @returns {string} e.g. "980 bytes", "12.4 MB"; "—" when unknown (folders, packages)
 */
export function formatSize(bytes) {
  if (bytes == null) return '—';
  if (bytes < 1000) return bytes === 1 ? '1 byte' : `${bytes} bytes`;
  let value = bytes / 1000;
  let unit = 0;
  // Pick the unit after rounding so 999,999 bytes reads "1 MB", not "1000 KB".
  while (roundSize(value) >= 1000 && unit < SIZE_UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${roundSize(value)} ${SIZE_UNITS[unit]}`;
}

/** One decimal below 100 ("12.4", "2"), whole numbers above ("980"). */
function roundSize(value) {
  return value < 100 ? Math.round(value * 10) / 10 : Math.round(value);
}

/**
 * Count with a pluralized noun and thousands separators, e.g. "1 item", "1,234 results".
 * @param {number} n
 * @param {string} noun singular form; the plural adds "s"
 * @returns {string}
 */
export function formatCount(n, noun) {
  return `${n.toLocaleString()} ${noun}${n === 1 ? '' : 's'}`;
}

/**
 * Date as "Today 14:32", "Yesterday 09:10" or "<locale date> 14:32" (local time).
 * @param {number|null|undefined} ms milliseconds since the Unix epoch
 * @param {number} [now] reference time in ms, injectable for tests
 * @returns {string} "—" when unknown
 */
export function formatDate(ms, now = Date.now()) {
  if (ms == null) return '—';
  const date = new Date(ms);
  const today = new Date(now);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const time = clockTime(date);
  if (sameDay(date, today)) return `Today ${time}`;
  if (sameDay(date, yesterday)) return `Yesterday ${time}`;
  return `${DATE_FORMAT.format(date)} ${time}`;
}

function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function clockTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * True for entries the user can navigate into (directories that are not packages).
 * @param {{isDir: boolean, isPackage: boolean}} entry
 */
export function isFolder(entry) {
  return entry.isDir && !entry.isPackage;
}

/**
 * Comparator for entries: folders first, then by `sortKey` in `dir` order.
 * Null values always sort last; ties break by natural name order, then by path.
 * @param {'name'|'modified'|'size'|'lastOpened'} sortKey
 * @param {'asc'|'desc'} dir
 * @returns {(a: object, b: object) => number}
 */
export function compareEntries(sortKey, dir) {
  const sign = dir === 'desc' ? -1 : 1;
  const byKey = sortKey === 'name'
    ? (a, b) => sign * compareNames(a, b)
    : (a, b) => compareNullable(a[sortKey], b[sortKey], sign) || compareNames(a, b);
  return (a, b) => compareFolderFirst(a, b) || byKey(a, b) || comparePaths(a, b);
}

function compareFolderFirst(a, b) {
  return Number(isFolder(b)) - Number(isFolder(a));
}

function compareNames(a, b) {
  return COLLATOR.compare(a.name, b.name);
}

function comparePaths(a, b) {
  if (a.path === b.path) return 0;
  return a.path < b.path ? -1 : 1;
}

function compareNullable(x, y, sign) {
  if (x == null || y == null) return Number(x == null) - Number(y == null);
  return sign * (x - y);
}

/**
 * Parent directory of an absolute path; the root is its own parent.
 * @param {string} path
 * @returns {string}
 */
export function parentOf(path) {
  const trimmed = stripTrailingSlash(path);
  const cut = trimmed.lastIndexOf('/');
  return cut <= 0 ? '/' : trimmed.slice(0, cut);
}

/**
 * Last path component; "/" for the root.
 * @param {string} path
 * @returns {string}
 */
export function baseName(path) {
  const trimmed = stripTrailingSlash(path);
  return trimmed === '/' ? '/' : trimmed.slice(trimmed.lastIndexOf('/') + 1);
}

/**
 * Joins a directory and a name with exactly one separator.
 * @param {string} dir
 * @param {string} name
 * @returns {string}
 */
export function joinPath(dir, name) {
  return dir.endsWith('/') ? dir + name : `${dir}/${name}`;
}

/**
 * Path of `path`'s parent folder relative to `root` ("." when it is `root` itself).
 * Used for the "Folder" column of search results.
 * @param {string} root
 * @param {string} path
 * @returns {string}
 */
export function relativeParent(root, path) {
  const parent = parentOf(path);
  const base = stripTrailingSlash(root);
  if (parent === base) return '.';
  const prefix = base === '/' ? '/' : `${base}/`;
  return parent.startsWith(prefix) ? parent.slice(prefix.length) : parent;
}

/**
 * True if `path` equals `ancestor` or lies anywhere below it.
 * @param {string} path
 * @param {string} ancestor
 */
export function isSameOrInside(path, ancestor) {
  if (path === ancestor) return true;
  const prefix = ancestor.endsWith('/') ? ancestor : `${ancestor}/`;
  return path.startsWith(prefix);
}

function stripTrailingSlash(path) {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}
