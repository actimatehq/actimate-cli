import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { validatePackageManifest } from '../scripts/archive.ts'
import { packageSpecs } from '../scripts/pack-npm.ts'
import {
  RELEASE_PACKAGE_ORDER,
  RELEASE_PLATFORMS,
  RELEASE_VERSION,
  REPOSITORY_ROOT,
  REPOSITORY_URL,
} from '../scripts/platforms.ts'
import { sha256 } from '../scripts/release-files.ts'

type Manifest = Record<string, unknown>

const read = (path: string) => readFileSync(join(REPOSITORY_ROOT, path), 'utf8')
const readJson = (path: string): Manifest => JSON.parse(read(path))
const KEYWORDS = ['actimate', 'productivity', 'tasks', 'habits', 'cli']

it('has exactly these five platforms', () => {
  const platform = (platformName: string, arch: string, name: string, suffix = '') => ({
    platform: platformName,
    arch,
    packageName: `@actimate/cli-${name}`,
    packageDirectory: `npm/cli-${name}`,
    executable: `actimate${suffix}`,
    releaseFile: `actimate-${name}${suffix}`,
  })
  const linux = { libc: 'glibc' }
  expect(RELEASE_PLATFORMS).toEqual([
    { ...platform('darwin', 'arm64', 'darwin-arm64'), wheelTag: 'macosx_11_0_arm64' },
    { ...platform('darwin', 'x64', 'darwin-x64'), wheelTag: 'macosx_11_0_x86_64' },
    { ...platform('linux', 'x64', 'linux-x64'), ...linux, wheelTag: 'manylinux_2_17_x86_64.manylinux2014_x86_64' },
    { ...platform('linux', 'arm64', 'linux-arm64'), ...linux, wheelTag: 'manylinux_2_17_aarch64.manylinux2014_aarch64' },
    { ...platform('win32', 'x64', 'windows-x64', '.exe'), wheelTag: 'win_amd64' },
  ])
  expect(RELEASE_VERSION).toMatch(/^0\.\d+\.\d+$/)
  expect(RELEASE_PACKAGE_ORDER).toHaveLength(6)
  expect(RELEASE_PACKAGE_ORDER.at(-1)).toBe('@actimate/cli')
})

it('keeps every npm manifest private, aligned, proprietary and limited to its files', () => {
  const common = { version: RELEASE_VERSION, private: true, license: 'SEE LICENSE IN LICENSE', keywords: KEYWORDS }
  const repository = (directory: string) => ({ type: 'git', url: REPOSITORY_URL, directory })
  const main = readJson('npm/cli/package.json')
  expect(main).toMatchObject({
    ...common,
    name: '@actimate/cli',
    repository: repository('npm/cli'),
    bin: { actimate: './bin/actimate.cjs' },
    files: ['bin/actimate.cjs', 'README.md', 'LICENSE'],
    engines: { node: '>=20' },
  })
  expect(main.optionalDependencies).toEqual(
    Object.fromEntries(RELEASE_PLATFORMS.map(({ packageName }) => [packageName, RELEASE_VERSION])),
  )
  const manifests = [main]
  for (const target of RELEASE_PLATFORMS) {
    const manifest = readJson(`${target.packageDirectory}/package.json`)
    expect(manifest).toMatchObject({
      ...common,
      name: target.packageName,
      repository: repository(target.packageDirectory),
      os: [target.platform],
      cpu: [target.arch],
      files: [`bin/${target.executable}`, 'README.md', 'LICENSE'],
    })
    expect(manifest.libc).toEqual(target.platform === 'linux' ? ['glibc'] : undefined)
    expect(manifest.optionalDependencies).toBeUndefined()
    manifests.push(manifest)
  }
  for (const manifest of manifests) {
    expect(String(manifest.description).length).toBeGreaterThan(20)
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'scripts']) {
      expect(manifest[field]).toBeUndefined()
    }
  }
})

it('never installs a platform package together with this repository', () => {
  const root = readJson('package.json')
  expect(root.workspaces).toBeUndefined()
  expect(root.private).toBe(true)
  expect(JSON.stringify(root)).not.toContain('@actimate/')
  expect(read('package-lock.json')).not.toContain('@actimate/')
  const names = readdirSync(join(REPOSITORY_ROOT, 'npm')).sort()
  expect(names.map((name) => `npm/${name}`)).toEqual(
    packageSpecs().map((spec) => spec.packageDirectory).sort(),
  )
  for (const name of names) expect(read(`npm/${name}/package.json`)).not.toContain('workspace:')
})

it('has the same version, license and repository in every registry', () => {
  const crate = read('crates/actimate/Cargo.toml')
  const lock = read('crates/actimate/Cargo.lock')
  expect(crate).toContain(`name = "actimate"\nversion = "${RELEASE_VERSION}"\n`)
  expect(lock).toContain(`name = "actimate"\nversion = "${RELEASE_VERSION}"\n`)
  expect(crate).toContain('license-file = "../../LICENSE"')
  expect(crate).toContain('readme = "../../README.md"')
  expect(crate).toContain(`repository = "${REPOSITORY_URL.slice('git+'.length, -'.git'.length)}"`)
  expect(readJson('package.json').version).toBe(RELEASE_VERSION)
})

it('ships the proprietary license and a complete README', () => {
  const license = read('LICENSE')
  expect(license).toContain('Copyright (c) 2025 ActimateAI LLC. All rights reserved.')
  expect(license).toContain(
    'Unauthorized reproduction, distribution, or use of this Software, in whole or in\npart, is strictly prohibited',
  )
  expect(license).not.toMatch(/[ \t]+$/m)
  // The full text, so that no word of it changes unnoticed.
  expect(sha256(Buffer.from(license))).toBe('d7dd5d162c2cbd278f1d3ff33edb26d3fe111951d60d2e8ae8801fa8d6a806b3')
  const readme = read('README.md')
  for (const text of [
    'npm install -g @actimate/cli',
    'uv tool install actimate',
    'cargo install actimate',
    'actimate auth login',
    'ACTIMATE_API_HOST',
    '`ACTIMATE_TIMEOUT_MS`',
    '`ACTIMATE_CLI_BROWSER_COMMAND`',
    'appends the authorization URL as the final argument',
    'Linux builds require glibc',
    'proprietary',
    'support@actimate.io',
    '## Commands',
    '## Environment',
  ]) {
    expect(readme).toContain(text)
  }
  expect(readme).not.toMatch(/insecure|ACTIMATE_TOKEN|--token/i)
  expect(readme.toLowerCase()).toContain('headless')
  expect(readme).toMatch(/integer\s+from 1 to 300000/)
})

const [mainSpec, , , linuxSpec] = packageSpecs()
const mainManifest = readJson('npm/cli/package.json')
const linuxManifest = readJson('npm/cli-linux-x64/package.json')

it('rejects a manifest that differs from the release in any way', () => {
  const main = (change: Manifest) => () =>
    validatePackageManifest({ ...mainManifest, ...change }, mainSpec.expectedManifest)
  const linux = (change: Manifest) => () =>
    validatePackageManifest({ ...linuxManifest, ...change }, linuxSpec.expectedManifest)
  expect(main({})).not.toThrow()
  expect(linux({})).not.toThrow()
  expect(main({ scripts: { test: 'vitest', typecheck: 'tsc' } })).not.toThrow()
  for (const lifecycle of [
    'preinstall',
    'install',
    'postinstall',
    'prepublish',
    'prepack',
    'prepare',
    'postpack',
    'prepublishOnly',
  ]) {
    expect(linux({ scripts: { [lifecycle]: 'node x.js' } })).toThrow(
      `package manifest forbids npm lifecycle script ${lifecycle}`,
    )
  }
  const optional = { ...(mainManifest.optionalDependencies as object), '@actimate/cli-linux-x64': '0.0.1' }
  expect(main({ optionalDependencies: optional })).toThrow('optionalDependencies does not match')
  expect(linux({ dependencies: { hidden: 'workspace:*' } })).toThrow('workspace specifier')
  for (const field of [
    'dependencies',
    'optionalDependencies',
    'peerDependencies',
    'bundledDependencies',
    'bundleDependencies',
  ]) {
    expect(linux({ [field]: { hidden: '1.0.0' } })).toThrow(`package manifest ${field} must be absent`)
    expect(linux({ [field]: {} })).toThrow(`package manifest ${field} must be absent`)
  }
  for (const [change, message] of [
    [{ name: '@actimate/other' }, 'name does not match'],
    [{ version: '0.0.1' }, 'version does not match'],
    [{ files: ['bin/actimate'] }, 'files does not match'],
    [{ os: ['darwin'] }, 'os does not match'],
    [{ cpu: ['arm64'] }, 'cpu does not match'],
    [{ libc: undefined }, 'libc does not match'],
    [{ license: 'MIT' }, 'license must be'],
    [{ description: ' ' }, 'description is required'],
    [{ keywords: [] }, 'keywords are required'],
    [{ repository: { type: 'git', url: 'https://github.com/x/y', directory: 'x' } }, 'repository metadata'],
    [{ scripts: 'x' }, 'scripts must be an object'],
  ] as Array<[Manifest, string]>) {
    expect(linux(change), message).toThrow(message)
  }
})

it('accepts a public manifest only where one is expected', () => {
  const check = (isPrivate: unknown, privacy?: 'private' | 'publishable') => () =>
    validatePackageManifest({ ...linuxManifest, private: isPrivate }, linuxSpec.expectedManifest, privacy)
  expect(check(true)).not.toThrow()
  expect(check(true, 'private')).not.toThrow()
  expect(check(false, 'publishable')).not.toThrow()
  expect(check(false)).toThrow('private must be true in private mode')
  expect(check(undefined)).toThrow('private must be true in private mode')
  expect(check(true, 'publishable')).toThrow('private must be false in publishable mode')
  expect(check(undefined, 'publishable')).toThrow('private must be false in publishable mode')
})

it('rejects every other command than actimate', () => {
  for (const bin of [
    undefined,
    {},
    './bin/actimate.cjs',
    { actimate: './dist/index.js' },
    { actimate: './bin/other.cjs' },
    { actimate: './bin/actimate.cjs', other: './bin/actimate.cjs' },
  ]) {
    expect(() =>
      validatePackageManifest({ ...mainManifest, bin }, mainSpec.expectedManifest),
    ).toThrow('package manifest bin does not match release contract')
  }
})
