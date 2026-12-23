//! Keeps the downloaded program in the user's cache folder.

use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::hash::{BuildHasher, Hasher, RandomState};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest, Sha256};
use ureq::Agent;

use crate::release::Program;

pub const MAX_BYTES: u64 = 64 * 1024 * 1024;

/// Where downloaded programs go. `variable` looks up environment variables.
pub fn folder(variable: impl Fn(&str) -> Option<OsString>) -> Result<PathBuf, String> {
    let path = |name: &str| {
        let path = variable(name).map(PathBuf::from);
        path.filter(|path| path.is_absolute())
    };
    let base = if cfg!(windows) {
        path("LOCALAPPDATA")
    } else if cfg!(target_os = "macos") {
        path("HOME").map(|home| home.join("Library/Caches"))
    } else {
        path("XDG_CACHE_HOME").or_else(|| path("HOME").map(|home| home.join(".cache")))
    };
    let name = if cfg!(windows) {
        "LOCALAPPDATA"
    } else {
        "HOME"
    };
    let base = base.ok_or_else(|| format!("{name} must be set to find the cache folder"))?;
    Ok(base.join("actimate"))
}

/// Returns the path of the program. `download` gets it if there is no
/// undamaged copy.
pub fn get(
    folder: &Path,
    program: &Program,
    download: impl FnOnce(&str) -> Result<Vec<u8>, String>,
) -> Result<PathBuf, String> {
    let folder = folder.join(program.version);
    let path = folder.join(program.file);
    prepare(&folder)
        .map_err(|error| format!("could not use the folder {}: {error}", folder.display()))?;
    if is_intact(&path, program) {
        return Ok(path);
    }
    let bytes = download(&program.url())?;
    if hex(&Sha256::digest(&bytes)) != program.sha256 {
        return Err(format!("the checksum of {} is wrong", program.url()));
    }
    save(&folder, &path, &bytes)
        // Another run can have been faster.
        .or_else(|error| is_intact(&path, program).then_some(()).ok_or(error))
        .map_err(|error| format!("could not save {}: {error}", path.display()))?;
    Ok(path)
}

fn is_intact(path: &Path, program: &Program) -> bool {
    fs::read(path).is_ok_and(|bytes| hex(&Sha256::digest(&bytes)) == program.sha256)
        && is_executable(path)
        && is_ours(path)
}

/// Whoever owns the file can still change it, so it has to be the owner of the
/// folder or root.
#[cfg(unix)]
fn is_ours(path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let owner = |path: &Path| fs::metadata(path).map(|entry| entry.uid()).ok();
    let (file, folder) = (owner(path), path.parent().and_then(owner));
    may_own(file, folder)
}

#[cfg(unix)]
fn may_own(file: Option<u32>, folder: Option<u32>) -> bool {
    file.is_some() && (file == Some(0) || file == folder)
}

#[cfg(not(unix))]
fn is_ours(_: &Path) -> bool {
    true
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(path).is_ok_and(|file| file.permissions().mode() & 0o100 != 0)
}

#[cfg(not(unix))]
fn is_executable(_: &Path) -> bool {
    true
}

/// Creates the folder. Nobody else may be able to replace the program between
/// the check and the start.
fn prepare(folder: &Path) -> io::Result<()> {
    create_folder(folder)?;
    #[cfg(unix)]
    for folder in [folder.parent().unwrap_or(folder), folder] {
        keep_others_out(folder)?;
    }
    Ok(())
}

#[cfg(unix)]
fn keep_others_out(folder: &Path) -> io::Result<()> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let now = fs::metadata(folder)?;
    let mode = now.permissions().mode() & 0o7755;
    // Only the owner of a folder can do this.
    fs::set_permissions(folder, fs::Permissions::from_mode(mode)).or_else(|error| {
        let is_safe = is_safe_as_it_is(now.mode(), now.uid(), error.kind());
        is_safe.then_some(()).ok_or(error)
    })
}

/// For a folder that this user cannot change.
#[cfg(unix)]
fn is_safe_as_it_is(mode: u32, owner: u32, problem: io::ErrorKind) -> bool {
    let is_closed = mode & 0o022 == 0;
    is_closed && (owner == 0 || problem == io::ErrorKind::ReadOnlyFilesystem)
}

fn hex(bytes: &[u8]) -> String {
    let digits = bytes.iter().flat_map(|byte| [byte >> 4, byte & 15]);
    digits
        .filter_map(|digit| char::from_digit(digit.into(), 16))
        .collect()
}

/// Never leaves an unfinished file under the final name.
fn save(folder: &Path, path: &Path, bytes: &[u8]) -> io::Result<()> {
    // Two containers can use the same process ID.
    let name = format!(".download-{:x}", RandomState::new().build_hasher().finish());
    let unfinished = folder.join(name);
    let result = write(&unfinished, bytes).and_then(|()| fs::rename(&unfinished, path));
    if result.is_err() {
        let _ = fs::remove_file(&unfinished);
    }
    result
}

fn create_folder(folder: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(folder)
}

fn write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o700);
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

/// Uses HTTPS only, also after a redirect.
pub fn agent() -> Agent {
    let config = Agent::config_builder()
        .https_only(true)
        .timeout_connect(Some(Duration::from_secs(30)))
        .timeout_global(Some(Duration::from_secs(600)));
    config.build().into()
}

pub fn download(agent: &Agent, url: &str, limit: u64) -> Result<Vec<u8>, String> {
    let failed = |reason: String| format!("could not download {url}: {reason}");
    let response = agent.get(url).call();
    let mut response = response.map_err(|error| failed(error.to_string()))?;
    let mut bytes = Vec::new();
    let mut body = response.body_mut().with_config().limit(limit).reader();
    body.read_to_end(&mut bytes)
        .map_err(|error| failed(error.to_string()))?;
    Ok(bytes)
}

#[cfg(test)]
mod tests;
