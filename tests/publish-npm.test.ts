import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { RELEASE_PACKAGE_ORDER, REPOSITORY_ROOT, tarballName } from '../scripts/platforms.ts'
import {
  computeSha512Integrity,
  type NpmResult,
  publishValidatedPackages,
  runNpmCommand,
  runPublishCli,
} from '../scripts/publish-npm.ts'
import { sha256 } from '../scripts/release-files.ts'
import { temporaryFolder } from './helpers.ts'

const VERSION = '0.1.0'
const SCRIPT = join(REPOSITORY_ROOT, 'scripts/publish-npm.ts')
const VIEW = [
  'dist.integrity',
  '--json',
  '--loglevel=silent',
  '--registry',
  'https://registry.npmjs.org/',
  '--prefer-online',
]
const PUBLISH = [
  '--access',
  'public',
  '--workspaces=false',
  '--json',
  '--loglevel=silent',
  '--registry',
  'https://registry.npmjs.org/',
]
const ALLOWED = { ACTIMATE_RELEASE_ALLOW_PUBLISH: '1' }
const FIRST = `${RELEASE_PACKAGE_ORDER[0]}@${VERSION}`

function npmError(code: string, status = 1): NpmResult {
  return { status, stdout: JSON.stringify({ error: { code, summary: 'failed' } }), stderr: '' }
}

const notFound = () => npmError('E404')
const done = (value: unknown = ''): NpmResult => ({
  status: 0,
  stdout: value ? `${JSON.stringify(value)}\n` : '',
  stderr: '',
})

/** A folder like the one pack-npm.ts writes. */
function packed() {
  const folder = temporaryFolder()
  const integrity = new Map<string, string>()
  const packages = RELEASE_PACKAGE_ORDER.map((name) => {
    const tarball = tarballName(name, VERSION)
    const content = Buffer.from(`validated archive for ${name}`)
    writeFileSync(join(folder, tarball), content)
    integrity.set(`${name}@${VERSION}`, computeSha512Integrity(content))
    return {
      package: name,
      tarball,
      tarballBytes: content.byteLength,
      tarballSha256: sha256(content),
      files: [],
      scans: {
        rawTar: 'pass',
        members: 'pass',
        extractedContent: 'pass',
        binary: name === '@actimate/cli' ? 'not-applicable' : 'pass',
        manifest: 'pass',
      },
    }
  })
  const evidencePath = join(folder, 'preflight-evidence.json')
  const evidence = {
    schemaVersion: 1,
    releaseVersion: VERSION,
    manifestPrivacy: 'publishable',
    packages: packages.reverse(),
  }
  const writeEvidence = (change: Record<string, unknown> = {}) =>
    writeFileSync(evidencePath, JSON.stringify({ ...evidence, ...change }))
  writeEvidence()
  return { folder, integrity, evidence, writeEvidence }
}

/** An npm registry that lives in a map. */
function fakeRegistry(integrity: ReadonlyMap<string, string>) {
  const published = new Map<string, string>()
  const publishes: string[][] = []
  const references = new Map([...integrity.keys()].map((reference) => {
    const name = reference.slice(0, reference.lastIndexOf('@'))
    return [tarballName(name, VERSION), reference]
  }))
  const referenceOf = (args: readonly string[]) =>
    references.get(args[1].slice(args[1].lastIndexOf('/') + 1)) ?? ''
  const runNpm = (args: readonly string[]): NpmResult => {
    if (args[0] === 'view') {
      expect(args.slice(2)).toEqual(VIEW)
      return published.has(args[1]) ? done(published.get(args[1])) : notFound()
    }
    expect(args[0]).toBe('publish')
    expect(args.slice(2)).toEqual(PUBLISH)
    publishes.push([...args])
    published.set(referenceOf(args), integrity.get(referenceOf(args)) ?? '')
    return done()
  }
  return { published, publishes, referenceOf, runNpm }
}

/** npm stand-in: `view` gets one answer and `publish` another. */
function answers(view: (reference: string) => NpmResult, publish: () => NpmResult = done) {
  return vi.fn((args: readonly string[]) => (args[0] === 'view' ? view(args[1]) : publish()))
}

function publishes(runNpm: ReturnType<typeof answers>) {
  return runNpm.mock.calls.map(([args]) => args).filter((args) => args[0] === 'publish')
}

it('the publish command refuses to start without permission or packages', () => {
  const run = (args: string[], env: NodeJS.ProcessEnv) => {
    const { ACTIMATE_RELEASE_ALLOW_PUBLISH: _, ...rest } = process.env
    return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...rest, ...env } })
  }
  const { folder, integrity } = packed()
  const bin = join(folder, 'bin')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'npm'),
    `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args[0] !== 'view' || args.slice(2).join(' ') !== ${JSON.stringify(VIEW.join(' '))}) process.exit(97)
const integrity = JSON.parse(process.env.TEST_INTEGRITY)[args[1]]
if (!integrity) process.exit(98)
process.stdout.write(JSON.stringify(integrity) + '\\n')
`,
  )
  chmodSync(join(bin, 'npm'), 0o755)
  const env = {
    ...ALLOWED,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
    TEST_INTEGRITY: JSON.stringify(Object.fromEntries(integrity)),
  }

  const forbidden = run(['--artifact-dir', folder], { ...env, ACTIMATE_RELEASE_ALLOW_PUBLISH: 'yes' })
  expect(forbidden.status).toBe(1)
  expect(forbidden.stderr).toContain('explicit workflow authorization is required')
  const missing = run([], env)
  expect(missing.status).toBe(1)
  expect(missing.stderr).toContain('--artifact-dir is required')
  const empty = run(['--artifact-dir', bin], env)
  expect(empty.status).toBe(1)
  expect(empty.stderr).toContain('preflight evidence is missing or invalid')

  const success = run([`--artifact-dir=${folder}`], env)
  expect(success.stderr).toBe('')
  expect(success.stdout).toContain('published=0 skipped=6')
  expect(success.status).toBe(0)
})

it('the publish command reports every result and needs the permission each time', async () => {
  const output: string[] = []
  const errors: string[] = []
  const publish = vi.fn(async () => ({ published: 6, skipped: 0 }))
  const options = {
    env: ALLOWED,
    writeOutput: (line: string) => void output.push(line),
    writeError: (line: string) => void errors.push(line),
  }
  for (const env of [{}, { ACTIMATE_RELEASE_ALLOW_PUBLISH: 'true' }]) {
    expect(await runPublishCli(['--artifact-dir', '/unused'], { ...options, env, publish })).toBe(1)
    expect(errors.pop()).toContain('explicit workflow authorization is required')
  }
  expect(publish).not.toHaveBeenCalled()

  expect(await runPublishCli(['--artifact-dir', '/unused'], { ...options, publish })).toBe(0)
  expect(publish).toHaveBeenCalledTimes(1)
  expect(output.pop()).toContain('published=6 skipped=0')

  publish.mockRejectedValueOnce(new Error('injected failure'))
  expect(await runPublishCli(['--artifact-dir', '/unused'], { ...options, publish })).toBe(1)
  expect(errors.pop()).toContain('injected failure')

  expect(await runPublishCli([], options)).toBe(1)
  expect(errors.pop()).toContain('--artifact-dir is required')
  expect(await runPublishCli(['--artifact-dir', temporaryFolder()], { ...options, runNpm: notFound })).toBe(1)
  expect(errors.pop()).toContain('preflight evidence is missing or invalid')

  const { folder, integrity } = packed()
  const runNpm = (args: readonly string[]) => done(integrity.get(args[1]))
  expect(await runPublishCli([`--artifact-dir=${folder}`], { ...options, runNpm })).toBe(0)
  expect(output.pop()).toContain('published=0 skipped=6')
  expect(errors).toEqual([])
})

it('npm runs outside the repository and never without an answer', () => {
  const spawn = vi.fn(() => ({ status: 0, stdout: null, stderr: null }))
  const result = runNpmCommand(['view', 'x'], spawn as never)
  expect(result).toEqual({ status: 0, stdout: '', stderr: '' })
  expect(spawn).toHaveBeenCalledWith('npm', ['view', 'x'], expect.objectContaining({ cwd: tmpdir() }))
})

it('publishes the platforms first, survives a failure and resumes with the main package last', async () => {
  const { folder, integrity } = packed()
  const registry = fakeRegistry(integrity)
  let failing = `${RELEASE_PACKAGE_ORDER[1]}@${VERSION}`
  const runNpm = (args: readonly string[]) =>
    args[0] === 'publish' && registry.referenceOf(args) === failing
      ? npmError('E500')
      : registry.runNpm(args)

  await expect(publishValidatedPackages(folder, { runNpm })).rejects.toThrow(
    `npm publish failed for ${failing}`,
  )
  expect([...registry.published.keys()]).toEqual([FIRST])

  failing = ''
  expect(await publishValidatedPackages(folder, { runNpm })).toEqual({ published: 5, skipped: 1 })
  const all = RELEASE_PACKAGE_ORDER.map((name) => `${name}@${VERSION}`)
  expect([...registry.published.keys()]).toEqual(all)
  expect(all.at(-1)).toBe(`@actimate/cli@${VERSION}`)
})

it('publishes each archive once by its full path and waits until the registry shows it', async () => {
  const { folder, integrity } = packed()
  const registry = fakeRegistry(integrity)
  let hiddenReads = 30
  const runNpm = (args: readonly string[]) => {
    if (args[0] === 'view' && registry.published.has(args[1]) && hiddenReads > 0) {
      hiddenReads -= 1
      return notFound()
    }
    return registry.runNpm(args)
  }
  expect(await publishValidatedPackages(folder, { runNpm, delayMs: 0 })).toEqual({
    published: 6,
    skipped: 0,
  })
  expect(hiddenReads).toBe(0)
  expect(registry.publishes.map((args) => args[1])).toEqual(
    RELEASE_PACKAGE_ORDER.map((name) => join(folder, tarballName(name, VERSION))),
  )
})

it('fails when the registry shows other content than was published', async () => {
  const { folder } = packed()
  let isPublished = false
  const runNpm = answers(
    () => (isPublished ? done('sha512-wrong') : notFound()),
    () => {
      isPublished = true
      return done()
    },
  )
  await expect(publishValidatedPackages(folder, { runNpm, delayMs: 0 })).rejects.toThrow(
    `registry integrity mismatch for ${FIRST}`,
  )
  expect(publishes(runNpm)).toHaveLength(1)
})

it('does not count a package as published while the registry does not show it', async () => {
  const { folder } = packed()
  const runNpm = answers(notFound)
  await expect(
    publishValidatedPackages(folder, { runNpm, retries: 1, delayMs: 0 }),
  ).rejects.toThrow('published package is not visible in the public registry')
  expect(publishes(runNpm)).toHaveLength(1)
  const views = runNpm.mock.calls.map(([args]) => args).filter((args) => args[0] === 'view')
  expect(views.map((args) => args[1])).toEqual([
    ...RELEASE_PACKAGE_ORDER.map((name) => `${name}@${VERSION}`),
    FIRST,
    FIRST,
  ])
})

it('reports only known npm error codes', async () => {
  const { folder } = packed()
  const failure = async (code: string) => {
    const { stdout: report } = npmError(code)
    // npm writes its report to either stream.
    const messages = [
      { status: 1, stdout: report, stderr: '' },
      { status: 1, stdout: '', stderr: report },
    ].map((answer) => {
      const runNpm = answers(notFound, () => answer)
      return publishValidatedPackages(folder, { runNpm }).catch((error: Error) => error.message)
    })
    const [first, second] = await Promise.all(messages)
    expect(second).toBe(first)
    return first
  }
  const message = `npm release publish failed: npm publish failed for ${FIRST}`
  expect(await failure('EUNSAFE_SECRET')).toBe(message)
  expect(await failure('E401')).toBe(`${message} (E401)`)
})

it('stops before publishing when a version exists with other content', async () => {
  const { folder } = packed()
  const runNpm = answers(() => done('sha512-wrong'))
  await expect(publishValidatedPackages(folder, { runNpm })).rejects.toThrow(
    'registry integrity mismatch',
  )
  expect(publishes(runNpm)).toEqual([])
})

it('looks at all six packages before it publishes the first one', async () => {
  const { folder } = packed()
  const late = `${RELEASE_PACKAGE_ORDER[4]}@${VERSION}`
  const runNpm = answers((reference) => (reference === late ? done('sha512-wrong') : notFound()))
  await expect(publishValidatedPackages(folder, { runNpm })).rejects.toThrow(
    `registry integrity mismatch for ${late}`,
  )
  expect(publishes(runNpm)).toEqual([])
})

it('believes that a package is missing only after a clear answer', async () => {
  const { folder } = packed()
  const error = (value: object) => JSON.stringify({ error: value })
  const missing = error({ code: 'E404' })
  for (const [stdout, stderr] of [
    ['', ''],
    ['', 'npm ERR! code E404'],
    [error({ code: 'E401' }), ''],
    ['', error({ code: 'ENETUNREACH' })],
    [missing, error({ code: 'E401' })],
    [missing, error({ code: 'ENETUNREACH' })],
    [missing, error({ summary: 'unclear' })],
  ]) {
    const runNpm = answers(() => ({ status: 1, stdout, stderr }))
    await expect(publishValidatedPackages(folder, { runNpm })).rejects.toThrow('npm view failed')
    expect(publishes(runNpm)).toEqual([])
  }
  for (const value of [undefined, 'sha1-old', { integrity: 'sha512-x' }]) {
    const runNpm = answers(() => done(value))
    await expect(publishValidatedPackages(folder, { runNpm })).rejects.toThrow('invalid integrity')
  }
})

it('publishes only the six archives that were checked', async () => {
  const { folder, evidence, writeEvidence } = packed()
  const runNpm = answers(notFound)
  const failure = () =>
    publishValidatedPackages(folder, { runNpm, retries: 0 }).catch((error: Error) => error.message)

  writeFileSync(join(folder, 'extra-0.1.0.tgz'), 'extra')
  expect(await failure()).toContain('exactly six validated tarballs')
  rmSync(join(folder, 'extra-0.1.0.tgz'))

  const [main, ...others] = evidence.packages
  const incomplete = { ...main, scans: { ...main.scans, manifest: 'fail' } }
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ schemaVersion: 2 }, 'preflight evidence schema is invalid'],
    [{ manifestPrivacy: 'private' }, 'publishable preflight evidence is required'],
    [{ releaseVersion: '1.0.0' }, 'release version is invalid'],
    [{ packages: others }, 'exactly six validated tarballs'],
    [{ packages: [incomplete, ...others] }, 'validation evidence is incomplete for @actimate/cli'],
  ]
  for (const [change, message] of cases) {
    writeEvidence(change)
    expect(await failure()).toContain(message)
  }

  writeEvidence()
  const archive = join(folder, tarballName('@actimate/cli', VERSION))
  writeFileSync(archive, `${readFileSync(archive, 'utf8')}!`)
  expect(await failure()).toContain('tarball provenance mismatch for @actimate/cli')
  expect(runNpm).not.toHaveBeenCalled()
})
