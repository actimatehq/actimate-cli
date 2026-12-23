// Prints the machines that have to install and run the packages before a release.
//
// These are always all five systems, with one exception. When every file for macOS
// is byte for byte listed in macos-checks.sha256, it has already passed on both
// macOS machines, and the check is not repeated. The list exists because GitHub has
// had no free macOS machine for this repository. Any other file needs the Macs again.
//
// Usage: node scripts/smoke-runners.ts <folder with npm/ and wheels/>

import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { RELEASE_PLATFORMS, RELEASE_VERSION, REPOSITORY_ROOT, tarballName } from './platforms.ts'
import { sha256 } from './release-files.ts'

const MACS = ['macos-15', 'macos-15-intel']
const OTHERS = ['ubuntu-24.04', 'ubuntu-24.04-arm', 'windows-2025']

function crateFiles(root: string, folder = 'crates/actimate'): string[] {
  return readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) => {
    const name = `${folder}/${entry.name}`
    if (name === 'crates/actimate/target') return []
    if (entry.isDirectory()) return crateFiles(root, name)
    if (!entry.isFile()) throw new Error(`${name} is not a regular file`)
    return [name]
  })
}

/** The packages that a Mac installs, and the sources of the crate that it builds. */
export function describeMacFiles(packages: string, root = REPOSITORY_ROOT): string {
  const macs = RELEASE_PLATFORMS.filter(({ platform }) => platform === 'darwin')
  const archives = [
    ...['@actimate/cli', ...macs.map((mac) => mac.packageName)].map((name) => `npm/${tarballName(name)}`),
    ...macs.map((mac) => `wheels/actimate-${RELEASE_VERSION}-py3-none-${mac.wheelTag}.whl`),
  ]
  const line = (folder: string) => (name: string) => `${sha256(readFileSync(join(folder, name)))}  ${name}\n`
  return [...archives.sort().map(line(packages)), ...crateFiles(root).sort().map(line(root))].join('')
}

export function smokeRunners(
  packages: string,
  passed = readFileSync(join(REPOSITORY_ROOT, 'macos-checks.sha256'), 'utf8'),
  root = REPOSITORY_ROOT,
): string[] {
  const alreadyPassed = describeMacFiles(packages, root) === passed.replace(/^#.*\n/gm, '')
  return alreadyPassed ? OTHERS : [...MACS, ...OTHERS]
}

if (import.meta.main) {
  try {
    console.log(`runners=${JSON.stringify(smokeRunners(resolve(process.argv[2] ?? 'dist')))}`)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
