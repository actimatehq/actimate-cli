//! Hands over to the downloaded program.

use std::ffi::OsString;
use std::path::Path;
use std::process::{Command, ExitCode};

/// The program takes the place of this one, so signals reach it directly.
#[cfg(unix)]
pub fn run(path: &Path, args: impl Iterator<Item = OsString>) -> Result<ExitCode, String> {
    use std::os::unix::process::CommandExt;

    let error = Command::new(path).args(args).exec();
    Err(format!("could not start {}: {error}", path.display()))
}

/// Ctrl-C reaches both programs. This one waits for the other one to end.
#[cfg(windows)]
pub fn run(path: &Path, args: impl Iterator<Item = OsString>) -> Result<ExitCode, String> {
    let failed =
        |error: &dyn std::fmt::Display| format!("could not start {}: {error}", path.display());
    ctrlc::set_handler(|| ()).map_err(|error| failed(&error))?;
    let status = Command::new(path).args(args).status();
    let status = status.map_err(|error| failed(&error))?;
    // The full number, which `ExitCode` cannot hold.
    std::process::exit(status.code().unwrap_or(1))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_program_that_cannot_start_is_named() {
        let path = Path::new("no-such-folder").join("actimate");
        let error = run(&path, std::iter::empty()).unwrap_err();
        let start = format!("could not start {}: ", path.display());
        assert!(error.starts_with(&start), "{error}");
    }
}
