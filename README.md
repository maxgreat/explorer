# Explorer

A small, fast file explorer for macOS (Apple Silicon, macOS 11+), closer to KDE Dolphin than
to Finder. Rust backend (Tauri v2) for all file system work, plain HTML/CSS/JS frontend with no
build step and no Node.

## Features

- **Sidebar**: Home, Desktop, Documents, Downloads (when they exist), then the mounted volumes
  in `/Volumes`. Hidden and `nobrowse` volumes (e.g. Recovery) and the boot volume are left out.
- **Tabs**: each tab has its own back/forward history. Open tabs, the active tab and all settings
  are restored at launch. A saved tab whose folder no longer opens falls back to Home.
- **File list**: Name, Modified, Size and Last opened columns. Click a header to sort; click it
  again to reverse. Folders always come first, empty values (e.g. never opened) always come last,
  and names sort in natural order ("report 2" before "report 10"). Symlinks are shown in italics.
  Packages (`.app`, `.rtfd`, `.xcodeproj`, …) behave like files. The list is virtualized, so
  folders with 100k items stay smooth.
- **Open** files and packages with their default app. Double-click or Enter on a folder
  navigates into it.
- **Move** items between folders and tabs:
  - drag rows onto a folder row, a tab header, a sidebar place, a breadcrumb or the list
    background. Hovering a tab for 0.6 s while dragging switches to it.
  - or ⌘X, then ⌘V in any tab.
  - A move never overwrites. Clashes are reported in the status bar.
- **Search** in the current folder, by name:
  - accent- and case-insensitive ("ete" finds "Été"); every word must match.
  - **Subfolders** also searches the whole subtree.
  - **Folders** also matches folder names (off = files only).
  - Results stream in, with a Folder column; click it to reveal the item. Capped at 50,000
    results.
- **Hidden files** toggle: dot files and items with the `hidden` flag (e.g. `~/Library`).
- **Path bar**: breadcrumbs. Click the empty area (or press ⌘L) to type a path; `~` is allowed.
- **Auto refresh**: the visible folder reloads when it changes on disk, and again when the
  window gets focus.
- **Status bar**: item count (and how many are hidden), selection count and size, search
  progress and summary, and move results and errors.
- Follows the system light/dark appearance.

Not included, on purpose: rename, delete, copy, new folder, previews, tags, other view modes,
context menus, drag and drop to or from other apps, undo.

## Keyboard and mouse

Shortcuts are ignored while typing in a text field (except Enter and Esc for that field).

| Action | Keys |
|---|---|
| New tab (current folder) / close tab | ⌘T / ⌘W (the last tab stays) |
| Go to tab 1…9 / next / previous tab | ⌘1…⌘9 / ⌃Tab / ⌃⇧Tab |
| Back / forward | ⌘[ / ⌘] , ⌥← / ⌥→ , Backspace (back) |
| Enclosing folder (selects the folder you came from) | ⌘↑ or ⌥↑ |
| Open selected item | Enter (or double-click) |
| Move selection / extend it | ↑ ↓ Home End PageUp PageDown / with ⇧ |
| Select all | ⌘A |
| Toggle a row / select a range | ⌘-click / ⇧-click |
| Mark for moving / move here / cancel | ⌘X / ⌘V / Esc |
| Search / clear the search | ⌘F / Esc in the search box |
| Type a path | ⌘L, then Enter (Esc cancels) |
| Refresh | ⌘R or F5 |
| Show or hide hidden files | ⌘⇧. |
| Open folder or place in a background tab / close a tab | Middle-click |

## Run, build, test

Requirements: Rust 1.91+ and the Xcode command line tools (for `swiftc`, used by the UI tests).
`src-tauri/Cargo.lock` pins Tauri 2.12.7, which builds with Rust 1.91.

```sh
make run     # optimized app, production mode (cargo run --release --features tauri/custom-protocol)
make dev     # debug build
make test    # Rust unit tests + JS unit tests + headless UI scenarios (light and dark)
make lint    # clippy -D warnings + rustfmt --check
make app     # Explorer.app via tauri-cli -> src-tauri/target/release/bundle/macos/
make clean
```

- `ui/` is embedded into the binary at build time: after editing it, run `make dev` again.
  There is no hot reload.
- `src-tauri/Info.plist` is also embedded. Cargo may miss edits to it; run
  `touch src-tauri/src/main.rs` before rebuilding.
- `make app` needs tauri-cli: `cargo install tauri-cli --version "~2.12" --locked` (the 2.12 line builds with Rust 1.91; with Rust 1.92+ any 2.x works). Then drag `Explorer.app` to `/Applications`.

The three test layers:

| Layer | Command | What it covers |
|---|---|---|
| Rust | `cd src-tauri && cargo test` | entry, listing, search, ops and places, using temp folders |
| JS units | `tests/js/run.sh` | `ui/js/format.js`, run with the system JavaScriptCore (`jsc`) |
| UI | `tests/ui-harness/run.sh [--only <text>]` | The real `ui/` in an off-screen `WKWebView` against a mock backend (`mock-tauri.js`). Checks behaviour, contract, CSP and JS errors, and writes PNG snapshots to `tests/ui-harness/.build/out-{light,dark}/`. See [tests/ui-harness/README.md](tests/ui-harness/README.md). |

The mock rejects any `invoke()` whose argument keys differ from the real commands', so contract
drift between `api.js` and `commands.rs` fails the UI tests. Keep the mock's behaviour in step
with the backend when either changes.

## Project layout

```
src-tauri/src/main.rs      Builds the app: native menu, SearchRegistry state, command registration
src-tauri/src/commands.rs  Thin async #[tauri::command] wrappers; blocking work runs on spawn_blocking
src-tauri/src/entry.rs     Entry type, read_entry, hidden/package detection, last-opened xattr, ~ expansion
src-tauri/src/listing.rs   list_dir, dir_stamp (change detector), readable error messages
src-tauri/src/search.rs    Name normalization + matcher, parallel walker with cancel/batching/cap, SearchRegistry
src-tauri/src/ops.rs       move_items (never overwrites), open_path
src-tauri/src/places.rs    Sidebar places and mounted volumes
src-tauri/Info.plist       Privacy usage strings (Desktop, Documents, Downloads, removable/network volumes)
src-tauri/tauri.conf.json  Window, CSP, bundle settings
ui/index.html              Static layout and the inline SVG icon sprite
ui/style.css               All styling; light/dark via CSS variables
ui/js/api.js               The only file that talks to Tauri: one function per backend command
ui/js/state.js             App state (tabs, settings), memoized sorted/filtered views, localStorage persistence
ui/js/format.js            Pure helpers: sizes, dates, sorting comparator, path helpers (no DOM)
ui/js/filelist.js          Virtualized list: rendering, selection, keyboard navigation, drag and drop
ui/js/tabs.js              Tab bar, tab drop targets, hover-to-switch while dragging
ui/js/sidebar.js           Places list (navigation and drop targets)
ui/js/pathbar.js           Breadcrumbs and the editable path field
ui/js/search.js            Search box, toggles, debounced and streamed per-tab searches
ui/js/main.js              Wiring: navigation, moves, status bar, global shortcuts, polling, focus refresh
tests/js/                  format.js unit tests (jsc)
tests/ui-harness/          Headless WKWebView harness, mock backend, UI scenarios
```

## Design decisions

- **Tauri + plain JS**: the native WebKit view keeps the app small (no bundled browser). All file
  system work is in Rust. With no framework or build step, the UI is just files you can read and
  edit directly.
- **Polling instead of a file watcher**: every 1.5 s the UI asks for the visible folder's
  stamp (mtime + link count), a single `stat`. It skips hidden windows and search tabs and
  reloads on change. This is cheap, has no watcher limits or event storms, and only covers what
  is on screen. Window focus also triggers a reload.
- **Search semantics**:
  - The query is split on whitespace; each word and each name is folded (NFD, combining marks
    removed, lowercase), and a name matches if it contains every word.
  - Hidden items are neither matched nor descended into unless shown. Packages can match but are
    never descended into. Symlinks are not followed, and `.gitignore` files are not used.
  - The walk is parallel (`ignore` crate). A tab's new search cancels its previous one, and
    events from an old search are ignored by the UI.
- **Last opened** comes from the `com.apple.lastuseddate#PS` extended attribute (the date Finder
  and Spotlight use). Explorer updates it when it opens a file.
- **Moves never overwrite and never lose data**:
  - Same volume: an atomic `renamex_np(RENAME_EXCL)`. File systems without it (exFAT) get a
    plain rename right after checking that the name is free.
  - Across volumes: `cp -PRp` to a hidden temporary name next to the destination (deleted if the
    copy fails, e.g. disk full), then a no-replace rename into place, and only then
    `rm -Rfx` of the original (`-x`: never crosses into a volume mounted inside it).
  - "Into itself" and "already in this folder" compare real file identities (device + inode),
    so another spelling of the same place (letter case, symlink) is caught too.
  - Paths from the UI are used exactly: names may end with a space, so only typed paths are
    trimmed.
  - Each item succeeds or fails on its own.
- **macOS privacy**: the first access to Desktop, Documents, Downloads or a removable or network
  volume shows a system prompt using the strings in `Info.plist`. Folders such as `~/Library/Mail`
  need Full Disk Access (System Settings › Privacy & Security › Full Disk Access). Unreadable
  folders show the error in the list, and search counts them as "unreadable". When the app is
  started from a terminal (`make run`), macOS attributes these permissions to the terminal app;
  the bundled `Explorer.app` gets its own.
- **Native menu** is minimal on purpose. There is no Close Window or Reload item, so ⌘W and ⌘R
  reach the UI. The Edit menu is required for copy and paste in text fields.

## Adding a feature (example: a new backend command)

1. Write the core function in the module it belongs to (`listing.rs`, `ops.rs`, …). Keep it plain
   Rust with no `tauri` import, and unit-test it with `tempfile`.
2. Add a thin `async` wrapper in `commands.rs` that runs the work through `blocking(…)` and
   returns `Result<T, String>` with a human-readable error. Register it in
   `generate_handler!` in `main.rs`.
3. Add a function to `ui/js/api.js`. JS argument keys are the camelCase form of the Rust
   parameter names (`dest_dir` → `destDir`).
4. Teach `tests/ui-harness/mock-tauri.js` the command: add it to `CONTRACT` and `COMMANDS`, with
   the same behaviour and error texts as the backend. Then add a scenario to `scenarios.js`.
5. Wire it into the UI module it belongs to. Keep functions small, and leave DOM access out of
   `format.js`.
