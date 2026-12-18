//! Sidebar places: the home folder, three standard folders and mounted
//! volumes.

use std::ffi::CString;
use std::fs;
use std::mem::MaybeUninit;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;

use serde::Serialize;

use crate::entry;

#[derive(Debug, PartialEq, Serialize)]
pub struct Place {
    pub name: String,
    pub path: String,
    /// "home" | "desktop" | "documents" | "downloads" | "volume"
    pub kind: String,
}

impl Place {
    fn new(name: &str, path: &Path, kind: &str) -> Self {
        Self {
            name: name.to_string(),
            path: path.to_string_lossy().into_owned(),
            kind: kind.to_string(),
        }
    }
}

/// Home folders followed by the mounted volumes.
pub fn places() -> Vec<Place> {
    let mut list = entry::home_dir()
        .map(|home| home_places(&home))
        .unwrap_or_default();
    list.extend(volumes(Path::new("/Volumes"), is_browsable_mount));
    list
}

/// Home plus Desktop, Documents and Downloads when they exist.
fn home_places(home: &Path) -> Vec<Place> {
    let mut list = vec![Place::new("Home", home, "home")];
    for (name, kind) in [
        ("Desktop", "desktop"),
        ("Documents", "documents"),
        ("Downloads", "downloads"),
    ] {
        let path = home.join(name);
        if path.is_dir() {
            list.push(Place::new(name, &path, kind));
        }
    }
    list
}

/// Mounted volumes in `volumes_dir` that pass `browsable`, sorted by name.
fn volumes(volumes_dir: &Path, browsable: fn(&Path) -> bool) -> Vec<Place> {
    let Ok(items) = fs::read_dir(volumes_dir) else {
        return Vec::new();
    };
    let mut list: Vec<Place> = items
        .filter_map(Result::ok)
        .map(|item| (item.file_name().to_string_lossy().into_owned(), item.path()))
        .filter(|(name, path)| is_visible_volume(name, path) && browsable(path))
        .map(|(name, path)| Place::new(&name, &path, "volume"))
        .collect();
    list.sort_by_key(|place| place.name.to_lowercase());
    list
}

/// Not hidden, a folder, and not the boot volume (a symlink to `/`).
fn is_visible_volume(name: &str, path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| !entry::is_hidden(name, &meta))
        && path.is_dir()
        && !fs::canonicalize(path).is_ok_and(|real| real == Path::new("/"))
}

/// False for mounts that Finder hides too (`nobrowse`, e.g. the Recovery
/// volume). A leftover folder that is not a mount point reports the data
/// volume, which is `nobrowse`, so it is hidden as well.
fn is_browsable_mount(path: &Path) -> bool {
    let Ok(c_path) = CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    let mut info = MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: `c_path` is a valid C string and `info` is only read after
    // statfs has filled it in.
    let flags = unsafe {
        if libc::statfs(c_path.as_ptr(), info.as_mut_ptr()) != 0 {
            return true; // cannot tell: show it
        }
        info.assume_init().f_flags
    };
    flags & libc::MNT_DONTBROWSE as u32 == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn home_places_include_existing_folders_only() {
        let home = tempfile::tempdir().unwrap();
        fs::create_dir(home.path().join("Desktop")).unwrap();
        fs::create_dir(home.path().join("Downloads")).unwrap();
        let kinds: Vec<_> = home_places(home.path())
            .into_iter()
            .map(|p| (p.name, p.kind))
            .collect();
        assert_eq!(
            kinds,
            [
                ("Home".to_string(), "home".to_string()),
                ("Desktop".to_string(), "desktop".to_string()),
                ("Downloads".to_string(), "downloads".to_string()),
            ]
        );
    }

    #[test]
    fn volumes_skip_hidden_boot_and_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir(root.join("zeta USB")).unwrap();
        fs::create_dir(root.join("Alpha")).unwrap();
        fs::create_dir(root.join(".timemachine")).unwrap();
        fs::write(root.join("stray-file"), b"").unwrap();
        symlink("/", root.join("Macintosh HD")).unwrap();

        let found = volumes(root, |_| true);
        let names: Vec<_> = found.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["Alpha", "zeta USB"]);
        assert_eq!(found[0].kind, "volume");
        assert_eq!(found[0].path, root.join("Alpha").to_string_lossy());
    }

    #[test]
    fn missing_volumes_dir_is_empty() {
        assert!(volumes(Path::new("/definitely/not/here"), |_| true).is_empty());
    }

    #[test]
    fn nobrowse_mounts_are_not_browsable() {
        assert!(is_browsable_mount(Path::new("/")));
        // The data volume is mounted `nobrowse` on every macOS since 10.15.
        assert!(!is_browsable_mount(Path::new("/System/Volumes/Data")));
    }

    #[test]
    fn real_places_start_with_home() {
        let list = places();
        assert_eq!(list[0].kind, "home");
        let volumes = list.iter().filter(|p| p.kind == "volume");
        for volume in volumes {
            assert_ne!(fs::canonicalize(&volume.path).unwrap(), Path::new("/"));
            assert!(is_browsable_mount(Path::new(&volume.path)));
        }
    }
}
