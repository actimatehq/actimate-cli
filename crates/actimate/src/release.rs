//! The programs of a release and their checksums.

use std::env::consts::{ARCH, OS};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const CHECKSUMS: &str = include_str!("../SHA256SUMS");
const RELEASES: &str = "https://github.com/actimatehq/actimate-cli/releases/download";

#[derive(Debug, PartialEq)]
pub struct Program {
    pub version: &'static str,
    pub file: &'static str,
    /// In lower-case hexadecimal digits.
    pub sha256: &'static str,
}

impl Program {
    pub fn url(&self) -> String {
        format!("{RELEASES}/v{}/{}", self.version, self.file)
    }
}

pub fn for_this_system() -> Result<Program, String> {
    let is_other_libc = OS == "linux" && !cfg!(target_env = "gnu");
    find(OS, ARCH, is_other_libc)
}

fn find(os: &str, arch: &str, is_other_libc: bool) -> Result<Program, String> {
    let file = match (os, arch) {
        ("macos", "aarch64") => "actimate-darwin-arm64",
        ("macos", "x86_64") => "actimate-darwin-x64",
        ("linux", "aarch64") => "actimate-linux-arm64",
        ("linux", "x86_64") => "actimate-linux-x64",
        ("windows", "x86_64") => "actimate-windows-x64.exe",
        _ => return Err(format!("there is no build for {os} on {arch}")),
    };
    if is_other_libc {
        return Err("the Linux builds require glibc; musl is not supported".to_owned());
    }
    let sha256 = checksum(CHECKSUMS, file)
        .ok_or_else(|| format!("this version has no valid checksum for {file}"))?;
    Ok(Program {
        version: VERSION,
        file,
        sha256,
    })
}

fn checksum(list: &'static str, file: &str) -> Option<&'static str> {
    let mut lines = list.lines().filter_map(|line| line.split_once("  "));
    let (sha256, _) = lines.find(|(_, name)| *name == file)?;
    let is_digit = |byte: u8| matches!(byte, b'0'..=b'9' | b'a'..=b'f');
    (sha256.len() == 64 && sha256.bytes().all(is_digit)).then_some(sha256)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SYSTEMS: [(&str, &str, &str); 5] = [
        ("macos", "aarch64", "actimate-darwin-arm64"),
        ("macos", "x86_64", "actimate-darwin-x64"),
        ("linux", "aarch64", "actimate-linux-arm64"),
        ("linux", "x86_64", "actimate-linux-x64"),
        ("windows", "x86_64", "actimate-windows-x64.exe"),
    ];

    #[test]
    fn every_supported_system_has_its_own_program_and_checksum() {
        let mut checksums = Vec::new();
        for (os, arch, file) in SYSTEMS {
            let program = find(os, arch, false).unwrap();
            assert_eq!(program.file, file);
            let start = "https://github.com/actimatehq/actimate-cli/releases/download";
            assert_eq!(program.url(), format!("{start}/v{VERSION}/{file}"));
            checksums.push(program.sha256);
        }
        checksums.sort_unstable();
        checksums.dedup();
        assert_eq!(checksums.len(), SYSTEMS.len());
        assert_eq!(CHECKSUMS.lines().count(), SYSTEMS.len());
    }

    #[test]
    fn other_systems_are_refused_before_anything_is_downloaded() {
        for (os, arch) in [
            ("freebsd", "x86_64"),
            ("linux", "x86"),
            ("windows", "aarch64"),
        ] {
            let expected = format!("there is no build for {os} on {arch}");
            assert_eq!(find(os, arch, false), Err(expected));
        }
        let expected = "the Linux builds require glibc; musl is not supported";
        assert_eq!(find("linux", "x86_64", true), Err(expected.to_owned()));
    }

    /// A damaged list must not lead to a program that is not checked.
    #[test]
    fn only_a_complete_checksum_counts() {
        const DIGITS: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let list = |line: &str| -> &'static str { Box::leak(line.to_owned().into_boxed_str()) };
        let good = list(&format!("{DIGITS}  other\n{DIGITS}  program\n"));
        assert_eq!(checksum(good, "program"), Some(DIGITS));
        for line in [
            String::new(),
            format!("{DIGITS}  program2\n"),
            format!("{}  program\n", &DIGITS[1..]),
            format!("{}  program\n", DIGITS.to_uppercase()),
            format!("{}g  program\n", &DIGITS[1..]),
            "  program\n".to_owned(),
        ] {
            assert_eq!(checksum(list(&line), "program"), None, "{line}");
        }
    }
}
