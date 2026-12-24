# Releasing

A release is one GitHub release with five programs. The `release` workflow puts
those same files on npm, PyPI and crates.io.

| Where | What | Files |
| --- | --- | --- |
| npm | `@actimate/cli`, a small launcher, and one `@actimate/cli-<system>` package for each system | `npm/` |
| PyPI | `actimate`, one wheel for each system with the program inside | `pypi/` |
| crates.io | `actimate`, a launcher that downloads the program and checks it | `crates/actimate/` |

`platforms.json` lists the five systems. Everything else reads that list.

## Publish a version

A published version is permanent. Fix a bad one with the next version.

1. Set the version in `package.json`, in the six `npm/*/package.json` files (also
   in the `optionalDependencies` of `npm/cli`) and in `crates/actimate/Cargo.toml`.
   Run `npm install --package-lock-only` and `cargo check` in `crates/actimate` to
   update the lockfiles. The tests fail if one place is missed.
2. Put the five programs and their `SHA256SUMS` in `release-files/`. Git ignores
   this folder. Copy the checksums to `crates/actimate/SHA256SUMS`, which is
   committed and is part of the crate.

   ```bash
   cd release-files
   shasum -a 256 actimate-* > SHA256SUMS
   cp SHA256SUMS ../crates/actimate/SHA256SUMS
   ```

3. Run `npm ci` and `npm test`. With `release-files/` filled, this also installs and
   runs the packages with the program for your system.
4. Commit, push to `main`, and wait until the `test` workflow is green.
5. Create the GitHub release from that commit with the same six files:

   ```bash
   gh release create v0.3.0 --target main --title "Actimate CLI 0.3.0" release-files/*
   ```

6. Start the workflow with
   `gh workflow run release.yml --ref main --field version=0.3.0`. It stops if the
   version is not the one in `package.json`.

The workflow downloads the files, compares them with the committed checksums, packs
everything, and installs it on all five systems. Only then do the three publish jobs
start. They do not depend on each other and skip what is already published. If one
fails, use "Re-run failed jobs", which keeps the packages of that run. Do the same if
GitHub cancels a macOS job because it had no free machine.

GitHub has had no free macOS machine for this repository so far.
`macos-checks.sha256` lists the files for macOS that have already passed the same
steps on GitHub's macOS machines elsewhere. A release of exactly these files does not
repeat them. Any other file for macOS is checked on both Macs.

## Tokens

| Job | GitHub environment | Access |
| --- | --- | --- |
| `npm` | `npm-publish` | secret `NPM_TOKEN` |
| `pypi` | `pypi-publish` | trusted publishing, no token |
| `crates` | `crates-publish` | secret `CARGO_REGISTRY_TOKEN` |

The environments accept the `main` branch only.

## Work on the packages

You need Node.js 22.18 or newer, Python 3 and Rust 1.85 or newer. `npm test` runs all
tests. To look at the packages of a release:

```bash
mkdir -p dist
npm run pack:npm -- --release-files release-files --output-dir dist/npm
python3 pypi/build_wheels.py release-files dist/wheels
```
