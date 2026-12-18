//! Thin Tauri command wrappers. Every command is async and runs file system
//! work on the blocking pool so the main thread never waits on the disk.

use std::fs;
use std::path::PathBuf;

use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};

use crate::entry::{absolute_path, expand_path};
use crate::listing::{self, Listing};
use crate::ops::{self, MoveReport};
use crate::places::{self, Place};
use crate::search::{self, SearchEvent, SearchParams, SearchRegistry};

/// Runs `work` on the blocking thread pool.
async fn blocking<T, F>(work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|err| format!("Internal error: {err}"))?
}

#[tauri::command]
pub async fn list_dir(path: String) -> Result<Listing, String> {
    blocking(move || {
        let dir = absolute_path(&path)?;
        listing::list_dir(&dir).map_err(|err| listing::describe_error(&err, &dir))
    })
    .await
}

#[tauri::command]
pub async fn dir_stamp(path: String) -> Result<Option<String>, String> {
    blocking(move || Ok(listing::dir_stamp(&absolute_path(&path)?))).await
}

/// Starts a search in the background and returns at once; results arrive
/// on `on_event`. A new search for the same tab cancels the previous one.
#[allow(clippy::too_many_arguments)] // mirrors the JS call's named arguments
#[tauri::command]
pub async fn search(
    app: AppHandle,
    registry: State<'_, SearchRegistry>,
    tab_id: u32,
    root: String,
    query: String,
    recursive: bool,
    include_dirs: bool,
    show_hidden: bool,
    on_event: Channel<SearchEvent>,
) -> Result<(), String> {
    let cancel = registry.start(tab_id);
    let root = match blocking(move || readable_dir(&root)).await {
        Ok(root) => root,
        Err(err) => {
            registry.finish(tab_id, &cancel);
            return Err(err);
        }
    };
    let params = SearchParams {
        root,
        query,
        recursive,
        include_dirs,
        show_hidden,
        max_results: search::MAX_RESULTS,
    };
    tauri::async_runtime::spawn_blocking(move || {
        search::run_search(params, &cancel, |event| {
            let _ = on_event.send(event); // the window may be gone; nothing to do
        });
        app.state::<SearchRegistry>().finish(tab_id, &cancel);
    });
    Ok(())
}

/// Resolves `input` and checks that it is a folder we can list.
fn readable_dir(input: &str) -> Result<PathBuf, String> {
    let dir = absolute_path(input)?;
    fs::read_dir(&dir).map_err(|err| listing::describe_error(&err, &dir))?;
    Ok(dir)
}

#[tauri::command]
pub async fn cancel_search(registry: State<'_, SearchRegistry>, tab_id: u32) -> Result<(), String> {
    registry.cancel(tab_id);
    Ok(())
}

#[tauri::command]
pub async fn open_path(path: String) -> Result<(), String> {
    blocking(move || ops::open_path(&absolute_path(&path)?)).await
}

#[tauri::command]
pub async fn move_items(paths: Vec<String>, dest_dir: String) -> Result<MoveReport, String> {
    blocking(move || {
        let dest = absolute_path(&dest_dir)?;
        let sources: Vec<PathBuf> = paths.iter().map(|p| expand_path(p)).collect();
        ops::move_items(&sources, &dest)
    })
    .await
}

#[tauri::command]
pub async fn places() -> Result<Vec<Place>, String> {
    blocking(|| Ok(places::places())).await
}
