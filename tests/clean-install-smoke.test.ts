import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { REPOSITORY_ROOT } from '../scripts/platforms.ts'
import { temporaryFolder } from './helpers.ts'

const SCRIPT = join(REPOSITORY_ROOT, 'scripts/clean-install-smoke.mjs')
const WARNING =
  'WARNING: Token material is stored in the config file because insecure storage was explicitly enabled.\n'
const VERSION = { ok: true, command: 'version', data: { version: '0.1.0' } }
const HELP = {
  ok: true,
  command: 'help',
  data: { groups: [], commands: [], flags: [], notes: [], quickStart: [] },
  help: ['actimate auth login'],
}
const HOME = {
  ok: true,
  command: 'home',
  data: { authenticated: false, nonDefaultHosts: false, commands: [], groups: [] },
  empty: 'Not authenticated.',
  help: ['actimate auth login'],
}

type Answers = { version?: unknown; help?: unknown; home?: unknown; stderr?: string; exit?: number }

function evaluate(name: string, call: string, env: NodeJS.ProcessEnv = {}, print = '') {
  const start = print ? `${print}(JSON.stringify(${name}(${call})))` : `${name}(${call})`
  const code = `import { ${name} } from ${JSON.stringify(pathToFileURL(SCRIPT).href)}; ${start}`
  return spawnSync(process.execPath, ['--input-type=module', '--eval', code], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
}

/** Runs the smoke test with an npm that installs a small stand-in for the CLI. */
function smoke({ version = VERSION, help = HELP, home = HOME, stderr = WARNING, exit = 0 }: Answers = {}) {
  const folder = temporaryFolder()
  const bin = join(folder, 'bin')
  mkdirSync(bin)
  for (const name of ['actimate-cli-0.1.0.tgz', 'actimate-cli-linux-x64-0.1.0.tgz']) {
    writeFileSync(join(folder, name), '')
  }
  const program = `#!/usr/bin/env node
const [command] = process.argv.slice(2)
const answer = { '--version': ${JSON.stringify(version)}, '--help': ${JSON.stringify(help)} }[command]
if (!answer) process.stderr.write(${JSON.stringify(stderr)})
process.stdout.write(JSON.stringify(answer ?? ${JSON.stringify(home)}))
process.exitCode = ${exit}
`
  const npm = `#!/usr/bin/env node
const { chmodSync, mkdirSync, writeFileSync } = require('node:fs')
writeFileSync(${JSON.stringify(join(folder, 'npm-args.json'))}, JSON.stringify(process.argv.slice(2)))
mkdirSync('node_modules/.bin', { recursive: true })
mkdirSync('node_modules/@actimate/cli', { recursive: true })
writeFileSync('node_modules/@actimate/cli/package.json', '{"version":"0.1.0"}')
writeFileSync('node_modules/.bin/actimate', ${JSON.stringify(program)})
chmodSync('node_modules/.bin/actimate', 0o755)
`
  writeFileSync(join(bin, 'npm'), npm)
  chmodSync(join(bin, 'npm'), 0o755)
  const result = evaluate(
    'runCleanInstallSmoke',
    `${JSON.stringify(folder)}, { platform: 'linux', arch: 'x64' }`,
    { PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` },
  )
  return { ...result, folder }
}

it('accepts only the exact answer to --help', () => {
  expect(evaluate('assertHelpEnvelope', JSON.stringify(HELP)).status).toBe(0)
  for (const change of [
    { help: [] },
    { ok: false },
    { command: 'home' },
    { data: { ...HELP.data, notes: undefined } },
    { extra: true },
  ]) {
    const { status, stderr } = evaluate('assertHelpEnvelope', JSON.stringify({ ...HELP, ...change }))
    expect(status).toBe(1)
    expect(stderr).toMatch(/help envelope (keys )?differed from the contract/)
  }
})

it('rejects a system without a package before it looks at files or runs npm', () => {
  const { status, stderr } = evaluate(
    'runCleanInstallSmoke',
    `'/path/that-must-not-be-read', { platform: 'linux', arch: 'riscv64' }`,
  )
  expect(status).toBe(1)
  expect(stderr).toContain('no package for linux/riscv64')
  expect(stderr).not.toContain('ENOENT')
})

it('quotes paths on Windows, but not the bare name npm', () => {
  const line = (command: string, args: string[], platform: string) => {
    const call = [command, args, platform].map((value) => JSON.stringify(value)).join(', ')
    const { stdout } = evaluate('commandLine', call, {}, 'console.log')
    return JSON.parse(stdout)
  }
  expect(line('npm', ['install', 'C:\\a b\\x.tgz'], 'win32')).toEqual({
    file: 'npm',
    args: ['"install"', '"C:\\a b\\x.tgz"'],
    shell: true,
  })
  expect(line('C:\\a b\\actimate', ['--help'], 'win32')).toEqual({
    file: '"C:\\a b\\actimate"',
    args: ['"--help"'],
    shell: true,
  })
  expect(line('npm', ['install', '/a b/x.tgz'], 'linux')).toEqual({
    file: 'npm',
    args: ['install', '/a b/x.tgz'],
    shell: false,
  })
})

it('installs the main package and the one for this system like a user would', () => {
  const { folder, status, stderr, stdout } = smoke()
  expect(stderr).toBe('')
  expect(status).toBe(0)
  expect(JSON.parse(readFileSync(join(folder, 'npm-args.json'), 'utf8'))).toEqual([
    'install',
    '--no-audit',
    '--no-fund',
    join(folder, 'actimate-cli-0.1.0.tgz'),
    join(folder, 'actimate-cli-linux-x64-0.1.0.tgz'),
  ])
  expect(JSON.parse(stdout)).toMatchObject({
    version: '0.1.0',
    packagesInstalled: ['@actimate/cli', '@actimate/cli-linux-x64'],
    commands: ['version', 'help', 'home'],
  })
})

it('requires exactly the warning about insecure storage, and nothing else', () => {
  for (const stderr of ['', WARNING.replace('WARNING:', 'NOTICE:'), `${WARNING}more\n`, WARNING.trimEnd()]) {
    const result = smoke({ stderr })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('actimate --json wrote unexpected stderr')
    expect(result.stdout).toBe('')
  }
})

it('fails when the installed command gives another answer', () => {
  const cases: Array<[Answers, string]> = [
    [{ version: { ...VERSION, data: { version: '0.1.1' } } }, 'version envelope differed'],
    [{ help: { ...HELP, help: [] } }, 'help envelope differed'],
    [{ home: { ...HOME, data: { ...HOME.data, authenticated: true } } }, 'home envelope differed'],
    [{ home: { ...HOME, empty: '' } }, 'home envelope differed'],
    [{ exit: 3 }, 'actimate --version exited 3'],
  ]
  for (const [answers, message] of cases) {
    const { status, stderr } = smoke(answers)
    expect(stderr).toContain(message)
    expect(status).toBe(1)
  }
})
