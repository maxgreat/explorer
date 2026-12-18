// Harness runtime — injected at document start, before mock-tauri.js and the app's modules.
// - forwards uncaught errors, unhandled rejections, CSP violations and console output to the
//   native harness (window.webkit.messageHandlers.harness);
// - clears localStorage so every page load (= every scenario) starts from default settings;
// - exposes window.__harness: the scenario registry plus polling, assertion and DOM-event helpers.
(() => {
  'use strict';

  const handler = window.webkit?.messageHandlers?.harness;

  /** Sends a message to the native harness; resolves with its reply (snapshot path, …). */
  const post = (message) => Promise.resolve(handler ? handler.postMessage(message) : null);

  // ------------------------------------------------------------------ formatting

  function show(value) {
    if (value instanceof Error) return value.message;
    if (value instanceof Set) value = [...value];
    if (value === undefined) return 'undefined';
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  }

  const errorText = (err) => (err instanceof Error ? err.message : `non-Error thrown: ${show(err)}`);

  const consoleText = (arg) =>
    arg instanceof Error ? `${arg.message}\n${arg.stack ?? ''}` : typeof arg === 'string' ? arg : show(arg);

  function describeEl(el) {
    if (!el || !el.tagName) return String(el);
    const id = el.id ? `#${el.id}` : '';
    const classes = el.classList.length ? `.${[...el.classList].join('.')}` : '';
    const path = el.dataset?.path ? `[data-path="${el.dataset.path}"]` : '';
    return `${el.tagName.toLowerCase()}${id}${classes}${path}`;
  }

  // ------------------------------------------------------------------ error + console capture

  window.addEventListener(
    'error',
    (event) => {
      if (event.target && event.target !== window) {
        const el = event.target;
        post({ type: 'jserror', message: `failed to load ${describeEl(el)} ${el.src || el.href || ''}` });
        return;
      }
      const where = event.filename ? ` (${event.filename}:${event.lineno}:${event.colno})` : '';
      const stack = event.error?.stack ? `\n${event.error.stack}` : '';
      post({ type: 'jserror', message: `${event.message}${where}${stack}` });
    },
    true,
  );

  window.addEventListener('unhandledrejection', (event) => {
    post({ type: 'jserror', message: `unhandled promise rejection: ${consoleText(event.reason)}` });
  });

  document.addEventListener('securitypolicyviolation', (event) => {
    const where = event.sourceFile ? ` at ${event.sourceFile}:${event.lineNumber}` : '';
    post({ type: 'jserror', message: `CSP violation: ${event.violatedDirective} blocked ${event.blockedURI || 'inline code'}${where}` });
  });

  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      post({ type: 'console', level, text: args.map(consoleText).join(' ') });
      original(...args);
    };
  }

  try {
    // A scenario may keep localStorage for the NEXT page load by setting "__keep" (restore tests).
    if (localStorage.getItem('__keep') === '1') localStorage.removeItem('__keep');
    else localStorage.clear();
  } catch (err) {
    post({ type: 'jserror', message: `localStorage.clear failed: ${errorText(err)}` });
  }

  // ------------------------------------------------------------------ waiting + assertions

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));

  /**
   * Polls `predicate` until it returns a truthy value (which is returned).
   * Throws "timed out … waiting for <what>" with the last predicate error and `state()` output.
   */
  async function waitFor(predicate, what, { timeout = 5000, interval = 20, state } = {}) {
    const deadline = performance.now() + timeout;
    for (;;) {
      let lastError = null;
      try {
        const value = predicate();
        if (value) return value;
      } catch (err) {
        lastError = err;
      }
      if (performance.now() >= deadline) {
        const details = [];
        if (lastError) details.push(`last error: ${errorText(lastError)}`);
        if (state) {
          try {
            details.push(`state: ${state()}`);
          } catch (err) {
            details.push(`state unavailable: ${errorText(err)}`);
          }
        }
        throw new Error(`timed out after ${timeout} ms waiting for ${what}${details.length ? ` (${details.join('; ')})` : ''}`);
      }
      await sleep(interval);
    }
  }

  function assert(condition, message) {
    if (!condition) throw new Error(message);
  }

  function assertEqual(actual, expected, what) {
    const a = show(actual);
    const e = show(expected);
    if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
  }

  // ------------------------------------------------------------------ DOM events

  const modifierInit = ({ meta = false, shift = false, alt = false, ctrl = false } = {}) => ({
    metaKey: meta,
    shiftKey: shift,
    altKey: alt,
    ctrlKey: ctrl,
  });

  function pointOf(el) {
    const r = el.getBoundingClientRect();
    return { clientX: r.left + Math.min(12, r.width / 2), clientY: r.top + r.height / 2 };
  }

  function dispatchMouse(el, type, init) {
    const event = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      ...pointOf(el),
      ...init,
    });
    el.dispatchEvent(event);
    return event;
  }

  /** Emulates the browser's mousedown default action: focus the clicked focusable, else blur. */
  function focusLikeBrowser(el) {
    const focusable = el.closest('[tabindex], input, textarea, select, [contenteditable="true"]');
    if (focusable) focusable.focus({ preventScroll: true });
    else if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
  }

  /** Element that receives mouseup/click if the pressed element was re-rendered meanwhile. */
  function stillUnderPointer(el, point) {
    return el.isConnected ? el : document.elementFromPoint(point.clientX, point.clientY) ?? document.body;
  }

  function press(el, button, mods, detail) {
    const point = pointOf(el);
    const base = { ...modifierInit(mods), button, detail };
    const down = dispatchMouse(el, 'mousedown', { ...base, buttons: button === 1 ? 4 : 1 });
    if (!down.defaultPrevented && button === 0) focusLikeBrowser(el);
    const target = stillUnderPointer(el, point);
    dispatchMouse(target, 'mouseup', { ...base, buttons: 0 });
    return target;
  }

  /** Left click with optional modifiers ({meta, shift, alt, ctrl}). */
  function click(el, mods) {
    assert(el, 'click(): element is missing');
    const target = press(el, 0, mods, 1);
    return dispatchMouse(target, 'click', { ...modifierInit(mods), button: 0, detail: 1 });
  }

  /** Double click: two clicks (detail 1 and 2) followed by dblclick, as a browser does. */
  function dblclick(el, mods) {
    assert(el, 'dblclick(): element is missing');
    click(el, mods);
    const target = press(el, 0, mods, 2);
    dispatchMouse(target, 'click', { ...modifierInit(mods), button: 0, detail: 2 });
    return dispatchMouse(target, 'dblclick', { ...modifierInit(mods), button: 0, detail: 2 });
  }

  /** Middle click: mousedown/mouseup/auxclick with button 1. */
  function middleClick(el) {
    assert(el, 'middleClick(): element is missing');
    const target = press(el, 1, {}, 1);
    return dispatchMouse(target, 'auxclick', { button: 1, detail: 1 });
  }

  const KEY_CODES = {
    '.': 'Period', ',': 'Comma', '[': 'BracketLeft', ']': 'BracketRight', '/': 'Slash', ' ': 'Space',
  };

  function codeFor(key) {
    if (/^[a-z]$/i.test(key)) return `Key${key.toUpperCase()}`;
    if (/^[0-9]$/.test(key)) return `Digit${key}`;
    return KEY_CODES[key] ?? key; // ArrowUp, Enter, Escape, Backspace, Tab, Home, End, F5, …
  }

  /**
   * Dispatches keydown (+ keyup) on `target` (default: the focused element).
   * Returns the keydown event so callers can check `defaultPrevented`.
   */
  function key(name, { target, code, ...mods } = {}) {
    const el = target ?? document.activeElement ?? document.body;
    const init = { key: name, code: code ?? codeFor(name), bubbles: true, cancelable: true, composed: true, ...modifierInit(mods) };
    const down = new KeyboardEvent('keydown', init);
    el.dispatchEvent(down);
    el.dispatchEvent(new KeyboardEvent('keyup', init));
    return down;
  }

  /** Replaces an input's value as if typed (focus + value + InputEvent). */
  function typeText(input, text) {
    assert(input, 'typeText(): input is missing');
    input.focus();
    input.value = text;
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  }

  function dragEvent(type, el, dataTransfer) {
    const event = new DragEvent(type, { bubbles: true, cancelable: true, composed: true, view: window, ...pointOf(el), dataTransfer });
    el.dispatchEvent(event);
    return event;
  }

  /**
   * HTML5 drag and drop from `source` onto `target` with a real DataTransfer.
   * Like a browser, the drop only happens if the target cancels dragover.
   */
  function drag(source, target) {
    assert(source && target, 'drag(): source or target is missing');
    const dataTransfer = new DataTransfer();
    dataTransfer.effectAllowed = 'move';
    const start = dragEvent('dragstart', source, dataTransfer);
    assert(!start.defaultPrevented, `dragstart on ${describeEl(source)} was cancelled by the app`);
    dragEvent('dragenter', target, dataTransfer);
    const over = dragEvent('dragover', target, dataTransfer);
    if (!over.defaultPrevented) {
      dragEvent('dragleave', target, dataTransfer);
      dragEvent('dragend', source, dataTransfer);
      throw new Error(`${describeEl(target)} did not accept the drop (dragover was not cancelled)`);
    }
    dragEvent('drop', target, dataTransfer);
    dragEvent('dragend', source, dataTransfer);
    return dataTransfer;
  }

  /** Asks the native harness for a PNG of the web view; resolves with the written path. */
  async function snapshot(name) {
    await nextFrame();
    await nextFrame();
    return post({ type: 'snapshot', name });
  }

  const log = (...args) => post({ type: 'log', text: args.map(consoleText).join(' ') });

  // ------------------------------------------------------------------ scenario registry

  const scenarios = [];

  /** Registers a scenario: an async function that throws to fail. */
  function scenario(name, fn) {
    assert(!scenarios.some((s) => s.name === name), `duplicate scenario name "${name}"`);
    scenarios.push({ name, fn });
  }

  function matching(only) {
    const needle = (only ?? '').toLowerCase();
    return scenarios.map((s) => s.name).filter((name) => name.toLowerCase().includes(needle));
  }

  async function runScenario(name) {
    const entry = scenarios.find((s) => s.name === name);
    if (!entry) return post({ type: 'result', name, ok: false, message: `unknown scenario "${name}"` });
    try {
      await entry.fn();
      return post({ type: 'result', name, ok: true, message: '' });
    } catch (err) {
      return post({ type: 'result', name, ok: false, message: errorText(err) });
    }
  }

  /** Entry point called by the native harness: {list: true, only} or {run: name}. */
  async function start(plan) {
    try {
      if (plan.list) await post({ type: 'list', names: matching(plan.only) });
      else await runScenario(plan.run);
    } catch (err) {
      await post({ type: 'jserror', message: `harness runtime: ${errorText(err)}` });
    } finally {
      post({ type: 'done' });
    }
  }

  window.__harness = Object.freeze({
    scenario,
    start,
    // waiting + assertions
    sleep,
    nextFrame,
    waitFor,
    assert,
    assertEqual,
    show,
    describeEl,
    // DOM events
    click,
    dblclick,
    middleClick,
    key,
    typeText,
    drag,
    // output
    snapshot,
    log,
  });
})();
