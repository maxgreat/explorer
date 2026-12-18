//! Folder listing and the cheap change stamp the UI polls.

use std::fs;
use std::io::{self, ErrorKind};
use std::os::unix::fs::MetadataExt;
use std::path::Path;

use serde::Serialize;

use crate::entry::{read_entry, Entry};

/// The contents of one folder, unsorted, hidden items included.
#[derive(Debug, Serialize)]
pub struct Listing {
    pub path: String,
    pub entries: Vec<Entry>,
}

/// Lists `dir`. Entries whose metadata cannot be read are skipped.
pub fn list_dir(dir: &Path) -> io::Result<Listing> {
    let entries = fs::read_dir(dir)?
        .filter_map(Result::ok)
        .filter_map(|item| read_entry(&item.path()).ok())
        .collect();
    Ok(Listing {
        path: dir.to_string_lossy().into_owned(),
        entries,
    })
}

/// Opaque stamp that changes when entries are added, removed or renamed
/// (directory mtime + link count). `None` if the folder cannot be read.
pub fn dir_stamp(dir: &Path) -> Option<String> {
    let meta = fs::metadata(dir).ok()?;
    Some(format!(
        "{}.{}:{}",
        meta.mtime(),
        meta.mtime_nsec(),
        meta.nlink()
    ))
}

/// Human-readable message for a folder that could not be read.
pub fn describe_error(err: &io::Error, dir: &Path) -> String {
    let path = dir.display();
    match err.kind() {
        ErrorKind::NotFound => format!("No such folder: {path}"),
        ErrorKind::NotADirectory => format!("Not a folder: {path}"),
        ErrorKind::PermissionDenied => format!(
            "Permission denied: {path} — grant access in System Settings › Privacy & Security"
        ),
        _ => format!("Cannot read {path}: {}", plain_message(err)),
    }
}

/// The OS error text without the trailing "(os error N)".
pub fn plain_message(err: &io::Error) -> String {
    let text = err.to_string();
    match text.find(" (os error") {
        Some(end) => text[..end].to_string(),
        None => text,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread::sleep;
    use std::time::Duration;

    #[test]
    fn lists_all_entries_including_hidden() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a.txt"), b"a").unwrap();
        fs::write(dir.path().join(".hidden"), b"").unwrap();
        fs::create_dir(dir.path().join("sub")).unwrap();

        let listing = list_dir(dir.path()).unwrap();
        assert_eq!(listing.path, dir.path().to_string_lossy());
        let mut names: Vec<_> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        names.sort();
        assert_eq!(names, [".hidden", "a.txt", "sub"]);
        assert!(listing
            .entries
            .iter()
            .any(|e| e.name == ".hidden" && e.is_hidden));
    }

    #[test]
    fn missing_folder_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("nope");
        let err = list_dir(&missing).unwrap_err();
        assert_eq!(err.kind(), ErrorKind::NotFound);
        assert_eq!(
            describe_error(&err, &missing),
            format!("No such folder: {}", missing.display())
        );
    }

    #[test]
    fn file_path_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file.txt");
        fs::write(&file, b"x").unwrap();
        let err = list_dir(&file).unwrap_err();
        assert_eq!(err.kind(), ErrorKind::NotADirectory);
        assert_eq!(
            describe_error(&err, &file),
            format!("Not a folder: {}", file.display())
        );
    }

    #[test]
    fn permission_message_hints_at_settings() {
        let err = io::Error::from_raw_os_error(libc::EPERM);
        let message = describe_error(&err, Path::new("/x"));
        assert!(message.starts_with("Permission denied: /x"));
        assert!(message.contains("Privacy & Security"));
    }

    #[test]
    fn other_errors_are_plain() {
        let err = io::Error::from_raw_os_error(libc::EIO);
        assert_eq!(
            describe_error(&err, Path::new("/x")),
            "Cannot read /x: Input/output error"
        );
    }

    #[test]
    fn stamp_changes_when_contents_change() {
        let dir = tempfile::tempdir().unwrap();
        let before = dir_stamp(dir.path()).unwrap();
        assert_eq!(dir_stamp(dir.path()).unwrap(), before);
        sleep(Duration::from_millis(5));
        fs::write(dir.path().join("new.txt"), b"").unwrap();
        assert_ne!(dir_stamp(dir.path()).unwrap(), before);
        assert_eq!(dir_stamp(&dir.path().join("missing")), None);
    }
}
