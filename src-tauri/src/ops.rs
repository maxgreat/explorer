//! File operations: moving items between folders and opening files.

use std::ffi::CString;
use std::fs;
use std::io::{self, ErrorKind};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::SystemTime;

use serde::Serialize;

use crate::entry;
use crate::listing::{describe_error, plain_message};

/// Outcome of `move_items`. Items already in the destination appear in
/// neither list.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveReport {
    /// New paths of the moved items.
    pub moved: Vec<String>,
    pub failed: Vec<MoveFailure>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveFailure {
    pub path: String,
    pub reason: String,
}

/// Moves each item into `dest_dir` independently; one failure does not stop
/// the others. Errors only if the destination itself is unusable.
pub fn move_items(paths: &[PathBuf], dest_dir: &Path) -> Result<MoveReport, String> {
    match fs::metadata(dest_dir) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => return Err(format!("Not a folder: {}", dest_dir.display())),
        Err(err) => return Err(describe_error(&err, dest_dir)),
    }
    let mut report = MoveReport::default();
    for src in paths {
        match move_one(src, dest_dir) {
            Ok(Some(dst)) => report.moved.push(dst.to_string_lossy().into_owned()),
            Ok(None) => {}
            Err(reason) => report.failed.push(MoveFailure {
                path: src.to_string_lossy().into_owned(),
                reason,
            }),
        }
    }
    Ok(report)
}

/// Moves one item. `Ok(None)` means it was already in `dest_dir`.
fn move_one(src: &Path, dest_dir: &Path) -> Result<Option<PathBuf>, String> {
    let name = match src.file_name() {
        Some(name) if src.is_absolute() => name,
        _ => return Err(format!("Not a movable path: {}", src.display())),
    };
    let src_meta = fs::symlink_metadata(src).map_err(|err| move_error(&err))?;
    if src
        .parent()
        .is_some_and(|parent| same_file(parent, dest_dir))
    {
        return Ok(None);
    }
    if src_meta.is_dir() && is_inside(dest_dir, src, &src_meta) {
        return Err("Cannot move a folder into itself".to_string());
    }
    let dst = dest_dir.join(name);
    if fs::symlink_metadata(&dst).is_ok() {
        return Err(conflict_message(&dst));
    }
    match rename_no_replace(src, &dst) {
        Ok(()) => Ok(Some(dst)),
        Err(err) if err.raw_os_error() == Some(libc::EXDEV) => {
            move_across_volumes(src, &dst).map(|()| Some(dst))
        }
        Err(err) if err.kind() == ErrorKind::AlreadyExists => Err(conflict_message(&dst)),
        Err(err) => Err(move_error(&err)),
    }
}

/// True if both paths lead to the same folder, however they are spelled
/// (letter case, symlinks): compares device and inode numbers.
fn same_file(a: &Path, b: &Path) -> bool {
    match (fs::metadata(a), fs::metadata(b)) {
        (Ok(a), Ok(b)) => a.dev() == b.dev() && a.ino() == b.ino(),
        _ => a == b,
    }
}

/// True if `dir` is the folder `src` (with metadata `src_meta`) or lies
/// anywhere inside it. Checks the text first, then the real identity of each
/// ancestor, so another spelling of the same place is caught too. This
/// matters: a cross-volume move into itself would delete the copy.
fn is_inside(dir: &Path, src: &Path, src_meta: &fs::Metadata) -> bool {
    if dir.starts_with(src) {
        return true;
    }
    let Ok(real) = fs::canonicalize(dir) else {
        return false;
    };
    real.ancestors().any(|ancestor| {
        fs::metadata(ancestor)
            .is_ok_and(|meta| meta.dev() == src_meta.dev() && meta.ino() == src_meta.ino())
    })
}

/// "An item named “x” already exists in Documents" (the folder's name keeps it short).
fn conflict_message(dst: &Path) -> String {
    let name = dst.file_name().unwrap_or_default().to_string_lossy();
    let parent = dst.parent().unwrap_or(dst);
    let folder = parent
        .file_name()
        .map_or(parent.to_string_lossy(), |n| n.to_string_lossy());
    format!("An item named “{name}” already exists in {folder}")
}

fn move_error(err: &io::Error) -> String {
    match err.kind() {
        ErrorKind::NotFound => "The item no longer exists".to_string(),
        ErrorKind::PermissionDenied => "Permission denied".to_string(),
        _ => plain_message(err),
    }
}

/// Same-volume rename that never replaces `dst`: atomic (`RENAME_EXCL`) on file
/// systems that support it (APFS, HFS+, FAT); on the others (e.g. exFAT) a plain
/// rename right after checking that `dst` is still free.
fn rename_no_replace(src: &Path, dst: &Path) -> io::Result<()> {
    match rename_exclusive(src, dst) {
        Err(err) if err.raw_os_error() == Some(libc::ENOTSUP) => {
            if fs::symlink_metadata(dst).is_ok() {
                return Err(io::Error::from(ErrorKind::AlreadyExists));
            }
            fs::rename(src, dst)
        }
        result => result,
    }
}

/// Atomic same-volume rename that fails instead of replacing `dst`.
fn rename_exclusive(src: &Path, dst: &Path) -> io::Result<()> {
    let src = CString::new(src.as_os_str().as_bytes())?;
    let dst = CString::new(dst.as_os_str().as_bytes())?;
    // SAFETY: both arguments are valid NUL-terminated strings that outlive the call.
    let rc = unsafe { libc::renamex_np(src.as_ptr(), dst.as_ptr(), libc::RENAME_EXCL) };
    if rc == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// Cross-volume move, done so that a failure never leaves a half-copied item
/// under the real name and never replaces anything:
/// 1. copy to a hidden temporary name next to `dst` (`cp -PRp` keeps
///    metadata, xattrs and symlinks); on failure, delete that copy (ours);
/// 2. put the copy in place with an exclusive rename;
/// 3. only then delete the original, without crossing mount points.
fn move_across_volumes(src: &Path, dst: &Path) -> Result<(), String> {
    let tmp = temp_name_for(dst);
    if let Err(reason) = run_tool(Command::new("/bin/cp").arg("-PRp").arg(src).arg(&tmp)) {
        remove_quietly(&tmp);
        return Err(reason);
    }
    if let Err(err) = rename_no_replace(&tmp, dst) {
        remove_quietly(&tmp);
        return Err(match err.kind() {
            ErrorKind::AlreadyExists => conflict_message(dst),
            _ => move_error(&err),
        });
    }
    run_tool(Command::new("/bin/rm").arg("-Rfx").arg(src))
        .map_err(|reason| format!("Copied, but the original could not be fully removed: {reason}"))
}

/// A free hidden name in `dst`'s folder for an in-progress copy.
fn temp_name_for(dst: &Path) -> PathBuf {
    let name = dst.file_name().unwrap_or_default().to_string_lossy();
    let folder = dst.parent().unwrap_or(dst);
    (0..)
        .map(|n| {
            folder.join(format!(
                ".{name}.explorer-partial-{}-{n}",
                std::process::id()
            ))
        })
        .find(|candidate| fs::symlink_metadata(candidate).is_err())
        .expect("an unused temporary name")
}

/// Best-effort removal of our own temporary copy.
fn remove_quietly(path: &Path) {
    let _ = match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(_) => Ok(()),
    };
}

/// Runs a system tool; on failure returns the end of its first error line
/// (e.g. "No space left on device").
fn run_tool(command: &mut Command) -> Result<(), String> {
    let output = command
        .output()
        .map_err(|err| format!("Could not run a system tool: {}", plain_message(&err)))?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let first_line = stderr.lines().next().unwrap_or("").trim();
    Err(match first_line.rsplit(": ").next() {
        Some(reason) if !reason.is_empty() => reason.to_string(),
        _ => "The move to the other volume did not complete".to_string(),
    })
}

/// Opens a file or package with its default application, then records the
/// "last opened" date (best effort).
pub fn open_path(path: &Path) -> Result<(), String> {
    let output = Command::new("/usr/bin/open")
        .arg(path)
        .output()
        .map_err(|err| format!("Could not run open: {}", plain_message(&err)))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "Could not open {}: {}",
            path.display(),
            stderr.trim()
        ));
    }
    let _ = entry::write_last_opened(path, SystemTime::now());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn setup() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let src_dir = dir.path().join("src");
        let dest_dir = dir.path().join("dest");
        fs::create_dir(&src_dir).unwrap();
        fs::create_dir(&dest_dir).unwrap();
        (dir, src_dir, dest_dir)
    }

    #[test]
    fn moves_files_and_folders() {
        let (_dir, src_dir, dest_dir) = setup();
        fs::write(src_dir.join("a.txt"), b"a").unwrap();
        fs::create_dir(src_dir.join("folder")).unwrap();
        fs::write(src_dir.join("folder/inner"), b"i").unwrap();

        let report =
            move_items(&[src_dir.join("a.txt"), src_dir.join("folder")], &dest_dir).unwrap();
        assert!(report.failed.is_empty(), "{:?}", report.failed);
        assert_eq!(
            report.moved,
            [
                dest_dir.join("a.txt").to_string_lossy(),
                dest_dir.join("folder").to_string_lossy()
            ]
        );
        assert!(!src_dir.join("a.txt").exists());
        assert_eq!(fs::read(dest_dir.join("a.txt")).unwrap(), b"a");
        assert_eq!(fs::read(dest_dir.join("folder/inner")).unwrap(), b"i");
    }

    #[test]
    fn same_folder_is_skipped_silently() {
        let (_dir, src_dir, _dest) = setup();
        fs::write(src_dir.join("a.txt"), b"a").unwrap();
        let report = move_items(&[src_dir.join("a.txt")], &src_dir).unwrap();
        assert!(report.moved.is_empty() && report.failed.is_empty());
        assert!(src_dir.join("a.txt").exists());
    }

    #[test]
    fn refuses_to_move_a_folder_into_itself() {
        let (_dir, src_dir, _dest) = setup();
        let folder = src_dir.join("folder");
        fs::create_dir_all(folder.join("child")).unwrap();
        for dest in [folder.clone(), folder.join("child")] {
            let report = move_items(std::slice::from_ref(&folder), &dest).unwrap();
            assert!(report.moved.is_empty());
            assert_eq!(report.failed.len(), 1);
            assert_eq!(report.failed[0].reason, "Cannot move a folder into itself");
            assert_eq!(report.failed[0].path, folder.to_string_lossy());
        }
        assert!(folder.join("child").is_dir());
    }

    #[test]
    fn sibling_with_common_prefix_is_not_inside() {
        let (_dir, src_dir, _dest) = setup();
        fs::create_dir(src_dir.join("ab")).unwrap();
        fs::create_dir(src_dir.join("abc")).unwrap();
        let report = move_items(&[src_dir.join("ab")], &src_dir.join("abc")).unwrap();
        assert!(report.failed.is_empty(), "{:?}", report.failed);
        assert!(src_dir.join("abc/ab").is_dir());
    }

    #[test]
    fn never_overwrites_and_continues_with_other_items() {
        let (_dir, src_dir, dest_dir) = setup();
        fs::write(src_dir.join("same.txt"), b"new").unwrap();
        fs::write(dest_dir.join("same.txt"), b"old").unwrap();
        fs::write(src_dir.join("other.txt"), b"o").unwrap();

        let report = move_items(
            &[src_dir.join("same.txt"), src_dir.join("other.txt")],
            &dest_dir,
        )
        .unwrap();
        assert_eq!(report.moved, [dest_dir.join("other.txt").to_string_lossy()]);
        assert_eq!(report.failed.len(), 1);
        assert_eq!(
            report.failed[0].reason,
            "An item named “same.txt” already exists in dest"
        );
        assert_eq!(fs::read(dest_dir.join("same.txt")).unwrap(), b"old");
        assert_eq!(fs::read(src_dir.join("same.txt")).unwrap(), b"new");
    }

    #[test]
    fn rename_exclusive_refuses_existing_destination() {
        let (_dir, src_dir, dest_dir) = setup();
        fs::write(src_dir.join("x"), b"new").unwrap();
        fs::write(dest_dir.join("x"), b"old").unwrap();
        let err = rename_exclusive(&src_dir.join("x"), &dest_dir.join("x")).unwrap_err();
        assert_eq!(err.kind(), ErrorKind::AlreadyExists);
        assert_eq!(fs::read(dest_dir.join("x")).unwrap(), b"old");
    }

    #[test]
    fn missing_source_fails_cleanly() {
        let (_dir, src_dir, dest_dir) = setup();
        let report = move_items(&[src_dir.join("ghost")], &dest_dir).unwrap();
        assert_eq!(report.failed.len(), 1);
        assert_eq!(report.failed[0].reason, "The item no longer exists");
    }

    #[test]
    fn relative_source_is_rejected() {
        let (_dir, _src, dest_dir) = setup();
        let report = move_items(&[PathBuf::from("a.txt")], &dest_dir).unwrap();
        assert_eq!(report.failed[0].reason, "Not a movable path: a.txt");
    }

    #[test]
    fn invalid_destination_is_an_error() {
        let (_dir, src_dir, dest_dir) = setup();
        fs::write(src_dir.join("file"), b"").unwrap();
        let missing = dest_dir.join("missing");
        assert_eq!(
            move_items(&[src_dir.join("file")], &missing).unwrap_err(),
            format!("No such folder: {}", missing.display())
        );
        assert_eq!(
            move_items(&[], &src_dir.join("file")).unwrap_err(),
            format!("Not a folder: {}", src_dir.join("file").display())
        );
    }

    /// Lists a folder's names, hidden ones included (to spot leftovers).
    fn names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn cross_volume_move_copies_then_removes() {
        let (_dir, src_dir, dest_dir) = setup();
        fs::write(src_dir.join("a.txt"), b"a").unwrap();
        xattr::set(src_dir.join("a.txt"), "com.example.test", b"kept").unwrap();
        fs::create_dir(src_dir.join("folder")).unwrap();
        fs::write(src_dir.join("folder/inner"), b"i").unwrap();
        std::os::unix::fs::symlink("inner", src_dir.join("folder/link")).unwrap();

        for name in ["a.txt", "folder"] {
            move_across_volumes(&src_dir.join(name), &dest_dir.join(name)).unwrap();
        }
        assert!(names(&src_dir).is_empty());
        assert_eq!(names(&dest_dir), ["a.txt", "folder"]);
        assert_eq!(
            xattr::get(dest_dir.join("a.txt"), "com.example.test").unwrap(),
            Some(b"kept".to_vec())
        );
        assert_eq!(fs::read(dest_dir.join("folder/inner")).unwrap(), b"i");
        assert!(fs::symlink_metadata(dest_dir.join("folder/link"))
            .unwrap()
            .file_type()
            .is_symlink());
    }

    #[test]
    fn cross_volume_move_never_overwrites_or_leaves_copies() {
        let (_dir, src_dir, dest_dir) = setup();
        fs::write(src_dir.join("a.txt"), b"new").unwrap();
        fs::write(dest_dir.join("a.txt"), b"old").unwrap();
        let err = move_across_volumes(&src_dir.join("a.txt"), &dest_dir.join("a.txt")).unwrap_err();
        assert_eq!(err, "An item named “a.txt” already exists in dest");
        assert_eq!(fs::read(dest_dir.join("a.txt")).unwrap(), b"old");
        assert_eq!(fs::read(src_dir.join("a.txt")).unwrap(), b"new");
        assert_eq!(names(&dest_dir), ["a.txt"]);
    }

    #[test]
    fn failed_cross_volume_copy_leaves_nothing_behind() {
        let (_dir, src_dir, dest_dir) = setup();
        let folder = src_dir.join("folder");
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("ok.txt"), b"ok").unwrap();
        fs::write(folder.join("secret.txt"), b"s").unwrap();
        fs::set_permissions(folder.join("secret.txt"), fs::Permissions::from_mode(0o000)).unwrap();

        let err = move_across_volumes(&folder, &dest_dir.join("folder")).unwrap_err();
        fs::set_permissions(folder.join("secret.txt"), fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(err, "Permission denied");
        assert!(
            names(&dest_dir).is_empty(),
            "left behind: {:?}",
            names(&dest_dir)
        );
        assert_eq!(names(&folder), ["ok.txt", "secret.txt"]);
    }

    #[test]
    fn into_itself_is_detected_through_a_symlink() {
        let (dir, src_dir, _dest) = setup();
        let folder = src_dir.join("folder");
        fs::create_dir_all(folder.join("child")).unwrap();
        let alias = dir.path().join("alias");
        std::os::unix::fs::symlink(&folder, &alias).unwrap();
        let report = move_items(std::slice::from_ref(&folder), &alias.join("child")).unwrap();
        assert_eq!(report.failed[0].reason, "Cannot move a folder into itself");
        assert!(folder.join("child").is_dir());
    }

    #[test]
    fn same_folder_spelled_differently_is_skipped() {
        let (dir, src_dir, _dest) = setup();
        fs::write(src_dir.join("a.txt"), b"a").unwrap();
        let alias = dir.path().join("alias");
        std::os::unix::fs::symlink(&src_dir, &alias).unwrap();
        let report = move_items(&[src_dir.join("a.txt")], &alias).unwrap();
        assert!(
            report.moved.is_empty() && report.failed.is_empty(),
            "{report:?}"
        );
    }

    #[test]
    fn names_with_trailing_spaces_are_moved_exactly() {
        let (_dir, src_dir, dest_dir) = setup();
        fs::write(src_dir.join("report.txt "), b"spaced").unwrap();
        fs::write(src_dir.join("report.txt"), b"plain").unwrap();
        let report = move_items(&[src_dir.join("report.txt ")], &dest_dir).unwrap();
        assert!(report.failed.is_empty(), "{:?}", report.failed);
        assert_eq!(names(&dest_dir), ["report.txt "]);
        assert_eq!(names(&src_dir), ["report.txt"]);
    }

    #[test]
    fn open_reports_failures() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("does-not-exist.txt");
        let err = open_path(&missing).unwrap_err();
        assert!(err.starts_with("Could not open"), "{err}");
    }

    #[test]
    fn report_serializes_camel_case() {
        let report = MoveReport {
            moved: vec!["/b/a".into()],
            failed: vec![MoveFailure {
                path: "/x".into(),
                reason: "nope".into(),
            }],
        };
        assert_eq!(
            serde_json::to_value(&report).unwrap(),
            serde_json::json!({"moved": ["/b/a"], "failed": [{"path": "/x", "reason": "nope"}]})
        );
    }
}
