// Reads the five programs of a release and checks them against SHA256SUMS.
//
// Usage: node scripts/release-files.ts <folder with the programs and SHA256SUMS>

import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { RELEASE_PLATFORMS, REPOSITORY_ROOT } from './platforms.ts'

const COMMITTED_CHECKSUMS = join(REPOSITORY_ROOT, 'crates/actimate/SHA256SUMS')
const RELEASE_FILES = RELEASE_PLATFORMS.map((platform) => platform.releaseFile).sort()

function fail(message: string): never {
  throw new Error(`release files check failed: ${message}`)
}

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function parseChecksums(text: string): Map<string, string> {
  const checksums = new Map<string, string>()
  for (const line of text.trimEnd().split('\n')) {
    const match = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line)
    if (!match) fail(`SHA256SUMS has an invalid line: ${line}`)
    if (checksums.has(match[2])) fail(`SHA256SUMS lists ${match[2]} twice`)
    checksums.set(match[2], match[1])
  }
  const listed = [...checksums.keys()].sort()
  if (JSON.stringify(listed) !== JSON.stringify(RELEASE_FILES)) {
    fail(`SHA256SUMS must list exactly ${RELEASE_FILES.join(', ')}`)
  }
  return checksums
}

/** Returns the content of every program by file name. */
export function readReleaseFiles(
  directory: string,
  committedChecksums = readFileSync(COMMITTED_CHECKSUMS, 'utf8'),
): Map<string, Buffer> {
  const published = readFileSync(join(directory, 'SHA256SUMS'), 'utf8')
  if (published !== committedChecksums) {
    fail('SHA256SUMS differs from crates/actimate/SHA256SUMS')
  }
  const checksums = parseChecksums(published)
  const unexpected = readdirSync(directory).filter(
    (name) => name !== 'SHA256SUMS' && !checksums.has(name),
  )
  if (unexpected.length > 0) fail(`unexpected file ${unexpected.join(', ')}`)
  return new Map(
    [...checksums].map(([name, expected]) => {
      const path = join(directory, name)
      if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) fail(`missing program ${name}`)
      const bytes = readFileSync(path)
      if (sha256(bytes) !== expected) fail(`checksum mismatch for ${name}`)
      return [name, bytes]
    }),
  )
}

if (import.meta.main) {
  try {
    const files = readReleaseFiles(resolve(process.argv[2] ?? 'release-files'))
    console.log(`release files are valid: ${[...files.keys()].join(', ')}`)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
