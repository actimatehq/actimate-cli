# Actimate CLI

Work with your [Actimate](https://actimate.io) tasks, habits, notes, goals,
reminders, files and focus sessions from a terminal or a script.

## Install

Use any one of these:

```bash
npm install -g @actimate/cli
uv tool install actimate       # or: pipx install actimate
cargo install actimate
```

Then run:

```bash
actimate --help
```

There are builds for macOS 11 or newer (Apple silicon and Intel), Linux (x64 and
arm64) and Windows (x64). Linux builds require glibc 2.17 or newer; musl-based
distributions are not supported.

- **npm** needs Node.js 20 or newer. The program for your system comes as an
  optional dependency, so leave optional dependencies enabled.
- **PyPI** has one wheel for each system with the program inside.
- **crates.io** has a small launcher. On its first run it downloads the program from
  this project's [GitHub releases](https://github.com/actimatehq/actimate-cli/releases),
  compares it with a checksum built into the launcher, and keeps it in your cache
  folder. Building it needs Rust 1.85 or newer and a C compiler.

## Sign in

```bash
actimate auth login
actimate auth status
```

Login opens your browser. Check the account and approve, and the terminal is signed
in. On a headless machine, use `actimate auth login --device`: it prints a link and a
short code that you can enter on another device.

The CLI keeps your login in Keychain on macOS, Credential Manager on Windows and the
system keyring on Linux. Linux needs `secret-tool` (package `libsecret-tools` on
Debian and Ubuntu) and an unlocked keyring, also for `--device`.

## Commands

Run `actimate --help` for the complete command list. Common command groups are
`auth`, `account`, `task`, `habit`, `note`, `reminder`, `goal`, `pomodoro`,
`file`, and `ops`. The `chat` group is not available to device-token sessions.

When using `ops invoke` for `SharedTaskListController_create`, a nonempty
`memberUserIds` list requires `--confirm`. Creating a list without members
remains a normal write and does not require confirmation.

The CLI emits JSON outside a terminal. Use `--pretty`, `--json`, or
`--format axi` to select an output format explicitly.

## Environment

- `ACTIMATE_API_HOST`: override the public Actimate API origin.
- `ACTIMATE_WEB_HOST`: override the Actimate web origin used for login.
- `ACTIMATE_WORKSPACE_ID`: select a default workspace.
- `ACTIMATE_CONFIG`: select the local configuration path.
- `ACTIMATE_OAUTH_CLIENT_ID`: public client-ID override for legacy sessions.
- `ACTIMATE_TIMEOUT_MS`: set the request timeout in milliseconds as an integer
  from 1 to 300000.
- `ACTIMATE_CLI_BROWSER_COMMAND`: override the command used to open the login
  page. The CLI appends the authorization URL as the final argument.

## License and support

This package is proprietary software. See `LICENSE`; all rights are reserved.
Report problems at support@actimate.io.

This repository has the packages for npm, PyPI and crates.io and the released
programs. [RELEASING.md](https://github.com/actimatehq/actimate-cli/blob/main/RELEASING.md) describes how a version is published.
