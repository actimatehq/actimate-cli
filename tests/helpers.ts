import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { onTestFinished } from 'vitest'
import { packageSpecs } from '../scripts/pack-npm.ts'
import { RELEASE_PLATFORMS, REPOSITORY_ROOT } from '../scripts/platforms.ts'

export type TarEntry = {
  name: string
  type: number
  mode?: number
  data?: Uint8Array
  prefix?: string
  padding?: Uint8Array
  mutate?: (header: Uint8Array) => void
}

export const REGULAR = 0x30
export const DIRECTORY = 0x35

/** A new folder that is deleted at the end of the test. */
export function temporaryFolder(): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'actimate-release-test-')))
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }))
  return folder
}

export function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function tarHeader(entry: TarEntry, size: number): Uint8Array {
  const header = new Uint8Array(512)
  const mode = entry.mode ?? (entry.type === DIRECTORY ? 0o755 : 0o644)
  header.set(bytes(entry.name), 0)
  header.set(bytes(`${mode.toString(8).padStart(7, '0')}\0`), 100)
  header.set(bytes(`${size.toString(8).padStart(11, '0')}\0`), 124)
  header[156] = entry.type
  header.set(bytes('ustar\0'), 257)
  header.set(bytes('00'), 263)
  if (entry.prefix) header.set(bytes(entry.prefix), 345)
  entry.mutate?.(header)
  header.fill(0x20, 148, 156)
  const checksum = header.reduce((total, byte) => total + byte, 0)
  header.set(bytes(`${checksum.toString(8).padStart(6, '0')}\0 `), 148)
  return header
}

/** Builds an archive byte by byte, so that it can be wrong in any way. */
export function rawTar(entries: readonly TarEntry[], trailing = new Uint8Array()): Uint8Array {
  const blocks = entries.flatMap((entry) => {
    const data = entry.data ?? new Uint8Array()
    const padded = new Uint8Array(Math.ceil(data.length / 512) * 512)
    padded.set(data)
    if (entry.padding) padded.set(entry.padding, data.length)
    return [tarHeader(entry, data.length), padded]
  })
  return gzipSync(Buffer.concat([...blocks, new Uint8Array(1024), trailing]))
}

/** Stand-ins for the five programs. */
export function fakePrograms(): Map<string, Uint8Array> {
  return new Map(
    RELEASE_PLATFORMS.map(({ releaseFile }) => [releaseFile, bytes(`program ${releaseFile}`)]),
  )
}

/** A copy of everything the npm packages are made of. */
export function copyRepository(): string {
  const root = join(temporaryFolder(), 'repository')
  const manifests = packageSpecs().map((spec) => `${spec.packageDirectory}/package.json`)
  for (const name of [...manifests, 'npm/cli/bin/actimate.cjs', 'README.md', 'LICENSE']) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    cpSync(join(REPOSITORY_ROOT, name), join(root, name))
  }
  return root
}
