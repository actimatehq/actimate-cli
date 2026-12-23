// Installs the packages with the real programs of a release and runs them.

import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { beforeAll, expect, it } from 'vitest'
import { packageSpecs, packRelease } from '../../scripts/pack-npm.ts'
import { RELEASE_PLATFORMS, RELEASE_VERSION, REPOSITORY_ROOT, tarballName } from '../../scripts/platforms.ts'
import { readReleaseFiles } from '../../scripts/release-files.ts'
import { temporaryFolder } from '../helpers.ts'

const RELEASE = join(REPOSITORY_ROOT, 'release-files')
const CRATE = join(REPOSITORY_ROOT, 'crates/actimate')
const VERSION = { ok: true, command: 'version', data: { version: RELEASE_VERSION } }
const target = RELEASE_PLATFORMS.find(
  ({ platform, arch }) => platform === process.platform && arch === process.arch,
)
if (!target) throw new Error(`no program for ${process.platform}-${process.arch}`)

/** Downloaded files are not executable, so a test that starts one needs a copy. */
function copyProgram(folder: string): string {
  const program = join(folder, target?.releaseFile ?? '')
  cpSync(join(RELEASE, target?.releaseFile ?? ''), program)
  chmodSync(program, 0o755)
  return program
}

/** Never uses the login or the settings of the person who runs the tests. */
function environment(folder: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: folder,
    ACTIMATE_CONFIG: join(folder, 'config.json'),
    ACTIMATE_INSECURE_STORAGE: '1',
    npm_config_cache: join(folder, 'npm-cache'),
    npm_config_offline: 'true',
    npm_config_update_notifier: 'false',
  }
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
  return spawnSync(command, args, { encoding: 'utf8', env, cwd })
}

function expectVersion(command: string, args: string[], env: NodeJS.ProcessEnv): void {
  const { status, stderr, stdout } = run(command, [...args, '--version', '--json'], env)
  expect({ status, stderr }).toEqual({ status: 0, stderr: '' })
  expect(JSON.parse(stdout)).toEqual(VERSION)
}

/** Packs the npm packages and installs the ones for this system. */
function installNpm(folder: string) {
  const output = join(folder, 'packages')
  packRelease(RELEASE, output)
  const project = join(folder, 'project')
  mkdirSync(project)
  writeFileSync(join(project, 'package.json'), '{"name":"test","private":true}')
  const archives = ['@actimate/cli', target?.packageName ?? ''].map((name) => join(output, tarballName(name)))
  const env = environment(folder)
  const { status, stderr } = run('npm', ['install', '--no-audit', '--no-fund', ...archives], env, project)
  expect(stderr).toBe('')
  expect(status).toBe(0)
  return { actimate: join(project, 'node_modules/.bin/actimate'), env, output, project }
}

beforeAll(() => {
  const { status, stderr } = spawnSync(
    'cargo',
    ['build', '--quiet', '--locked', '--manifest-path', join(CRATE, 'Cargo.toml')],
    { encoding: 'utf8' },
  )
  if (status !== 0) throw new Error(stderr)
}, 600_000)

it('the programs of all five systems pass every check of the npm packages', () => {
  const evidence = packRelease(RELEASE, join(temporaryFolder(), 'packages'))
  expect(evidence.map((item) => item.package)).toEqual(packageSpecs().map((spec) => spec.packageName))
  const programs = readReleaseFiles(RELEASE)
  for (const { packageName, releaseFile, executable } of RELEASE_PLATFORMS) {
    const item = evidence.find((candidate) => candidate.package === packageName)
    expect(item?.scans.binary).toBe('pass')
    expect(item?.files.find((file) => file.path === `bin/${executable}`)?.bytes).toBe(
      programs.get(releaseFile)?.byteLength,
    )
  }
})

it('each program is built for the system that its name says', () => {
  const programs = readReleaseFiles(RELEASE)
  const header = (name: string, from: number, length: number) =>
    programs.get(name)?.subarray(from, from + length).toString('hex')
  // Mach-O magic number and processor; ELF magic number and machine.
  expect(header('actimate-darwin-arm64', 0, 8)).toBe('cffaedfe0c000001')
  expect(header('actimate-darwin-x64', 0, 8)).toBe('cffaedfe07000001')
  for (const [name, machine] of [
    ['actimate-linux-arm64', 'b700'],
    ['actimate-linux-x64', '3e00'],
  ]) {
    expect(header(name, 0, 5)).toBe('7f454c4602')
    expect(header(name, 18, 2)).toBe(machine)
  }
  const windows = programs.get('actimate-windows-x64.exe')
  const start = windows?.readUInt32LE(0x3c) ?? 0
  expect(header('actimate-windows-x64.exe', 0, 2)).toBe('4d5a')
  expect(header('actimate-windows-x64.exe', start, 6)).toBe('504500006486')
})

it('a clean npm install works', () => {
  const { actimate, env, output } = installNpm(temporaryFolder())
  expectVersion(actimate, [], env)
  const smoke = run(process.execPath, [join(output, 'clean-install-smoke.mjs'), output], process.env)
  expect(smoke.stderr).toBe('')
  expect(smoke.status).toBe(0)
})

it('the installed command passes on the exit code and both outputs', () => {
  const folder = temporaryFolder()
  const { actimate, env } = installNpm(folder)
  const failed = run(actimate, ['task', 'unknown-command'], env)
  expect(failed.status).not.toBe(0)
  const direct = run(copyProgram(folder), ['task', 'unknown-command'], env)
  expect([failed.status, failed.stdout, failed.stderr]).toEqual([direct.status, direct.stdout, direct.stderr])
})

it('Ctrl-C ends the launcher and the program', async () => {
  const { actimate, env } = installNpm(temporaryFolder())
  // This server never answers, so the program waits until it is stopped.
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const child = spawn(actimate, ['account', 'status'], {
    env: { ...env, ACTIMATE_API_HOST: host, ACTIMATE_TOKEN: 'test-token' },
    stdio: 'ignore',
  })
  try {
    const [request] = await once(server, 'request')
    const closed = once(request.socket, 'close')
    child.kill('SIGINT')
    expect(await once(child, 'exit')).toEqual([null, 'SIGINT'])
    await closed
  } finally {
    child.kill('SIGKILL')
    server.close()
  }
})

it('a missing platform package is named', () => {
  const { actimate, env, project } = installNpm(temporaryFolder())
  rmSync(join(project, 'node_modules', target.packageName), { recursive: true })
  const { status, stderr, stdout } = run(actimate, ['--version'], env)
  expect(stderr).toBe(
    `actimate: Missing optional package ${target.packageName}. Reinstall @actimate/cli with optional dependencies enabled.\n`,
  )
  expect(stdout).toBe('')
  expect(status).toBe(1)
})

it('the wheel for this system can be installed and runs', () => {
  const folder = temporaryFolder()
  const env = environment(folder)
  const wheels = join(folder, 'wheels')
  const python = join(folder, 'environment/bin/python')
  for (const [command, args] of [
    ['python3', [join(REPOSITORY_ROOT, 'pypi/build_wheels.py'), RELEASE, wheels]],
    ['python3', ['-m', 'venv', join(folder, 'environment')]],
    [python, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-index', '--find-links', wheels, 'actimate']],
  ] as Array<[string, string[]]>) {
    const { status, stderr } = run(command, args, env)
    expect(stderr).toBe('')
    expect(status).toBe(0)
  }
  expect(readdirSync(wheels)).toHaveLength(5)
  expectVersion(join(folder, 'environment/bin/actimate'), [], env)
})

it('the crate runs the program from its folder only while the checksum is right', () => {
  const folder = temporaryFolder()
  const env = environment(folder)
  const parent = process.platform === 'darwin' ? 'Library/Caches' : '.cache'
  const cache = join(folder, parent, 'actimate', RELEASE_VERSION)
  mkdirSync(cache, { recursive: true })
  const program = copyProgram(cache)
  const launcher = join(process.env.CARGO_TARGET_DIR ?? join(CRATE, 'target'), 'debug/actimate')
  expectVersion(launcher, [], env)

  // A changed program is not run. Without a network there is no new copy either.
  const marker = join(folder, 'changed-program-was-run')
  writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\n`)
  const offline = { ...env, HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9' }
  const { status, stderr } = run(launcher, ['--version'], offline)
  expect(stderr).toContain('actimate: could not download https://github.com/actimatehq/actimate-cli/')
  expect(status).toBe(1)
  expect(existsSync(marker)).toBe(false)
})
