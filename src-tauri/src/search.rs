//! File name search: query normalization, a parallel walker with
//! cancellation and result batching, and the per-tab cancellation registry.
//! Tauri-free: results go to a plain callback.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use ignore::{DirEntry, WalkBuilder, WalkState};
use serde::Serialize;
use unicode_normalization::char::is_combining_mark;
use unicode_normalization::UnicodeNormalization;

use crate::entry::{self, Entry};

/// Results beyond this are dropped and the search reports `truncated`.
pub const MAX_RESULTS: usize = 50_000;
/// A batch is flushed when it reaches this size…
const BATCH_SIZE: usize = 500;
/// …or when it is this old, whichever comes first.
const BATCH_INTERVAL: Duration = Duration::from_millis(100);

/// What to search for and where.
#[derive(Debug, Clone)]
pub struct SearchParams {
    pub root: PathBuf,
    pub query: String,
    /// Search the whole subtree instead of direct children only.
    pub recursive: bool,
    /// Let folders match (the walk descends into folders either way).
    pub include_dirs: bool,
    /// Match and descend into hidden items.
    pub show_hidden: bool,
    /// Result cap (`MAX_RESULTS` in the app; smaller in tests).
    pub max_results: usize,
}

/// Events sent to the UI: any number of batches, then exactly one `Done`.
#[derive(Debug, Serialize)]
#[serde(
    tag = "event",
    content = "data",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SearchEvent {
    Batch {
        entries: Vec<Entry>,
    },
    Done {
        total: usize,
        truncated: bool,
        cancelled: bool,
        elapsed_ms: u64,
        unreadable: usize,
    },
}

/// Lowercase, accent-free form used on both sides of a comparison
/// ("Été" -> "ete").
pub fn normalize(text: &str) -> String {
    if text.is_ascii() {
        return text.to_ascii_lowercase(); // fast path for the common case
    }
    text.nfd()
        .filter(|c| !is_combining_mark(*c))
        .flat_map(char::to_lowercase)
        .collect()
}

/// Matches names containing every whitespace-separated query term.
#[derive(Debug)]
pub struct Matcher {
    terms: Vec<String>,
}

impl Matcher {
    /// `None` for a blank query.
    pub fn new(query: &str) -> Option<Self> {
        let terms: Vec<String> = query
            .split_whitespace()
            .map(normalize)
            .filter(|term| !term.is_empty())
            .collect();
        (!terms.is_empty()).then_some(Self { terms })
    }

    pub fn matches(&self, name: &str) -> bool {
        let name = normalize(name);
        self.terms.iter().all(|term| name.contains(term.as_str()))
    }
}

/// Runs a search to completion (or cancellation), streaming batches to
/// `sink` and finishing with exactly one `Done` event.
pub fn run_search(params: SearchParams, cancel: &AtomicBool, mut sink: impl FnMut(SearchEvent)) {
    let started = Instant::now();
    let Some(matcher) = Matcher::new(&params.query) else {
        sink(done_event(0, false, cancel, started, 0));
        return;
    };
    let walker = Walker {
        params: &params,
        matcher,
        cancel,
        found: AtomicUsize::new(0),
        truncated: AtomicBool::new(false),
        unreadable: AtomicUsize::new(0),
    };
    let (tx, rx) = mpsc::channel();
    let total = thread::scope(|scope| {
        let walker = &walker;
        scope.spawn(move || walker.walk(tx));
        collect(&rx, cancel, &mut sink)
    });
    sink(done_event(
        total,
        walker.truncated.load(Relaxed),
        cancel,
        started,
        walker.unreadable.load(Relaxed),
    ));
}

fn done_event(
    total: usize,
    truncated: bool,
    cancel: &AtomicBool,
    started: Instant,
    unreadable: usize,
) -> SearchEvent {
    SearchEvent::Done {
        total,
        truncated,
        cancelled: cancel.load(Relaxed),
        elapsed_ms: started.elapsed().as_millis() as u64,
        unreadable,
    }
}

/// Receives matches until every walker thread is done and forwards them in
/// batches. Returns how many entries were delivered.
fn collect(rx: &Receiver<Entry>, cancel: &AtomicBool, sink: &mut impl FnMut(SearchEvent)) -> usize {
    let mut batch = Vec::new();
    let mut delivered = 0;
    let mut deadline = Instant::now() + BATCH_INTERVAL;
    loop {
        match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(entry) => {
                batch.push(entry);
                if batch.len() < BATCH_SIZE {
                    continue;
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
        delivered += flush(&mut batch, cancel, sink);
        deadline = Instant::now() + BATCH_INTERVAL;
    }
    delivered + flush(&mut batch, cancel, sink)
}

/// Sends the pending batch (dropped if cancelled). Returns its size.
fn flush(batch: &mut Vec<Entry>, cancel: &AtomicBool, sink: &mut impl FnMut(SearchEvent)) -> usize {
    let entries = std::mem::take(batch);
    if entries.is_empty() || cancel.load(Relaxed) {
        return 0;
    }
    let count = entries.len();
    sink(SearchEvent::Batch { entries });
    count
}

/// Shared state of one walk; borrowed by every walker thread.
struct Walker<'a> {
    params: &'a SearchParams,
    matcher: Matcher,
    cancel: &'a AtomicBool,
    found: AtomicUsize,
    truncated: AtomicBool,
    unreadable: AtomicUsize,
}

impl Walker<'_> {
    /// Walks the tree in parallel, sending matches to `tx`.
    fn walk(&self, tx: Sender<Entry>) {
        // A trailing slash makes a symlinked root (e.g. /tmp) resolve to its
        // folder while result paths keep the root as the user typed it.
        let root = self.params.root.join("");
        WalkBuilder::new(root)
            .standard_filters(false)
            .follow_links(false)
            .max_depth((!self.params.recursive).then_some(1))
            .build_parallel()
            .run(|| {
                let tx = tx.clone();
                Box::new(move |result| self.visit(result, &tx))
            });
    }

    fn visit(&self, result: Result<DirEntry, ignore::Error>, tx: &Sender<Entry>) -> WalkState {
        if self.cancel.load(Relaxed) {
            return WalkState::Quit;
        }
        match result {
            // The root is never a result and is always descended into.
            Ok(dent) if dent.depth() == 0 => WalkState::Continue,
            Ok(dent) => self.visit_entry(&dent, tx),
            Err(_) => {
                self.unreadable.fetch_add(1, Relaxed);
                WalkState::Continue
            }
        }
    }

    /// Decides whether an item matches and whether to descend into it.
    fn visit_entry(&self, dent: &DirEntry, tx: &Sender<Entry>) -> WalkState {
        let name = dent.file_name().to_string_lossy();
        let show_hidden = self.params.show_hidden;
        if !show_hidden && name.starts_with('.') {
            return WalkState::Skip;
        }
        // Symlinks are not followed, so a link to a folder is not "is_dir" here.
        let is_dir = dent.file_type().is_some_and(|t| t.is_dir());
        // UF_HIDDEN costs an lstat: check it here for folders only (to prune);
        // files get it for free from `read_entry` when they match.
        if is_dir && !show_hidden && entry::has_hidden_flag(dent.path()) {
            return WalkState::Skip;
        }
        let is_package = is_dir && entry::is_package_name(&name);
        let may_match = !is_dir || is_package || self.params.include_dirs;
        if may_match && self.matcher.matches(&name) && !self.report(dent.path(), tx) {
            return WalkState::Quit;
        }
        if is_package {
            WalkState::Skip
        } else {
            WalkState::Continue
        }
    }

    /// Builds the entry for a name match and sends it if it qualifies.
    /// Returns false once the result cap is exceeded.
    fn report(&self, path: &Path, tx: &Sender<Entry>) -> bool {
        let Ok(entry) = entry::read_entry(path) else {
            return true;
        };
        if !self.accepts(&entry) {
            return true;
        }
        if self.found.fetch_add(1, Relaxed) >= self.params.max_results {
            self.truncated.store(true, Relaxed);
            return false;
        }
        // The collector only goes away after the walk ends, so this cannot fail.
        let _ = tx.send(entry);
        true
    }

    /// Final checks that need full metadata (symlink targets, UF_HIDDEN).
    fn accepts(&self, entry: &Entry) -> bool {
        let is_folder = entry.is_dir && !entry.is_package;
        (self.params.include_dirs || !is_folder) && (self.params.show_hidden || !entry.is_hidden)
    }
}

/// Per-tab cancellation flags for running searches.
#[derive(Debug, Default)]
pub struct SearchRegistry(Mutex<HashMap<u32, Arc<AtomicBool>>>);

impl SearchRegistry {
    /// Registers a new search for `tab_id`, cancelling the previous one.
    pub fn start(&self, tab_id: u32) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        if let Some(previous) = self.lock().insert(tab_id, Arc::clone(&flag)) {
            previous.store(true, Relaxed);
        }
        flag
    }

    /// Cancels the tab's running search, if any.
    pub fn cancel(&self, tab_id: u32) {
        if let Some(flag) = self.lock().remove(&tab_id) {
            flag.store(true, Relaxed);
        }
    }

    /// Forgets a finished search unless a newer one replaced it.
    pub fn finish(&self, tab_id: u32, flag: &Arc<AtomicBool>) {
        let mut map = self.lock();
        if map.get(&tab_id).is_some_and(|f| Arc::ptr_eq(f, flag)) {
            map.remove(&tab_id);
        }
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<u32, Arc<AtomicBool>>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::CString;
    use std::fs;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::symlink;

    /// Search outcome collected from the sink.
    struct Outcome {
        names: Vec<String>,
        events: Vec<SearchEvent>,
    }

    impl Outcome {
        fn done(&self) -> (usize, bool, bool, usize) {
            match self.events.last() {
                Some(SearchEvent::Done {
                    total,
                    truncated,
                    cancelled,
                    unreadable,
                    ..
                }) => (*total, *truncated, *cancelled, *unreadable),
                other => panic!("last event is not Done: {other:?}"),
            }
        }
    }

    fn params(root: &Path, query: &str) -> SearchParams {
        SearchParams {
            root: root.to_path_buf(),
            query: query.to_string(),
            recursive: true,
            include_dirs: false,
            show_hidden: false,
            max_results: MAX_RESULTS,
        }
    }

    fn run_with(params: SearchParams, cancel: &AtomicBool) -> Outcome {
        let mut events = Vec::new();
        run_search(params, cancel, |event| events.push(event));
        let mut names: Vec<String> = events
            .iter()
            .flat_map(|event| match event {
                SearchEvent::Batch { entries } => entries.iter().map(|e| e.name.clone()).collect(),
                SearchEvent::Done { .. } => Vec::new(),
            })
            .collect();
        names.sort();
        let done_count = events
            .iter()
            .filter(|e| matches!(e, SearchEvent::Done { .. }))
            .count();
        assert_eq!(done_count, 1, "exactly one Done event");
        Outcome { names, events }
    }

    fn run(params: SearchParams) -> Outcome {
        run_with(params, &AtomicBool::new(false))
    }

    fn touch(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, b"x").unwrap();
    }

    fn set_hidden_flag(path: &Path) {
        let c_path = CString::new(path.as_os_str().as_bytes()).unwrap();
        // SAFETY: `c_path` is a valid NUL-terminated string for the call.
        assert_eq!(
            unsafe { libc::chflags(c_path.as_ptr(), libc::UF_HIDDEN) },
            0
        );
    }

    /// root/
    ///   report.txt, Report-2.TXT, notes.md
    ///   reports/              (folder whose name matches "report")
    ///     report-old.txt
    ///     deep/report-deep.txt
    ///   .hidden-report.txt
    ///   .config/report-in-dot.txt
    ///   Library/report-in-flagged.txt   (Library has UF_HIDDEN)
    ///   Report.app/Contents/report-inside.txt   (package)
    fn fixture() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        touch(&root.join("report.txt"));
        touch(&root.join("Report-2.TXT"));
        touch(&root.join("notes.md"));
        touch(&root.join("reports/report-old.txt"));
        touch(&root.join("reports/deep/report-deep.txt"));
        touch(&root.join(".hidden-report.txt"));
        touch(&root.join(".config/report-in-dot.txt"));
        touch(&root.join("Library/report-in-flagged.txt"));
        set_hidden_flag(&root.join("Library"));
        touch(&root.join("Report.app/Contents/report-inside.txt"));
        dir
    }

    #[test]
    fn normalization_strips_accents_and_case() {
        assert_eq!(normalize("Été"), "ete");
        assert_eq!(normalize("CAFÉ"), "cafe");
        assert_eq!(normalize("Ångström"), "angstrom");
        assert_eq!(normalize("ReadMe.TXT"), "readme.txt");
        // Precomposed and decomposed forms normalize identically.
        assert_eq!(normalize("caf\u{e9}"), normalize("cafe\u{301}"));
    }

    #[test]
    fn matcher_requires_all_terms() {
        let matcher = Matcher::new("  ete  Rapport ").unwrap();
        assert!(matcher.matches("Rapport d'Été 2026.pdf"));
        assert!(matcher.matches("RAPPORT-ETE"));
        assert!(!matcher.matches("Rapport 2026.pdf"));
        assert!(!matcher.matches("Été.pdf"));
        assert!(Matcher::new("cafe").unwrap().matches("CAFÉ.txt"));
        assert!(Matcher::new("CAFÉ").unwrap().matches("cafe.txt"));
    }

    #[test]
    fn blank_query_has_no_matcher() {
        assert!(Matcher::new("").is_none());
        assert!(Matcher::new("  \t ").is_none());
        assert!(Matcher::new("\u{301}").is_none());
    }

    #[test]
    fn blank_query_emits_only_done() {
        let dir = fixture();
        let outcome = run(params(dir.path(), "   "));
        assert_eq!(outcome.events.len(), 1);
        assert_eq!(outcome.done(), (0, false, false, 0));
    }

    #[test]
    fn recursive_files_only() {
        let dir = fixture();
        let outcome = run(params(dir.path(), "report"));
        // Folders ("reports") don't match; hidden items and package contents
        // are excluded; the package itself matches as a file.
        assert_eq!(
            outcome.names,
            [
                "Report-2.TXT",
                "Report.app",
                "report-deep.txt",
                "report-old.txt",
                "report.txt"
            ]
        );
        assert_eq!(outcome.done(), (5, false, false, 0));
    }

    #[test]
    fn non_recursive_only_direct_children() {
        let dir = fixture();
        let mut p = params(dir.path(), "report");
        p.recursive = false;
        assert_eq!(run(p).names, ["Report-2.TXT", "Report.app", "report.txt"]);
    }

    #[test]
    fn include_dirs_lets_folders_match() {
        let dir = fixture();
        let mut p = params(dir.path(), "report");
        p.include_dirs = true;
        assert_eq!(
            run(p).names,
            [
                "Report-2.TXT",
                "Report.app",
                "report-deep.txt",
                "report-old.txt",
                "report.txt",
                "reports"
            ]
        );
    }

    #[test]
    fn show_hidden_matches_and_descends_hidden_items() {
        let dir = fixture();
        let mut p = params(dir.path(), "report");
        p.show_hidden = true;
        assert_eq!(
            run(p).names,
            [
                ".hidden-report.txt",
                "Report-2.TXT",
                "Report.app",
                "report-deep.txt",
                "report-in-dot.txt",
                "report-in-flagged.txt",
                "report-old.txt",
                "report.txt"
            ]
        );
    }

    #[test]
    fn flagged_hidden_files_are_excluded() {
        let dir = tempfile::tempdir().unwrap();
        touch(&dir.path().join("visible-x.txt"));
        touch(&dir.path().join("flagged-x.txt"));
        set_hidden_flag(&dir.path().join("flagged-x.txt"));
        assert_eq!(run(params(dir.path(), "x")).names, ["visible-x.txt"]);
    }

    #[test]
    fn packages_are_never_descended() {
        let dir = fixture();
        let mut p = params(dir.path(), "inside");
        p.show_hidden = true;
        p.include_dirs = true;
        assert!(run(p).names.is_empty());
    }

    #[test]
    fn hidden_or_package_root_is_still_searched() {
        let dir = fixture();
        let names = run(params(&dir.path().join("Report.app"), "inside")).names;
        assert_eq!(names, ["report-inside.txt"]);
        let names = run(params(&dir.path().join(".config"), "dot")).names;
        assert_eq!(names, ["report-in-dot.txt"]);
    }

    #[test]
    fn root_is_never_a_result() {
        let dir = fixture();
        let mut p = params(&dir.path().join("reports"), "report");
        p.include_dirs = true;
        assert_eq!(run(p).names, ["report-deep.txt", "report-old.txt"]);
    }

    #[test]
    fn symlinks_are_not_followed_and_link_folders_are_folders() {
        let dir = tempfile::tempdir().unwrap();
        touch(&dir.path().join("real/link-target-file.txt"));
        symlink(dir.path().join("real"), dir.path().join("link-dir")).unwrap();
        symlink(
            dir.path().join("real/link-target-file.txt"),
            dir.path().join("link-file"),
        )
        .unwrap();
        // Files only: the link to a file matches; the link to a folder does not
        // and is not followed (its content is found once, via "real").
        assert_eq!(
            run(params(dir.path(), "link")).names,
            ["link-file", "link-target-file.txt"]
        );
        let mut p = params(dir.path(), "link");
        p.include_dirs = true;
        assert_eq!(
            run(p).names,
            ["link-dir", "link-file", "link-target-file.txt"]
        );
    }

    #[test]
    fn symlinked_root_keeps_its_spelling() {
        let dir = tempfile::tempdir().unwrap();
        touch(&dir.path().join("real/found.txt"));
        let link = dir.path().join("alias");
        symlink(dir.path().join("real"), &link).unwrap();
        let mut events = Vec::new();
        run_search(params(&link, "found"), &AtomicBool::new(false), |e| {
            events.push(e)
        });
        match &events[0] {
            SearchEvent::Batch { entries } => {
                assert_eq!(entries[0].path, link.join("found.txt").to_string_lossy());
            }
            other => panic!("expected a batch, got {other:?}"),
        }
    }

    #[test]
    fn result_cap_truncates() {
        let dir = tempfile::tempdir().unwrap();
        for i in 0..20 {
            touch(&dir.path().join(format!("item-{i}.txt")));
        }
        let mut p = params(dir.path(), "item");
        p.max_results = 7;
        let outcome = run(p);
        assert_eq!(outcome.names.len(), 7);
        assert_eq!(outcome.done(), (7, true, false, 0));

        let mut p = params(dir.path(), "item");
        p.max_results = 20;
        assert_eq!(run(p).done(), (20, false, false, 0));
    }

    #[test]
    fn cancelled_search_sends_only_done() {
        let dir = fixture();
        let outcome = run_with(params(dir.path(), "report"), &AtomicBool::new(true));
        assert_eq!(outcome.events.len(), 1);
        let (total, _, cancelled, _) = outcome.done();
        assert_eq!(total, 0);
        assert!(cancelled);
    }

    #[test]
    fn cancelling_mid_search_stops_early() {
        let dir = tempfile::tempdir().unwrap();
        for i in 0..2000 {
            touch(&dir.path().join(format!("d{}/file-{i}.txt", i % 50)));
        }
        let cancel = AtomicBool::new(false);
        let mut events = Vec::new();
        run_search(params(dir.path(), "file"), &cancel, |event| {
            cancel.store(true, Relaxed); // cancel as soon as anything arrives
            events.push(event);
        });
        let Some(SearchEvent::Done {
            total, cancelled, ..
        }) = events.last()
        else {
            panic!("last event must be Done");
        };
        assert!(*cancelled);
        assert!(*total < 2000);
    }

    #[test]
    fn unreadable_folders_are_counted() {
        let dir = tempfile::tempdir().unwrap();
        touch(&dir.path().join("open/match.txt"));
        let locked = dir.path().join("locked");
        touch(&locked.join("match-locked.txt"));
        let mut perms = fs::metadata(&locked).unwrap().permissions();
        std::os::unix::fs::PermissionsExt::set_mode(&mut perms, 0o000);
        fs::set_permissions(&locked, perms.clone()).unwrap();

        let outcome = run(params(dir.path(), "match"));

        std::os::unix::fs::PermissionsExt::set_mode(&mut perms, 0o755);
        fs::set_permissions(&locked, perms).unwrap();
        assert_eq!(outcome.names, ["match.txt"]);
        assert_eq!(outcome.done(), (1, false, false, 1));
    }

    #[test]
    fn batches_are_bounded() {
        let dir = tempfile::tempdir().unwrap();
        for i in 0..1200 {
            touch(&dir.path().join(format!("f-{i}")));
        }
        let outcome = run(params(dir.path(), "f-"));
        assert_eq!(outcome.names.len(), 1200);
        for event in &outcome.events {
            if let SearchEvent::Batch { entries } = event {
                assert!(!entries.is_empty() && entries.len() <= BATCH_SIZE);
            }
        }
    }

    #[test]
    fn events_serialize_for_the_ui() {
        let done = SearchEvent::Done {
            total: 3,
            truncated: false,
            cancelled: true,
            elapsed_ms: 42,
            unreadable: 1,
        };
        assert_eq!(
            serde_json::to_value(&done).unwrap(),
            serde_json::json!({"event": "done", "data": {
                "total": 3, "truncated": false, "cancelled": true, "elapsedMs": 42, "unreadable": 1
            }})
        );
        let batch = SearchEvent::Batch { entries: vec![] };
        assert_eq!(
            serde_json::to_value(&batch).unwrap(),
            serde_json::json!({"event": "batch", "data": {"entries": []}})
        );
    }

    #[test]
    fn registry_cancels_previous_search_of_same_tab() {
        let registry = SearchRegistry::default();
        let first = registry.start(1);
        let other_tab = registry.start(2);
        let second = registry.start(1);
        assert!(first.load(Relaxed));
        assert!(!second.load(Relaxed));
        assert!(!other_tab.load(Relaxed));

        // A stale finish must not remove the newer search.
        registry.finish(1, &first);
        registry.cancel(1);
        assert!(second.load(Relaxed));

        registry.finish(2, &other_tab);
        registry.cancel(2); // no-op once finished
        assert!(!other_tab.load(Relaxed));
        registry.cancel(99); // unknown tab: no-op
    }
}
