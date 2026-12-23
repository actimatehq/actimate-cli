use std::cell::Cell;
use std::io::{BufRead, BufReader};
use std::net::TcpListener;
use std::thread;

use super::*;

const CONTENT: &[u8] = b"the program";

fn program_with(content: &[u8]) -> Program {
    Program {
        version: "1.2.3",
        file: "actimate-test",
        sha256: Box::leak(hex(&Sha256::digest(content)).into_boxed_str()),
    }
}

fn never(url: &str) -> Result<Vec<u8>, String> {
    panic!("{url} must not be downloaded")
}

/// The names of all files below a folder.
fn files(folder: &Path) -> Vec<String> {
    let version = folder.join("1.2.3");
    let Ok(entries) = fs::read_dir(version) else {
        return Vec::new();
    };
    let name = |entry: io::Result<fs::DirEntry>| entry.unwrap().file_name();
    let names = entries.map(|entry| name(entry).into_string().unwrap());
    names.collect()
}

#[test]
fn a_checksum_is_written_in_lower_case_digits() {
    let expected = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    assert_eq!(hex(&Sha256::digest(b"abc")), expected);
}

#[test]
fn the_first_run_downloads_the_program_and_later_ones_use_it() {
    let folder = tempfile::tempdir().unwrap();
    let cache = folder.path().join("new/actimate");
    let program = program_with(CONTENT);
    let downloads = Cell::new(0);

    let path = get(&cache, &program, |url| {
        downloads.set(downloads.get() + 1);
        assert_eq!(url, program.url());
        Ok(CONTENT.to_vec())
    });

    let path = path.unwrap();
    assert_eq!(path, cache.join("1.2.3/actimate-test"));
    assert_eq!(fs::read(&path).unwrap(), CONTENT);
    assert_eq!(files(&cache), ["actimate-test"]);
    assert_eq!(get(&cache, &program, never), Ok(path));
    assert_eq!(downloads.get(), 1);
}

#[cfg(unix)]
#[test]
fn only_the_user_can_change_or_start_the_program() {
    use std::os::unix::fs::PermissionsExt;

    let folder = tempfile::tempdir().unwrap();
    let cache = folder.path().join("actimate");
    let path = get(&cache, &program_with(CONTENT), |_| Ok(CONTENT.to_vec())).unwrap();
    for path in [&path, path.parent().unwrap(), &cache] {
        let mode = fs::metadata(path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700, "{}", path.display());
    }
}

#[test]
fn a_download_with_another_checksum_is_never_saved() {
    let folder = tempfile::tempdir().unwrap();
    let program = program_with(CONTENT);
    for wrong in [&b"another program"[..], b"", &CONTENT[1..]] {
        let error = get(folder.path(), &program, |_| Ok(wrong.to_vec())).unwrap_err();
        assert_eq!(error, format!("the checksum of {} is wrong", program.url()));
        assert!(files(folder.path()).is_empty());
    }
}

/// The cache can be damaged, or changed by another program.
#[test]
fn a_changed_program_is_replaced_and_not_run() {
    let folder = tempfile::tempdir().unwrap();
    let program = program_with(CONTENT);
    let path = get(folder.path(), &program, |_| Ok(CONTENT.to_vec())).unwrap();
    for change in [&b"changed"[..], b"", b"the program, longer"] {
        fs::write(&path, change).unwrap();
        let failed = get(folder.path(), &program, |_| Err("offline".to_owned()));
        assert_eq!(failed, Err("offline".to_owned()));
        let again = get(folder.path(), &program, |_| Ok(CONTENT.to_vec()));
        assert_eq!(again.as_ref(), Ok(&path));
        assert_eq!(fs::read(&path).unwrap(), CONTENT);
    }
}

/// Two containers can share the cache and have the same process ID.
#[test]
fn runs_at_the_same_time_do_not_touch_each_other() {
    let folder = tempfile::tempdir().unwrap();
    let program = program_with(CONTENT);
    thread::scope(|scope| {
        for _ in 0..16 {
            scope.spawn(|| {
                let path = get(folder.path(), &program, |_| Ok(CONTENT.to_vec())).unwrap();
                assert_eq!(fs::read(path).unwrap(), CONTENT);
            });
        }
    });
    assert_eq!(files(folder.path()), ["actimate-test"]);
}

#[cfg(unix)]
#[test]
fn a_program_that_cannot_be_started_is_replaced() {
    use std::os::unix::fs::PermissionsExt;

    let folder = tempfile::tempdir().unwrap();
    let program = program_with(CONTENT);
    let path = get(folder.path(), &program, |_| Ok(CONTENT.to_vec())).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
    assert_eq!(
        get(folder.path(), &program, |_| Ok(CONTENT.to_vec())),
        Ok(path.clone())
    );
    assert!(is_executable(&path));
}

#[cfg(unix)]
#[test]
fn a_folder_that_others_can_change_is_closed_first() {
    use std::os::unix::fs::PermissionsExt;

    let folder = tempfile::tempdir().unwrap();
    let cache = folder.path().join("actimate");
    let version = cache.join("1.2.3");
    fs::create_dir_all(&version).unwrap();
    for path in [&cache, &version] {
        fs::set_permissions(path, fs::Permissions::from_mode(0o777)).unwrap();
    }
    get(&cache, &program_with(CONTENT), |_| Ok(CONTENT.to_vec())).unwrap();
    for path in [&cache, &version] {
        let mode = fs::metadata(path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o755, "{}", path.display());
    }
}

/// The system's own folders belong to another user, except when root runs this.
#[cfg(unix)]
#[test]
fn a_folder_of_another_user_is_refused_if_others_can_change_it() {
    if fs::set_permissions("/tmp", fs::metadata("/tmp").unwrap().permissions()).is_ok() {
        return;
    }
    assert!(keep_others_out(Path::new("/tmp")).is_err());
    assert!(keep_others_out(Path::new("/usr")).is_ok());
    let below = tempfile::tempdir_in("/tmp").unwrap();
    assert!(prepare(below.path()).is_err());
}

#[cfg(unix)]
#[test]
fn a_closed_folder_is_only_safe_if_root_or_nobody_can_open_it() {
    use io::ErrorKind::{PermissionDenied, ReadOnlyFilesystem};
    for (mode, owner, problem, is_safe) in [
        (0o755, 0, PermissionDenied, true),
        (0o755, 501, PermissionDenied, false),
        (0o755, 501, ReadOnlyFilesystem, true),
        (0o775, 0, PermissionDenied, false),
        (0o757, 0, ReadOnlyFilesystem, false),
    ] {
        let actual = is_safe_as_it_is(mode, owner, problem);
        assert_eq!(actual, is_safe, "{mode:o} {owner} {problem:?}");
    }
}

/// The folder can have been open to others in the past.
#[cfg(unix)]
#[test]
fn a_program_of_another_user_is_not_ours() {
    for (file, folder, is_ours) in [
        (Some(501), Some(501), true),
        (Some(0), Some(501), true),
        (Some(502), Some(501), false),
        (Some(501), Some(0), false),
        (None, None, false),
    ] {
        assert_eq!(may_own(file, folder), is_ours, "{file:?} {folder:?}");
    }
}

#[test]
fn a_folder_that_cannot_be_used_is_named() {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("file");
    fs::write(&file, "").unwrap();
    let error = get(&file, &program_with(CONTENT), |_| Ok(CONTENT.to_vec())).unwrap_err();
    let path = file.join("1.2.3");
    let start = format!("could not use the folder {}: ", path.display());
    assert!(error.starts_with(&start), "{error}");
}

#[test]
fn the_cache_folder_follows_the_rules_of_the_system() {
    let root = if cfg!(windows) { "C:\\" } else { "/" };
    let at = |path: &str| Path::new(root).join(path);
    let look_up = |set: &'static [(&str, &str)]| {
        folder(move |name| {
            let (_, value) = set.iter().find(|(key, _)| *key == name)?;
            let is_relative = value.starts_with('.');
            let path = if is_relative { value.into() } else { at(value) };
            Some(path.into_os_string())
        })
    };
    let all = look_up(&[
        ("HOME", "home"),
        ("XDG_CACHE_HOME", "cache"),
        ("LOCALAPPDATA", "local"),
    ]);
    let expected = if cfg!(windows) {
        at("local")
    } else if cfg!(target_os = "macos") {
        at("home").join("Library/Caches")
    } else {
        at("cache")
    };
    assert_eq!(all, Ok(expected.join("actimate")));
    if cfg!(all(unix, not(target_os = "macos"))) {
        let expected = at("home/.cache/actimate");
        let relative = look_up(&[("HOME", "home"), ("XDG_CACHE_HOME", "./cache")]);
        assert_eq!(relative.as_ref(), Ok(&expected));
        assert_eq!(look_up(&[("HOME", "home")]), Ok(expected));
    }
    for set in [&[][..], &[("HOME", "."), ("LOCALAPPDATA", ".")]] {
        assert!(look_up(set).unwrap_err().ends_with("find the cache folder"));
    }
}

/// Answers one request and returns its address.
fn serve(answer: Vec<u8>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/program", listener.local_addr().unwrap());
    thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut lines = BufReader::new(stream.try_clone().unwrap()).lines();
        while lines.next().is_some_and(|line| !line.unwrap().is_empty()) {}
        // The other side can stop reading early.
        let _ = stream.write_all(&answer);
    });
    url
}

fn answer(head: &str, body: &[u8]) -> Vec<u8> {
    [format!("HTTP/1.1 {head}\r\n\r\n").as_bytes(), body].concat()
}

#[test]
fn a_download_is_complete_or_fails() {
    let agent = Agent::new_with_defaults();
    let length = CONTENT.len();
    let good = serve(answer(
        &format!("200 OK\r\nContent-Length: {length}"),
        CONTENT,
    ));
    let limit = CONTENT.len() as u64;
    assert_eq!(download(&agent, &good, limit).as_deref(), Ok(CONTENT));
    for bad in [
        answer("404 Not Found\r\nContent-Length: 0", b""),
        answer("500 Error\r\nContent-Length: 0", b""),
        answer("200 OK\r\nContent-Length: 1000", CONTENT),
        answer("200 OK\r\nContent-Length: 12", b"the program!"),
        answer("200 OK\r\nConnection: close", b"the program!"),
        b"nonsense\r\n\r\n".to_vec(),
    ] {
        let url = serve(bad);
        let error = download(&agent, &url, limit).unwrap_err();
        let start = format!("could not download {url}: ");
        assert!(error.starts_with(&start), "{error}");
    }
}

#[test]
fn the_program_is_only_downloaded_over_https() {
    let url = serve(answer("200 OK\r\nContent-Length: 2", b"ok"));
    let error = download(&agent(), &url, MAX_BYTES).unwrap_err();
    assert!(error.contains("https"), "{error}");
}
