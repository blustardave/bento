//! Writing files safely, and reading paths handed to Bento.
//! Kept apart from main.rs so the code that guards every saved byte can be tested.

use std::io::Write;
use std::path::{Path, PathBuf};

/// Write `bytes` to `path` without ever leaving a half-written file: write a
/// temp file next to it, flush it to disk, then swap it in.
///
/// - A symlink is followed, so the file it points at gets the new contents
///   and the link stays a link.
/// - The temp file gets an unpredictable name and is created only if nothing
///   is there yet, so a planted file or link can't redirect the write.
/// - A read-only file is refused rather than silently replaced.
/// - The original file's permissions are kept. On failure the temp file is removed.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    // The real file behind any symlinks (a new file doesn't exist yet: use the path as given).
    let target = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let existing = std::fs::metadata(&target).ok();
    if let Some(meta) = &existing {
        if meta.permissions().readonly() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "the file is read-only",
            ));
        }
    }
    let (tmp, mut f) = create_temp(&target)?;
    let result = (|| -> std::io::Result<()> {
        f.write_all(bytes)?;
        f.sync_all()?;
        // Keep the original file's permissions (e.g. read-only for others).
        if let Some(meta) = &existing {
            let _ = std::fs::set_permissions(&tmp, meta.permissions());
            // …and on a Mac its Finder details: tags, a hidden extension, a
            // preview icon. They live in extended attributes, which would
            // otherwise stay behind with the old file.
            #[cfg(target_os = "macos")]
            copy_mac_attributes(&target, &tmp);
        }
        std::fs::rename(&tmp, &target)?;
        // Make the rename itself durable on systems that need it.
        #[cfg(unix)]
        if let Some(dir) = target.parent() {
            if let Ok(d) = std::fs::File::open(dir) {
                let _ = d.sync_all();
            }
        }
        Ok(())
    })();
    drop(f);
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// Copy a file's extended attributes and access list to another (macOS `copyfile`).
#[cfg(target_os = "macos")]
fn copy_mac_attributes(from: &Path, to: &Path) {
    use std::ffi::CString;
    use std::os::raw::{c_char, c_int, c_void};
    use std::os::unix::ffi::OsStrExt;
    extern "C" {
        fn copyfile(from: *const c_char, to: *const c_char, state: *mut c_void, flags: u32) -> c_int;
    }
    const COPYFILE_ACL: u32 = 1 << 0;
    const COPYFILE_XATTR: u32 = 1 << 2;
    let (Ok(a), Ok(b)) = (CString::new(from.as_os_str().as_bytes()), CString::new(to.as_os_str().as_bytes())) else { return };
    // SAFETY: both are valid NUL-terminated paths; no copy state is passed.
    unsafe { copyfile(a.as_ptr(), b.as_ptr(), std::ptr::null_mut(), COPYFILE_ACL | COPYFILE_XATTR) };
}

/// A new, empty temp file next to `target`, under a name nobody could have guessed.
fn create_temp(target: &Path) -> std::io::Result<(PathBuf, std::fs::File)> {
    use std::hash::{BuildHasher, Hasher};
    let dir = target
        .parent()
        .filter(|d| !d.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let name = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut last = None;
    for attempt in 0..8u32 {
        let mut h = std::collections::hash_map::RandomState::new().build_hasher();
        h.write_u32(std::process::id());
        h.write_u32(attempt);
        h.write_u128(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0),
        );
        let tmp = dir.join(format!(".{}.{:016x}.bento-tmp", name, h.finish()));
        // create_new never opens an existing file or follows a link.
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
        {
            Ok(f) => return Ok((tmp, f)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => last = Some(e),
            Err(e) => return Err(e),
        }
    }
    Err(last.unwrap_or_else(|| std::io::Error::other("couldn't create a temp file")))
}

/// The files in an argument list (skipping the program and any flags).
/// Relative paths are taken relative to `cwd` (the launching process's
/// folder when a second copy hands its arguments over).
pub fn file_args(argv: Vec<String>, cwd: Option<&str>) -> Vec<String> {
    argv.into_iter()
        .skip(1)
        .filter(|a| !a.starts_with('-'))
        .map(|a| match cwd {
            Some(dir) if Path::new(&a).is_relative() => {
                Path::new(dir).join(&a).to_string_lossy().into_owned()
            }
            _ => a,
        })
        .collect()
}

/// Undo the page's `encodeURIComponent`.
pub fn percent_decode(s: &str) -> Result<String, String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).map_err(|e| e.to_string())?;
            out.push(u8::from_str_radix(hex, 16).map_err(|e| e.to_string())?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fresh, empty folder for one test.
    fn dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("bento-files-{}-{}", std::process::id(), name));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn leftovers(d: &Path) -> Vec<String> {
        std::fs::read_dir(d)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".bento-tmp"))
            .collect()
    }

    #[test]
    fn writes_a_new_file() {
        let d = dir("new");
        let p = d.join("a.csv");
        atomic_write(&p, b"a,b\n1,2\n").unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"a,b\n1,2\n");
        assert!(leftovers(&d).is_empty(), "no temp file left behind");
    }

    #[test]
    fn replaces_an_existing_file_completely() {
        let d = dir("replace");
        let p = d.join("a.csv");
        std::fs::write(&p, b"a much longer original file\n").unwrap();
        atomic_write(&p, b"short\n").unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"short\n");
        assert!(leftovers(&d).is_empty());
    }

    #[test]
    fn writes_every_byte_value() {
        let d = dir("bytes");
        let p = d.join("all.bin");
        let all: Vec<u8> = (0..=255u8).collect();
        atomic_write(&p, &all).unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), all);
    }

    #[test]
    fn handles_non_ascii_paths() {
        let d = dir("names");
        let p = d.join("név és ár 😀.csv");
        atomic_write(&p, b"x").unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"x");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn keeps_the_files_extended_attributes() {
        // Finder tags, a hidden extension and a preview icon live in extended
        // attributes: saving must not drop them.
        let d = dir("xattr");
        let p = d.join("a.bento");
        std::fs::write(&p, b"old").unwrap();
        let ok = std::process::Command::new("xattr").args(["-w", "com.example.bento-test", "kept"]).arg(&p).status().map(|s| s.success()).unwrap_or(false);
        if !ok { return; } // no xattr tool here: nothing to check
        atomic_write(&p, b"new").unwrap();
        let out = std::process::Command::new("xattr").args(["-p", "com.example.bento-test"]).arg(&p).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "kept");
        assert_eq!(std::fs::read(&p).unwrap(), b"new");
    }

    #[cfg(unix)]
    #[test]
    fn keeps_the_original_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let d = dir("perms");
        let p = d.join("a.csv");
        std::fs::write(&p, b"old").unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o640)).unwrap();
        atomic_write(&p, b"new").unwrap();
        assert_eq!(
            std::fs::metadata(&p).unwrap().permissions().mode() & 0o777,
            0o640
        );
    }

    #[test]
    fn a_failed_write_leaves_nothing_behind() {
        let d = dir("fail");
        let p = d.join("missing-folder").join("a.csv");
        assert!(atomic_write(&p, b"x").is_err());
        assert!(!p.exists());
        assert!(leftovers(&d).is_empty());
    }

    #[test]
    fn a_failed_swap_keeps_the_original_and_removes_the_temp_file() {
        // Saving over a folder: the temp file is written, then the rename fails.
        let d = dir("swapfail");
        let p = d.join("a.csv");
        std::fs::create_dir(&p).unwrap();
        std::fs::write(p.join("inside"), b"keep").unwrap();
        assert!(atomic_write(&p, b"x").is_err());
        assert_eq!(std::fs::read(p.join("inside")).unwrap(), b"keep");
        assert!(leftovers(&d).is_empty());
    }

    // AUDIT.md D7: saving through a symlink used to replace the link with a plain file.
    #[cfg(unix)]
    #[test]
    fn saving_through_a_symlink_updates_the_real_file() {
        let d = dir("symlink");
        let real = d.join("real.csv");
        let link = d.join("link.csv");
        std::fs::write(&real, b"old").unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        atomic_write(&link, b"new").unwrap();
        assert!(
            std::fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink(),
            "link is still a link"
        );
        assert_eq!(
            std::fs::read(&real).unwrap(),
            b"new",
            "the real file has the edit"
        );
    }

    // AUDIT.md D7: a planted "<name>.bento-tmp" symlink used to redirect the write.
    #[cfg(unix)]
    #[test]
    fn a_planted_temp_symlink_cannot_redirect_the_save() {
        let d = dir("planted");
        let victim = d.join("victim.txt");
        let p = d.join("a.csv");
        std::fs::write(&victim, b"precious").unwrap();
        std::fs::write(&p, b"old").unwrap();
        std::os::unix::fs::symlink(&victim, d.join("a.csv.bento-tmp")).unwrap();
        atomic_write(&p, b"new").unwrap();
        assert_eq!(
            std::fs::read(&victim).unwrap(),
            b"precious",
            "the file the link points at is untouched"
        );
        assert_eq!(
            std::fs::read(&p).unwrap(),
            b"new",
            "the save itself still works"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_new_file_through_a_folder_symlink_lands_in_the_real_folder() {
        let d = dir("dirlink");
        std::fs::create_dir(d.join("real")).unwrap();
        std::os::unix::fs::symlink(d.join("real"), d.join("link")).unwrap();
        atomic_write(&d.join("link").join("a.csv"), b"x").unwrap();
        assert_eq!(std::fs::read(d.join("real").join("a.csv")).unwrap(), b"x");
        assert!(leftovers(&d.join("real")).is_empty());
    }

    #[test]
    fn a_read_only_file_is_refused_not_replaced() {
        let d = dir("readonly");
        let p = d.join("a.csv");
        std::fs::write(&p, b"old").unwrap();
        let mut perms = std::fs::metadata(&p).unwrap().permissions();
        perms.set_readonly(true);
        std::fs::set_permissions(&p, perms.clone()).unwrap();
        let err = atomic_write(&p, b"new").unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);
        assert_eq!(std::fs::read(&p).unwrap(), b"old");
        assert!(leftovers(&d).is_empty());
        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(false);
        let _ = std::fs::set_permissions(&p, perms);
    }

    #[test]
    fn two_saves_in_a_row_both_work() {
        let d = dir("twice");
        let p = d.join("a.csv");
        atomic_write(&p, b"one").unwrap();
        atomic_write(&p, b"two").unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"two");
        assert!(leftovers(&d).is_empty());
    }

    #[test]
    fn percent_decode_reverses_encode_uri_component() {
        // Pairs of (path, what the page's encodeURIComponent sends).
        let cases = [
            ("/Users/me/data.csv", "%2FUsers%2Fme%2Fdata.csv"),
            (
                "C:\\Users\\me\\My Data.csv",
                "C%3A%5CUsers%5Cme%5CMy%20Data.csv",
            ),
            (
                "/tmp/név és ár.csv",
                "%2Ftmp%2Fn%C3%A9v%20%C3%A9s%20%C3%A1r.csv",
            ),
            ("/tmp/😀.bento", "%2Ftmp%2F%F0%9F%98%80.bento"),
            ("/tmp/100%.csv", "%2Ftmp%2F100%25.csv"),
            ("/tmp/a+b&c=d#e?.csv", "%2Ftmp%2Fa%2Bb%26c%3Dd%23e%3F.csv"),
            ("/tmp/it's (1)!*~.csv", "%2Ftmp%2Fit's%20(1)!*~.csv"),
            ("", ""),
        ];
        for (path, sent) in cases {
            assert_eq!(percent_decode(sent).as_deref(), Ok(path), "decoding {sent}");
        }
    }

    #[test]
    fn percent_decode_rejects_bad_input() {
        assert!(percent_decode("%zz").is_err(), "not hex");
        assert!(percent_decode("%C3").is_err(), "half a UTF-8 character");
    }

    #[test]
    fn file_args_drops_flags_and_resolves_relative_paths() {
        let argv = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let (abs, work) = if cfg!(windows) {
            ("C:\\abs\\b.csv", "C:\\work")
        } else {
            ("/abs/b.csv", "/work")
        };
        assert_eq!(file_args(argv(&["bento"]), None), Vec::<String>::new());
        assert_eq!(
            file_args(argv(&["bento", "--flag", "-psn_0_123", abs]), None),
            vec![abs]
        );
        let got = file_args(argv(&["bento", "rel.csv", abs]), Some(work));
        assert_eq!(got[0], Path::new(work).join("rel.csv").to_string_lossy());
        assert_eq!(got[1], abs, "absolute paths are left alone");
        assert_eq!(
            file_args(argv(&["bento", "rel.csv"]), None),
            vec!["rel.csv"],
            "no folder: left as given"
        );
    }
}
