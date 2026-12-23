import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { RELEASE_VERSION, REPOSITORY_ROOT } from '../scripts/platforms.ts'
import { describeMacFiles, smokeRunners } from '../scripts/smoke-runners.ts'
import { temporaryFolder } from './helpers.ts'

const ALL = ['macos-15', 'macos-15-intel', 'ubuntu-24.04', 'ubuntu-24.04-arm', 'windows-2025']
const WITHOUT_MACS = ALL.slice(2)
const NAMES = [
  `npm/actimate-cli-${RELEASE_VERSION}.tgz`,
  `npm/actimate-cli-darwin-arm64-${RELEASE_VERSION}.tgz`,
  `npm/actimate-cli-darwin-x64-${RELEASE_VERSION}.tgz`,
  `wheels/actimate-${RELEASE_VERSION}-py3-none-macosx_11_0_arm64.whl`,
  `wheels/actimate-${RELEASE_VERSION}-py3-none-macosx_11_0_x86_64.whl`,
]

function release() {
  const root = temporaryFolder()
  const packages = join(root, 'dist')
  for (const folder of ['npm', 'wheels']) mkdirSync(join(packages, folder), { recursive: true })
  for (const name of NAMES) writeFileSync(join(packages, name), `content of ${name}`)
  cpSync(join(REPOSITORY_ROOT, 'crates/actimate/src'), join(root, 'crates/actimate/src'), { recursive: true })
  return { root, packages, passed: `# comment\n${describeMacFiles(packages, root)}` }
}

it('covers everything that a Mac installs or builds', () => {
  const { root, packages } = release()
  const list = describeMacFiles(packages, root)
  expect(list.match(/^[0-9a-f]{64} {2}\S+$/gm)?.map((line) => line.slice(66))).toEqual([
    ...NAMES,
    'crates/actimate/src/main.rs',
    'crates/actimate/src/release.rs',
    'crates/actimate/src/run.rs',
    'crates/actimate/src/store.rs',
    'crates/actimate/src/store/tests.rs',
  ])
  // Build output is not part of the release.
  mkdirSync(join(root, 'crates/actimate/target'))
  writeFileSync(join(root, 'crates/actimate/target/actimate'), '')
  expect(describeMacFiles(packages, root)).toBe(list)
})

it('repeats the checks on Macs unless exactly these files passed there', () => {
  const same = release()
  expect(smokeRunners(same.packages, same.passed, same.root)).toEqual(WITHOUT_MACS)
  for (const passed of ['', '# comment\n', same.passed.replace(/.*\n$/, ''), `${same.passed}${'0'.repeat(64)}  extra\n`]) {
    expect(smokeRunners(same.packages, passed, same.root)).toEqual(ALL)
  }
  for (const name of [...NAMES.map((file) => `dist/${file}`), 'crates/actimate/src/main.rs', 'crates/actimate/build.rs']) {
    const { root, packages, passed } = release()
    writeFileSync(join(root, name), 'changed')
    expect(smokeRunners(packages, passed, root), name).toEqual(ALL)
  }
})

it('fails for a missing package and for a link in the crate', () => {
  const { root, packages, passed } = release()
  symlinkSync('main.rs', join(root, 'crates/actimate/src/other.rs'))
  expect(() => smokeRunners(packages, passed, root)).toThrow('crates/actimate/src/other.rs is not a regular file')
  rmSync(join(packages, NAMES[0]))
  expect(() => smokeRunners(packages, passed, root)).toThrow('ENOENT')
})

it('the command asks for all machines when the packages are not the committed ones', () => {
  const script = join(REPOSITORY_ROOT, 'scripts/smoke-runners.ts')
  const run = (folder: string) => spawnSync(process.execPath, [script, folder], { encoding: 'utf8' })
  const { status, stderr, stdout } = run(release().packages)
  expect(stderr).toBe('')
  expect(stdout).toBe(`runners=${JSON.stringify(ALL)}\n`)
  expect(status).toBe(0)
  const missing = run(temporaryFolder())
  expect(missing.stdout).toBe('')
  expect(missing.status).toBe(1)
})
