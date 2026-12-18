# Headless UI harness

Runs the real frontend (`ui/`) in a real WebKit `WKWebView` (the engine Tauri uses on macOS)
against a mock backend, so the UI can be tested and screenshotted without the Tauri app and
without screen-recording permission. Nothing appears on screen: the window lives off-screen and
the app never activates.

```sh
tests/ui-harness/run.sh                  # all scenarios, light then dark
tests/ui-harness/run.sh --only search    # scenarios whose name contains "search"
```

`run.sh` compiles `harness.swift` with `swiftc` into `.build/` (only when the source changed),
serves `ui/` with the CSP from `src-tauri/tauri.conf.json`, and writes snapshots to
`.build/out-light/` and `.build/out-dark/`. It exits non-zero if anything failed.

## Files

| File | Role |
|------|------|
| `harness.swift` | AppKit program: off-screen 1200×760 `WKWebView`, serves `ui/` at `tauri://localhost/`, injects the two scripts below at document start, runs each scenario in a fresh page load, writes PNG snapshots. |
| `runtime.js` | Forwards JS errors, unhandled rejections, CSP violations and console output to the harness; clears `localStorage`; scenario registry and helpers (`waitFor`, `click`, `dblclick`, `middleClick`, `key`, `typeText`, `drag`, `snapshot`). |
| `mock-tauri.js` | `window.__TAURI__.core = { invoke, Channel }` over an in-memory filesystem rooted at `/Users/test`, implementing every command of the spec. `window.__mock` exposes calls, filesystem helpers (`addFile`, `remove`, `list`, …), `configure` (latency, search batching, late-event simulation) and `reset`. |
| `scenarios.js` | The UI scenarios. They use only the DOM hooks listed in SPEC.md plus dispatched DOM events. |

## Harness CLI

```
harness <ui_dir> <out_dir> [--appearance dark|light] [--only <substring>]
        [--scenarios <file>] [--csp <policy>] [--timeout <seconds>]
```

Exit codes: `0` every scenario passed and no error was reported, `1` failures (assertions, uncaught
JS errors, 404s, CSP violations, contract violations), `2` global timeout (default 120 s),
`64` bad usage. A single scenario is abandoned after 30 s.

`--scenarios` swaps in another scenario file (e.g. to self-test the harness on a throwaway page).

## Contract checks

The mock rejects any `invoke()` whose argument keys are not exactly the spec's camelCase keys
(or whose values have the wrong type), and reports it to the harness as a failure. Backend
errors reject with plain strings, as Tauri does.

## Notes

- Each scenario gets a fresh page: fresh mock filesystem, empty `localStorage`.
- The window is never key (the app stays in the background), so `document.hasFocus()` is false and
  snapshots show the unfocused selection colour.
- The binary finds `runtime.js` and `mock-tauri.js` through the source path recorded at compile
  time; after moving the repository, delete `.build/`.
