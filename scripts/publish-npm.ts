// Publishes the packed npm packages. It can be run again after a failure: a
// package that is already public with the same content is skipped.
//
// Usage: npm run publish:npm -- --artifact-dir <folder written by pack-npm.ts>

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import type { PackageEvidence } from './pack-npm.ts'
import { RELEASE_PACKAGE_ORDER, tarballName } from './platforms.ts'
import { sha256 } from './release-files.ts'

const REGISTRY = ['--registry', 'https://registry.npmjs.org/']
const REPORTED_ERRORS = new Set(['E401', 'E403', 'E404', 'ENEEDAUTH', 'EOTP', 'EPUBLISHCONFLICT'])

export type NpmResult = { status: number | null; stdout: string; stderr: string }
type RunNpm = (args: readonly string[]) => NpmResult
export type PublishOptions = { runNpm?: RunNpm; retries?: number; delayMs?: number }
type Evidence = {
  schemaVersion?: unknown
  releaseVersion?: unknown
  manifestPrivacy?: unknown
  packages?: PackageEvidence[]
}
type PublishItem = { reference: string; path: string; integrity: string }

function fail(message: string): never {
  throw new Error(`npm release publish failed: ${message}`)
}

export function computeSha512Integrity(bytes: Uint8Array): string {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function errorCode(text: string): unknown {
  const error = (parseJson(text) as { error?: { code?: unknown } } | undefined)?.error
  return error?.code
}

/** Only a clear "not found" counts. Any other answer could hide an existing version. */
function isMissing({ stdout, stderr }: NpmResult): boolean {
  const streams = [stdout, stderr].filter((text) => text.trim())
  return streams.length > 0 && streams.every((text) => errorCode(text) === 'E404')
}

function registryIntegrity(reference: string, runNpm: RunNpm): string | undefined {
  const result = runNpm([
    'view',
    reference,
    'dist.integrity',
    '--json',
    '--loglevel=silent',
    ...REGISTRY,
    '--prefer-online',
  ])
  if (result.status !== 0) {
    if (isMissing(result)) return undefined
    fail(`npm view failed for ${reference}`)
  }
  const integrity = parseJson(result.stdout)
  if (typeof integrity !== 'string' || !integrity.startsWith('sha512-')) {
    fail(`npm view returned invalid integrity for ${reference}`)
  }
  return integrity
}

function publishTarball(item: PublishItem, runNpm: RunNpm): void {
  const result = runNpm([
    'publish',
    item.path,
    '--access',
    'public',
    '--workspaces=false',
    '--json',
    '--loglevel=silent',
    ...REGISTRY,
  ])
  if (result.status === 0) return
  const code = errorCode(result.stderr) ?? errorCode(result.stdout)
  const reported = typeof code === 'string' && REPORTED_ERRORS.has(code) ? ` (${code})` : ''
  fail(`npm publish failed for ${item.reference}${reported}`)
}

async function verifyPublished(item: PublishItem, options: Required<PublishOptions>): Promise<void> {
  for (let attempt = 0; attempt <= options.retries; attempt += 1) {
    const integrity = registryIntegrity(item.reference, options.runNpm)
    if (integrity === item.integrity) return
    if (integrity !== undefined) fail(`registry integrity mismatch for ${item.reference}`)
    if (attempt < options.retries) await sleep(options.delayMs)
  }
  fail(`published package is not visible in the public registry for ${item.reference}`)
}

export function runNpmCommand(args: readonly string[], spawnProcess: typeof spawnSync = spawnSync): NpmResult {
  // Another folder than the repository, so that no manifest or .npmrc from here is used.
  const { status, stdout, stderr } = spawnProcess('npm', args, {
    cwd: tmpdir(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return { status, stdout: stdout ?? '', stderr: stderr ?? '' }
}

function readEvidence(directory: string): { version: string; packages: PackageEvidence[] } {
  let evidence: Evidence
  try {
    evidence = JSON.parse(readFileSync(join(directory, 'preflight-evidence.json'), 'utf8'))
  } catch {
    fail('preflight evidence is missing or invalid')
  }
  if (evidence.schemaVersion !== 1) fail('preflight evidence schema is invalid')
  if (evidence.manifestPrivacy !== 'publishable') fail('publishable preflight evidence is required')
  const version = evidence.releaseVersion
  if (typeof version !== 'string' || !/^0\.\d+\.\d+$/.test(version)) {
    fail('preflight evidence release version is invalid')
  }
  const packages = evidence.packages ?? []
  const names = packages.map((item) => item.package).sort()
  if (JSON.stringify(names) !== JSON.stringify([...RELEASE_PACKAGE_ORDER].sort())) {
    fail('exactly six validated tarballs are required')
  }
  return { version, packages }
}

function assertComplete(name: string, item: PackageEvidence): void {
  const { rawTar, members, extractedContent, binary, manifest } = item.scans ?? {}
  const expectedBinary = name === '@actimate/cli' ? 'not-applicable' : 'pass'
  if (
    [rawTar, members, extractedContent, manifest].some((scan) => scan !== 'pass') ||
    binary !== expectedBinary
  ) {
    fail(`validation evidence is incomplete for ${name}`)
  }
}

function validatedPackages(directory: string): PublishItem[] {
  const { version, packages } = readEvidence(directory)
  const archives = readdirSync(directory).filter((name) => name.endsWith('.tgz'))
  const expected = RELEASE_PACKAGE_ORDER.map((name) => tarballName(name, version))
  if (JSON.stringify(archives.sort()) !== JSON.stringify([...expected].sort())) {
    fail('exactly six validated tarballs are required')
  }
  return RELEASE_PACKAGE_ORDER.map((name) => {
    const item = packages.find((candidate) => candidate.package === name)
    if (item?.tarball !== tarballName(name, version)) {
      fail(`validation evidence is incomplete for ${name}`)
    }
    assertComplete(name, item)
    const path = resolve(directory, item.tarball)
    const bytes = readFileSync(path)
    if (bytes.byteLength !== item.tarballBytes || sha256(bytes) !== item.tarballSha256) {
      fail(`tarball provenance mismatch for ${name}`)
    }
    return { reference: `${name}@${version}`, path, integrity: computeSha512Integrity(bytes) }
  })
}

export async function publishValidatedPackages(
  directory: string,
  options: PublishOptions = {},
): Promise<{ published: number; skipped: number }> {
  // npm scans new versions before they can be read. This allows 30 minutes for each.
  const complete = { runNpm: runNpmCommand, retries: 60, delayMs: 30_000, ...options }
  const packages = validatedPackages(resolve(directory))
  // All six are looked up first, so a conflict stops the release before it starts.
  const missing = packages.filter((item) => {
    const existing = registryIntegrity(item.reference, complete.runNpm)
    if (existing !== undefined && existing !== item.integrity) {
      fail(`registry integrity mismatch for ${item.reference}`)
    }
    return existing === undefined
  })
  for (const item of missing) {
    publishTarball(item, complete.runNpm)
    await verifyPublished(item, complete)
  }
  return { published: missing.length, skipped: packages.length - missing.length }
}

type CliOptions = {
  env?: NodeJS.ProcessEnv
  publish?: typeof publishValidatedPackages
  runNpm?: RunNpm
  writeOutput?: (line: string) => void
  writeError?: (line: string) => void
}

export async function runPublishCli(args: string[], options: CliOptions = {}): Promise<number> {
  const writeOutput = options.writeOutput ?? console.log
  const writeError = options.writeError ?? console.error
  const publish = options.publish ?? publishValidatedPackages
  try {
    if ((options.env ?? process.env).ACTIMATE_RELEASE_ALLOW_PUBLISH !== '1') {
      fail('explicit workflow authorization is required')
    }
    const { values } = parseArgs({ args, options: { 'artifact-dir': { type: 'string' } } })
    if (!values['artifact-dir']) fail('--artifact-dir is required')
    const result = await publish(
      values['artifact-dir'],
      options.runNpm ? { runNpm: options.runNpm } : {},
    )
    writeOutput(`npm release publish complete: published=${result.published} skipped=${result.skipped}`)
    return 0
  } catch (error) {
    writeError(error instanceof Error ? error.message : String(error))
    return 1
  }
}

if (import.meta.main) process.exitCode = await runPublishCli(process.argv.slice(2))
