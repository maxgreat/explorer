// Unit tests for ui/js/format.js. Run with tests/js/run.sh (JavaScriptCore `jsc -m`, no DOM, no Node).

import {
  formatSize, formatDate, formatCount, compareEntries, isFolder,
  parentOf, baseName, joinPath, relativeParent, isSameOrInside,
} from '../../ui/js/format.js';

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (err) {
    failures.push(`${name}: ${err.message}`);
  }
}

function eq(actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`expected ${e}, got ${a}`);
}

function ok(condition, message) {
  if (!condition) throw new Error(message);
}

// ---- formatSize -----------------------------------------------------------------------------

test('formatSize: unknown sizes show a dash', () => {
  eq(formatSize(null), '—');
  eq(formatSize(undefined), '—');
});

test('formatSize: bytes below 1000', () => {
  eq(formatSize(0), '0 bytes');
  eq(formatSize(1), '1 byte');
  eq(formatSize(980), '980 bytes');
  eq(formatSize(999), '999 bytes');
});

test('formatSize: decimal units like Finder', () => {
  eq(formatSize(1000), '1 KB');
  eq(formatSize(1500), '1.5 KB');
  eq(formatSize(123456), '123 KB');
  eq(formatSize(2000000), '2 MB');
  eq(formatSize(12400000), '12.4 MB');
  eq(formatSize(5e9), '5 GB');
  eq(formatSize(7.25e12), '7.3 TB');
  eq(formatSize(1.5e15), '1.5 PB');
});

test('formatSize: rounding never shows 1000 of a unit', () => {
  eq(formatSize(999999), '1 MB');
  eq(formatSize(999500), '1 MB');
  eq(formatSize(99960), '100 KB');
});

// ---- formatDate -----------------------------------------------------------------------------

const NOW = new Date(2026, 11, 16, 15, 0).getTime();  // 16 Dec 2026 15:00 local time
const LOCALE_DATE = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

test('formatDate: unknown dates show a dash', () => {
  eq(formatDate(null, NOW), '—');
  eq(formatDate(undefined, NOW), '—');
});

test('formatDate: today', () => {
  eq(formatDate(new Date(2026, 11, 16, 14, 32).getTime(), NOW), 'Today 14:32');
  eq(formatDate(new Date(2026, 11, 16, 0, 0).getTime(), NOW), 'Today 00:00');
  eq(formatDate(new Date(2026, 11, 16, 23, 59).getTime(), NOW), 'Today 23:59');
});

test('formatDate: yesterday', () => {
  eq(formatDate(new Date(2026, 11, 15, 9, 10).getTime(), NOW), 'Yesterday 09:10');
  eq(formatDate(new Date(2026, 11, 15, 23, 59).getTime(), NOW), 'Yesterday 23:59');
});

test('formatDate: yesterday across a month and year boundary', () => {
  const newYear = new Date(2027, 0, 1, 10, 0).getTime();
  eq(formatDate(new Date(2026, 11, 31, 23, 0).getTime(), newYear), 'Yesterday 23:00');
});

test('formatDate: older and future dates use the locale date plus time', () => {
  const older = new Date(2026, 11, 12, 14, 32);
  eq(formatDate(older.getTime(), NOW), `${LOCALE_DATE.format(older)} 14:32`);
  const tomorrow = new Date(2026, 11, 17, 8, 5);
  eq(formatDate(tomorrow.getTime(), NOW), `${LOCALE_DATE.format(tomorrow)} 08:05`);
  ok(formatDate(older.getTime(), NOW).includes('2026'), 'includes the year');
});

test('formatDate: epoch 0 is a real date, now defaults to Date.now()', () => {
  ok(formatDate(0, NOW) !== '—', 'epoch formats');
  ok(formatDate(Date.now()).startsWith('Today '), 'default now');
});

// ---- formatCount ----------------------------------------------------------------------------

test('formatCount: pluralizes and groups thousands', () => {
  eq(formatCount(0, 'item'), '0 items');
  eq(formatCount(1, 'item'), '1 item');
  eq(formatCount(2, 'result'), '2 results');
  eq(formatCount(1234, 'result'), `${(1234).toLocaleString()} results`);
});

// ---- compareEntries -------------------------------------------------------------------------

function file(name, fields = {}) {
  return { name, path: `/d/${name}`, isDir: false, isPackage: false, size: 0, modified: 0, lastOpened: null, ...fields };
}

function folder(name, fields = {}) {
  return file(name, { isDir: true, size: null, ...fields });
}

function sortedNames(entries, key, dir) {
  return entries.slice().sort(compareEntries(key, dir)).map((entry) => entry.name);
}

test('isFolder: directories but not packages', () => {
  eq(isFolder(folder('a')), true);
  eq(isFolder(file('a')), false);
  eq(isFolder(folder('X.app', { isPackage: true })), false);
});

test('compareEntries: folders first in both directions', () => {
  const entries = [file('a'), folder('z'), file('b'), folder('m')];
  eq(sortedNames(entries, 'name', 'asc'), ['m', 'z', 'a', 'b']);
  eq(sortedNames(entries, 'name', 'desc'), ['z', 'm', 'b', 'a']);
  eq(sortedNames(entries, 'size', 'desc')[0], 'm');
});

test('compareEntries: packages sort with files', () => {
  const entries = [file('b.txt'), folder('A.app', { isPackage: true }), folder('c')];
  eq(sortedNames(entries, 'name', 'asc'), ['c', 'A.app', 'b.txt']);
});

test('compareEntries: natural, case-insensitive name order', () => {
  const entries = [file('file10'), file('file2'), file('File1'), file('éclair'), file('Eagle')];
  eq(sortedNames(entries, 'name', 'asc'), ['Eagle', 'éclair', 'File1', 'file2', 'file10']);
  eq(sortedNames(entries, 'name', 'desc'), ['file10', 'file2', 'File1', 'éclair', 'Eagle']);
});

test('compareEntries: size ascending and descending', () => {
  const entries = [file('m', { size: 500 }), file('s', { size: 5 }), file('l', { size: 5000 })];
  eq(sortedNames(entries, 'size', 'asc'), ['s', 'm', 'l']);
  eq(sortedNames(entries, 'size', 'desc'), ['l', 'm', 's']);
});

test('compareEntries: modified ascending and descending', () => {
  const entries = [file('old', { modified: 1 }), file('new', { modified: 3 }), file('mid', { modified: 2 })];
  eq(sortedNames(entries, 'modified', 'asc'), ['old', 'mid', 'new']);
  eq(sortedNames(entries, 'modified', 'desc'), ['new', 'mid', 'old']);
});

test('compareEntries: nulls last regardless of direction', () => {
  const entries = [
    file('never', { lastOpened: null }),
    file('recent', { lastOpened: 300 }),
    file('long-ago', { lastOpened: 100 }),
    file('also-never', { lastOpened: null }),
  ];
  eq(sortedNames(entries, 'lastOpened', 'desc'), ['recent', 'long-ago', 'also-never', 'never']);
  eq(sortedNames(entries, 'lastOpened', 'asc'), ['long-ago', 'recent', 'also-never', 'never']);
  const sizes = [file('pkg', { size: null }), file('one', { size: 1 })];
  eq(sortedNames(sizes, 'size', 'asc'), ['one', 'pkg']);
  eq(sortedNames(sizes, 'size', 'desc'), ['one', 'pkg']);
});

test('compareEntries: equal values break ties by ascending name', () => {
  const entries = [file('b', { size: 10 }), file('c', { size: 10 }), file('a', { size: 10 })];
  eq(sortedNames(entries, 'size', 'desc'), ['a', 'b', 'c']);
  eq(sortedNames(entries, 'size', 'asc'), ['a', 'b', 'c']);
  const folders = [folder('beta'), folder('alpha')];
  eq(sortedNames(folders, 'modified', 'desc'), ['alpha', 'beta']);
});

test('compareEntries: same names break ties by path', () => {
  const x = file('report.pdf', { path: '/r/b/report.pdf' });
  const y = file('report.pdf', { path: '/r/a/report.pdf' });
  const sorted = [x, y].sort(compareEntries('name', 'asc')).map((entry) => entry.path);
  eq(sorted, ['/r/a/report.pdf', '/r/b/report.pdf']);
  eq(compareEntries('name', 'asc')(x, x), 0);
  const upper = file('README', { path: '/r/README' });
  const lower = file('readme', { path: '/r/readme' });
  eq([lower, upper].sort(compareEntries('name', 'desc')).map((entry) => entry.path), ['/r/README', '/r/readme']);
});

// ---- paths ----------------------------------------------------------------------------------

test('parentOf', () => {
  eq(parentOf('/Users/me/Documents'), '/Users/me');
  eq(parentOf('/Users'), '/');
  eq(parentOf('/'), '/');
  eq(parentOf('/Users/me/'), '/Users');
});

test('baseName', () => {
  eq(baseName('/Users/me/Documents'), 'Documents');
  eq(baseName('/Volumes/USB Key'), 'USB Key');
  eq(baseName('/Users/me/'), 'me');
  eq(baseName('/'), '/');
});

test('joinPath', () => {
  eq(joinPath('/', 'Users'), '/Users');
  eq(joinPath('/Users', 'me'), '/Users/me');
  eq(joinPath('/Users/', 'me'), '/Users/me');
});

test('relativeParent: folder column of search results', () => {
  eq(relativeParent('/r', '/r/file.txt'), '.');
  eq(relativeParent('/r', '/r/a/b/file.txt'), 'a/b');
  eq(relativeParent('/r/', '/r/a/file.txt'), 'a');
  eq(relativeParent('/', '/file.txt'), '.');
  eq(relativeParent('/', '/a/file.txt'), 'a');
});

test('isSameOrInside', () => {
  eq(isSameOrInside('/a/b', '/a'), true);
  eq(isSameOrInside('/a', '/a'), true);
  eq(isSameOrInside('/ab', '/a'), false);
  eq(isSameOrInside('/a', '/a/b'), false);
  eq(isSameOrInside('/x', '/'), true);
});

// ---- summary --------------------------------------------------------------------------------

for (const failure of failures) print(`FAIL ${failure}`);
print(`format.test: ${passed} passed, ${failures.length} failed`);
if (failures.length) throw new Error(`${failures.length} test(s) failed`);
