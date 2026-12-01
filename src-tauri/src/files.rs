//! Writing files safely, and reading paths handed to Bento.
//! Kept apart from main.rs so the code that guards every saved byte can be tested.

use std::io::Write;
use std::path::Path;

/// Write `bytes` to `path` without ever leaving a half-written file: write a
/// temp file next to it, flush it to disk, then swap it in. The original
/// file's permissions are kept. On failure the temp file is removed.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".bento-tmp");
    let tmp = Path::new(&tmp);
    let result = (|| -> std::io::Result<()> {
        let mut f = std::fs::File::create(tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        // Keep the original file's permissions (e.g. read-only for others).
        if let Ok(meta) = std::fs::metadata(path) {
            let _ = std::fs::set_permissions(tmp, meta.permissions());
        }
        std::fs::rename(tmp, path)?;
        // Make the rename itself durable on systems that need it.
        #[cfg(unix)]
        if let Some(dir) = path.parent() {
            if let Ok(d) = std::fs::File::open(dir) {
                let _ = d.sync_all();
            }
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(tmp);
    }
    result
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
    use std::path::PathBuf;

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

    // AUDIT.md D7: saving through a symlink replaces the link with a plain file,
    // so the real file it points at never gets the edit. Remove #[ignore] when fixed.
    #[cfg(unix)]
    #[test]
    #[ignore = "known bug D7"]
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

    // AUDIT.md D7: a planted "<name>.bento-tmp" symlink makes the save write
    // through it into any file the user can write. Remove #[ignore] when fixed.
    #[cfg(unix)]
    #[test]
    #[ignore = "known bug D7"]
    fn a_planted_temp_symlink_cannot_redirect_the_save() {
        let d = dir("planted");
        let victim = d.join("victim.txt");
        let p = d.join("a.csv");
        std::fs::write(&victim, b"precious").unwrap();
        std::fs::write(&p, b"old").unwrap();
        std::os::unix::fs::symlink(&victim, d.join("a.csv.bento-tmp")).unwrap();
        let _ = atomic_write(&p, b"new");
        assert_eq!(
            std::fs::read(&victim).unwrap(),
            b"precious",
            "the file the link points at is untouched"
        );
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
