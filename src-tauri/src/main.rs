//! Explorer: a small, fast file explorer for macOS.

mod commands;
mod entry;
mod listing;
mod ops;
mod places;
mod search;

use tauri::menu::{AboutMetadata, Menu, MenuBuilder, SubmenuBuilder};
use tauri::{AppHandle, Runtime};

fn main() {
    tauri::Builder::default()
        .menu(build_menu)
        .manage(search::SearchRegistry::default())
        .invoke_handler(tauri::generate_handler![
            commands::list_dir,
            commands::dir_stamp,
            commands::search,
            commands::cancel_search,
            commands::open_path,
            commands::move_items,
            commands::places,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Explorer");
}

/// Minimal native menu. It replaces Tauri's default so that shortcuts such
/// as ⌘W reach the web UI; the Edit items keep copy/paste working in text
/// inputs.
fn build_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let info = app.package_info();
    let about = AboutMetadata {
        name: Some(info.name.clone()),
        version: Some(info.version.to_string()),
        ..Default::default()
    };
    let app_menu = SubmenuBuilder::new(app, &info.name)
        .about(Some(about))
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;
    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let window_menu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .fullscreen()
        .build()?;
    MenuBuilder::new(app)
        .items(&[&app_menu, &edit_menu, &window_menu])
        .build()
}
