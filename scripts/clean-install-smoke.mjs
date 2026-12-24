#!/usr/bin/env node
// Installs the packed npm packages into an empty folder and runs the CLI.
// Plain JavaScript without other files, because it also runs where only the
// oldest supported Node.js exists.
//
// Usage: node clean-install-smoke.mjs <folder written by pack-npm.ts>

import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLATFORMS = {
  'darwin-arm64': 'darwin-arm64',
  'darwin-x64': 'darwin-x64',
  'linux-arm64': 'linux-arm64',
  'linux-x64': 'linux-x64',
  'win32-x64': 'windows-x64',
}

function fail(message) {
  throw new Error(`clean-install smoke failed: ${message}`)
}

/**
 * npm and the installed command are .cmd files on Windows, which need a shell.
 * A bare name such as npm must stay without quotes there: with them, npm.cmd
 * looks for its own files in the current folder.
 */
export function commandLine(command, args, platform = process.platform) {
  if (platform !== 'win32') return { file: command, args, shell: false }
  const quote = (value) => `"${value}"`
  const file = /[\\/]/.test(command) ? quote(command) : command
  return { file, args: args.map(quote), shell: true }
}

function run(command, args, options) {
  const line = commandLine(command, args)
  const result = spawnSync(line.file, line.args, {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    shell: line.shell,
  })
  if (result.error) fail(`${options.label} could not start: ${result.error.message}`)
  if (result.status !== 0) {
    fail(`${options.label} exited ${result.status}: ${result.stderr || result.stdout}`)
  }
  if (options.quiet && result.stderr !== '') {
    fail(`${options.label} wrote unexpected stderr`)
  }
  return result.stdout
}

function jsonEnvelope(stdout, label) {
  try {
    return JSON.parse(stdout)
  } catch {
    fail(`${label} did not return one JSON envelope`)
  }
}

function assertExactKeys(value, expected, label) {
  const actual = Object.keys(value ?? {}).sort()
  if (JSON.stringify(actual) !== JSON.stringify([...expected].sort())) {
    fail(`${label} keys differed from the contract`)
  }
}

function hasArrays(value, properties) {
  return properties.every((property) => Array.isArray(value?.[property]))
}

function assertVersionEnvelope(envelope, version) {
  assertExactKeys(envelope, ['ok', 'command', 'data'], 'version envelope')
  if (
    envelope.ok !== true ||
    envelope.command !== 'version' ||
    JSON.stringify(envelope.data) !== JSON.stringify({ version })
  ) {
    fail('version envelope differed from the contract')
  }
}

export function assertHelpEnvelope(envelope) {
  assertExactKeys(envelope, ['ok', 'command', 'data', 'help'], 'help envelope')
  if (
    envelope.ok !== true ||
    envelope.command !== 'help' ||
    !hasArrays(envelope.data, ['groups', 'commands', 'flags', 'notes', 'quickStart']) ||
    !Array.isArray(envelope.help) ||
    !envelope.help.includes('actimate auth login')
  ) {
    fail('help envelope differed from the contract')
  }
}

function assertHomeEnvelope(envelope) {
  assertExactKeys(envelope, ['ok', 'command', 'data', 'empty', 'help'], 'home envelope')
  if (
    envelope.ok !== true ||
    envelope.command !== 'home' ||
    envelope.empty !== 'Not authenticated.' ||
    JSON.stringify(envelope.help) !== JSON.stringify(['actimate auth login']) ||
    envelope.data?.authenticated !== false ||
    envelope.data.nonDefaultHosts !== false ||
    !hasArrays(envelope.data, ['commands', 'groups'])
  ) {
    fail('unauthenticated home envelope differed from the contract')
  }
}

function tarballs(directory, target) {
  const names = readdirSync(directory)
  const find = (pattern, description) => {
    const matches = names.filter((name) => pattern.test(name))
    if (matches.length !== 1) fail(`expected exactly one ${description} tarball`)
    return matches[0]
  }
  const main = find(/^actimate-cli-\d+\.\d+\.\d+\.tgz$/, 'main package')
  const version = /(\d+\.\d+\.\d+)\.tgz$/.exec(main)[1]
  const platform = find(
    new RegExp(`^actimate-cli-${target}-${version.replaceAll('.', '\\.')}\\.tgz$`),
    `${target} package`,
  )
  return { version, paths: [main, platform].map((name) => join(directory, name)) }
}

/**
 * The CLI asks the credential store of the system for a login. A server or
 * container with Linux has none, so this stand-in answers that there is no login.
 */
function writeSecretTool(folder) {
  mkdirSync(folder)
  writeFileSync(join(folder, 'secret-tool'), '#!/bin/sh\nexit 1\n')
  chmodSync(join(folder, 'secret-tool'), 0o755)
}

/** The runtime argument exists for tests. */
export function runCleanInstallSmoke(artifactDirectory, runtime = process) {
  const target = PLATFORMS[`${runtime.platform}-${runtime.arch}`]
  if (!target) fail(`no package for ${runtime.platform}/${runtime.arch}`)
  if (!artifactDirectory) fail('artifact directory is required')
  const { version, paths } = tarballs(resolve(artifactDirectory), target)
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'actimate-clean-install-')))
  try {
    writeFileSync(join(directory, 'package.json'), '{"name":"actimate-clean-install","private":true}\n')
    const env = {
      ...process.env,
      ACTIMATE_CONFIG: join(directory, 'config.json'),
      npm_config_cache: join(directory, 'npm-cache'),
      npm_config_offline: 'true',
      npm_config_update_notifier: 'false',
    }
    if (runtime.platform === 'linux') {
      writeSecretTool(join(directory, 'bin'))
      env.PATH = `${join(directory, 'bin')}${delimiter}${process.env.PATH ?? ''}`
    }
    run('npm', ['install', '--no-audit', '--no-fund', ...paths], {
      cwd: directory,
      env,
      label: 'packed npm install',
    })
    const actimate = join(directory, 'node_modules', '.bin', 'actimate')
    const command = (args) => {
      const label = `actimate ${args.join(' ')}`
      return jsonEnvelope(run(actimate, args, { cwd: directory, env, label, quiet: true }), label)
    }
    assertVersionEnvelope(command(['--version']), version)
    assertHelpEnvelope(command(['--help']))
    assertHomeEnvelope(command(['--json']))
    const installed = JSON.parse(readFileSync(join(directory, 'node_modules/@actimate/cli/package.json')))
    const result = {
      schemaVersion: 1,
      version: installed.version,
      packagesInstalled: ['@actimate/cli', `@actimate/cli-${target}`],
      node: process.version,
      commands: ['version', 'help', 'home'],
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return result
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    runCleanInstallSmoke(process.argv[2])
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
