//! The `Entry` type shared by listing and search, plus the small helpers it
//! needs: hidden/package detection, the "last opened" xattr and path input
//! expansion.

use std::ffi::OsStr;
use std::fs::{self, Metadata};
use std::io;
use std::os::macos::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;

/// Folder extensions that macOS presents as single files ("packages").
/// Matched case-insensitively. Frameworks are deliberately absent: they are
/// meant to be browsed.
#[rustfmt::skip]
pub const PACKAGE_EXTENSIONS: &[&str] = &[
    // Applications and system bundles
    "app", "appex", "bundle", "plugin", "kext", "prefpane", "qlgenerator", "saver", "xpc",
    "mdimporter",
    // Installers
    "pkg", "mpkg",
    // Document packages
    "rtfd", "pages", "numbers", "key", "scptd",
    // Media libraries and projects
    "photoslibrary", "musiclibrary", "tvlibrary", "imovielibrary", "fcpbundle", "logicx", "band",
    // Developer bundles
    "xcodeproj", "xcworkspace", "playground", "xcarchive",
];

/// Extended attribute where macOS records when a file was last opened.
const LAST_USED_XATTR: &str = "com.apple.lastuseddate#PS";

/// One file system item as sent to the UI.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub path: String,
    /// True for directories, symlinks to directories and packages.
    pub is_dir: bool,
    pub is_package: bool,
    pub is_symlink: bool,
    pub is_hidden: bool,
    /// Bytes; `None` for directories, packages and broken links.
    pub size: Option<u64>,
    /// Milliseconds since the Unix epoch (follows symlinks).
    pub modified: Option<f64>,
    /// Milliseconds since the Unix epoch, from the last-used xattr.
    pub last_opened: Option<f64>,
}

/// Reads everything the UI needs about `path`. Symlinks are followed for
/// type, size and date; a broken link falls back to the link itself.
pub fn read_entry(path: &Path) -> io::Result<Entry> {
    let link_meta = fs::symlink_metadata(path)?;
    let is_symlink = link_meta.file_type().is_symlink();
    let target_meta = if is_symlink {
        fs::metadata(path).ok()
    } else {
        None
    };
    let meta = target_meta.as_ref().unwrap_or(&link_meta);
    let broken = is_symlink && target_meta.is_none();

    let name = file_name(path);
    let is_dir = meta.is_dir();
    let is_package = is_dir && is_package_name(&name);
    Ok(Entry {
        is_hidden: is_hidden(&name, &link_meta),
        size: (!is_dir && !broken).then_some(meta.len()),
        modified: meta.modified().ok().map(epoch_ms),
        last_opened: read_last_opened(path),
        path: path.to_string_lossy().into_owned(),
        name,
        is_dir,
        is_package,
        is_symlink,
    })
}

/// Last path component as lossy UTF-8 (the whole path for `/`).
fn file_name(path: &Path) -> String {
    path.file_name()
        .unwrap_or(path.as_os_str())
        .to_string_lossy()
        .into_owned()
}

/// Hidden = dot-name or the `UF_HIDDEN` flag on the (non-followed) metadata.
pub fn is_hidden(name: &str, link_meta: &Metadata) -> bool {
    name.starts_with('.') || link_meta.st_flags() & libc::UF_HIDDEN != 0
}

/// True if `path` itself (not its target) carries the `UF_HIDDEN` flag.
pub fn has_hidden_flag(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.st_flags() & libc::UF_HIDDEN != 0)
}

/// True if a directory with this name should behave like a file.
pub fn is_package_name(name: &str) -> bool {
    Path::new(name)
        .extension()
        .and_then(OsStr::to_str)
        .is_some_and(|ext| {
            PACKAGE_EXTENSIONS
                .iter()
                .any(|p| p.eq_ignore_ascii_case(ext))
        })
}

/// Converts a timestamp to (possibly negative) milliseconds since the epoch.
pub fn epoch_ms(time: SystemTime) -> f64 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(after) => after.as_secs_f64() * 1000.0,
        Err(before) => -before.duration().as_secs_f64() * 1000.0,
    }
}

/// Reads the last-opened date without following symlinks. `None` if absent
/// or malformed.
pub fn read_last_opened(path: &Path) -> Option<f64> {
    // A getxattr for a missing attribute costs several times more than a
    // listxattr, and most files have no such attribute: list first.
    let mut names = xattr::list(path).ok()?;
    if !names.any(|name| name == LAST_USED_XATTR) {
        return None;
    }
    let bytes = xattr::get(path, LAST_USED_XATTR).ok()??;
    parse_timespec(&bytes)
}

/// Records `when` as the last-opened date (without following symlinks).
pub fn write_last_opened(path: &Path, when: SystemTime) -> io::Result<()> {
    xattr::set(path, LAST_USED_XATTR, &encode_timespec(when))
}

/// Decodes a 16-byte little-endian `struct timespec` into epoch milliseconds.
fn parse_timespec(bytes: &[u8]) -> Option<f64> {
    let (secs, nanos) = bytes.split_at_checked(8)?;
    let secs = i64::from_le_bytes(secs.try_into().ok()?);
    let nanos = i64::from_le_bytes(nanos.try_into().ok()?);
    Some(secs as f64 * 1000.0 + nanos as f64 / 1_000_000.0)
}

/// Encodes a time as a 16-byte little-endian `struct timespec`.
fn encode_timespec(when: SystemTime) -> [u8; 16] {
    let since = when.duration_since(UNIX_EPOCH).unwrap_or(Duration::ZERO);
    let mut out = [0u8; 16];
    out[..8].copy_from_slice(&(since.as_secs() as i64).to_le_bytes());
    out[8..].copy_from_slice(&i64::from(since.subsec_nanos()).to_le_bytes());
    out
}

/// The user's home folder from `$HOME`.
pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)
}

/// Turns a path into a clean one: expands `~` and `~/…`, drops `.` /
/// duplicate / trailing slashes and resolves `..` lexically. Relative input
/// stays relative (callers reject it). Whitespace is NOT trimmed: names may
/// legally end with a space (the UI trims what the user types).
pub fn expand_path(input: &str) -> PathBuf {
    let expanded = match (input.strip_prefix('~'), home_dir()) {
        (Some(rest), Some(home)) if rest.is_empty() || rest.starts_with('/') => {
            home.join(rest.trim_start_matches('/'))
        }
        _ => PathBuf::from(input),
    };
    normalize(&expanded)
}

/// `expand_path`, then rejects anything that is not absolute.
pub fn absolute_path(input: &str) -> Result<PathBuf, String> {
    let path = expand_path(input);
    if path.is_absolute() {
        Ok(path)
    } else {
        Err(format!("Not an absolute path: {input}"))
    }
}

/// Lexical normalization; `..` never climbs above the root.
fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() && !out.has_root() {
                    out.push("..");
                }
            }
            other => out.push(other),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::symlink;

    fn set_hidden_flag(path: &Path) {
        let c_path = CString::new(path.as_os_str().as_bytes()).unwrap();
        // SAFETY: `c_path` is a valid NUL-terminated string for the call.
        let rc = unsafe { libc::chflags(c_path.as_ptr(), libc::UF_HIDDEN) };
        assert_eq!(rc, 0, "chflags failed: {}", io::Error::last_os_error());
    }

    #[test]
    fn reads_a_regular_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("report.pdf");
        fs::write(&path, b"12345").unwrap();
        let entry = read_entry(&path).unwrap();
        assert_eq!(entry.name, "report.pdf");
        assert_eq!(entry.path, path.to_string_lossy());
        assert!(!entry.is_dir && !entry.is_package && !entry.is_symlink && !entry.is_hidden);
        assert_eq!(entry.size, Some(5));
        assert!(entry.modified.unwrap() > 1.6e12);
        assert_eq!(entry.last_opened, None);
    }

    #[test]
    fn reads_directories_and_packages() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("Projects")).unwrap();
        fs::create_dir(dir.path().join("Tool.APP")).unwrap();
        let folder = read_entry(&dir.path().join("Projects")).unwrap();
        assert!(folder.is_dir && !folder.is_package);
        assert_eq!(folder.size, None);
        let package = read_entry(&dir.path().join("Tool.APP")).unwrap();
        assert!(package.is_dir && package.is_package);
        assert_eq!(package.size, None);
    }

    #[test]
    fn follows_symlinks_and_handles_broken_ones() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("target.txt"), b"abc").unwrap();
        fs::create_dir(dir.path().join("folder")).unwrap();
        symlink(dir.path().join("target.txt"), dir.path().join("to-file")).unwrap();
        symlink(dir.path().join("folder"), dir.path().join("to-dir")).unwrap();
        symlink(dir.path().join("missing"), dir.path().join("broken")).unwrap();

        let to_file = read_entry(&dir.path().join("to-file")).unwrap();
        assert!(to_file.is_symlink && !to_file.is_dir);
        assert_eq!(to_file.size, Some(3));

        let to_dir = read_entry(&dir.path().join("to-dir")).unwrap();
        assert!(to_dir.is_symlink && to_dir.is_dir);
        assert_eq!(to_dir.size, None);

        let broken = read_entry(&dir.path().join("broken")).unwrap();
        assert!(broken.is_symlink && !broken.is_dir);
        assert_eq!(broken.size, None);
        assert!(broken.modified.is_some());
    }

    #[test]
    fn hidden_via_dot_name() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".secret");
        fs::write(&path, b"").unwrap();
        assert!(read_entry(&path).unwrap().is_hidden);
        assert!(!has_hidden_flag(&path));
    }

    #[test]
    fn hidden_via_uf_hidden_flag() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Library");
        fs::create_dir(&path).unwrap();
        assert!(!read_entry(&path).unwrap().is_hidden);
        set_hidden_flag(&path);
        assert!(read_entry(&path).unwrap().is_hidden);
        assert!(has_hidden_flag(&path));
    }

    #[test]
    fn package_names() {
        for name in [
            "Safari.app",
            "Notes.rtfd",
            "Setup.pkg",
            "Photos Library.photoslibrary",
        ] {
            assert!(is_package_name(name), "{name}");
        }
        assert!(is_package_name("App.xcodeproj"));
        assert!(is_package_name("UPPER.APP"));
        for name in ["Cocoa.framework", "app", ".app", "notes.txt", "Folder"] {
            assert!(!is_package_name(name), "{name}");
        }
    }

    #[test]
    fn last_opened_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("doc.txt");
        fs::write(&path, b"x").unwrap();
        assert_eq!(read_last_opened(&path), None);
        xattr::set(&path, "com.example.other", b"1").unwrap();
        assert_eq!(read_last_opened(&path), None);

        let when = UNIX_EPOCH + Duration::new(1_700_000_000, 250_000_000);
        write_last_opened(&path, when).unwrap();
        assert_eq!(read_last_opened(&path), Some(1_700_000_000_250.0));
        assert_eq!(
            read_entry(&path).unwrap().last_opened,
            Some(1_700_000_000_250.0)
        );
    }

    #[test]
    fn malformed_last_opened_is_ignored() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("doc.txt");
        fs::write(&path, b"x").unwrap();
        xattr::set(&path, LAST_USED_XATTR, &[1, 2, 3]).unwrap();
        assert_eq!(read_last_opened(&path), None);
    }

    #[test]
    fn timespec_encoding() {
        let when = UNIX_EPOCH + Duration::new(42, 500_000_000);
        let bytes = encode_timespec(when);
        assert_eq!(&bytes[..8], &42i64.to_le_bytes());
        assert_eq!(&bytes[8..], &500_000_000i64.to_le_bytes());
        assert_eq!(parse_timespec(&bytes), Some(42_500.0));
        assert_eq!(parse_timespec(&bytes[..15]), None);
        assert_eq!(parse_timespec(&[0; 17]), None);
    }

    #[test]
    fn epoch_ms_handles_both_sides_of_epoch() {
        assert_eq!(epoch_ms(UNIX_EPOCH + Duration::from_millis(1500)), 1500.0);
        assert_eq!(epoch_ms(UNIX_EPOCH - Duration::from_millis(1500)), -1500.0);
    }

    #[test]
    fn expand_path_cases() {
        let home = home_dir().expect("HOME must be set for tests");
        assert_eq!(expand_path("~"), home);
        assert_eq!(expand_path("~/Documents/"), home.join("Documents"));
        // Trailing spaces are part of real names and must survive.
        assert_eq!(expand_path("/tmp/report "), PathBuf::from("/tmp/report "));
        assert_eq!(expand_path("~/"), home);
        assert_eq!(expand_path("/"), PathBuf::from("/"));
        assert_eq!(expand_path("///"), PathBuf::from("/"));
        assert_eq!(expand_path("/Users/x/"), PathBuf::from("/Users/x"));
        assert_eq!(
            expand_path("/Users//x/./y/../z"),
            PathBuf::from("/Users/x/z")
        );
        assert_eq!(expand_path("/.."), PathBuf::from("/"));
        assert_eq!(expand_path("~user/x"), PathBuf::from("~user/x"));
        assert_eq!(expand_path("relative/dir/"), PathBuf::from("relative/dir"));
        assert_eq!(expand_path(""), PathBuf::new());
    }

    #[test]
    fn absolute_path_rejects_relative_input() {
        assert_eq!(absolute_path("/tmp/"), Ok(PathBuf::from("/tmp")));
        assert!(absolute_path(" /tmp").is_err());
        assert!(absolute_path("~").unwrap().is_absolute());
        assert_eq!(
            absolute_path("docs"),
            Err("Not an absolute path: docs".to_string())
        );
        assert!(absolute_path("   ").is_err());
    }

    #[test]
    fn entry_serializes_camel_case() {
        let entry = Entry {
            name: "a".into(),
            path: "/a".into(),
            is_dir: false,
            is_package: false,
            is_symlink: false,
            is_hidden: true,
            size: Some(1),
            modified: Some(2.0),
            last_opened: None,
        };
        let json = serde_json::to_value(&entry).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "name": "a", "path": "/a", "isDir": false, "isPackage": false,
                "isSymlink": false, "isHidden": true, "size": 1, "modified": 2.0,
                "lastOpened": null
            })
        );
    }
}
