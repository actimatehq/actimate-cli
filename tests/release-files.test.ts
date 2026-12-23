import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { REPOSITORY_ROOT } from '../scripts/platforms.ts'
import { parseChecksums, readReleaseFiles, sha256 } from '../scripts/release-files.ts'
import { fakePrograms, temporaryFolder } from './helpers.ts'

function release() {
  const folder = temporaryFolder()
  const programs = fakePrograms()
  const lines = [...programs].map(([name, content]) => {
    writeFileSync(join(folder, name), content)
    return `${sha256(content)}  ${name}\n`
  })
  const checksums = lines.join('')
  writeFileSync(join(folder, 'SHA256SUMS'), checksums)
  return { folder, programs, lines, checksums }
}

it('returns the programs of a release whose checksums are right', () => {
  const { folder, programs, checksums } = release()
  const files = readReleaseFiles(folder, checksums)
  expect([...files].map(([name, content]) => [name, content.toString()])).toEqual(
    [...programs].map(([name, content]) => [name, Buffer.from(content).toString()]),
  )
})

it('rejects a release with a changed, missing or additional file', () => {
  const { folder, programs, checksums } = release()
  const [name] = programs.keys()
  writeFileSync(join(folder, name), 'changed')
  expect(() => readReleaseFiles(folder, checksums)).toThrow(`checksum mismatch for ${name}`)
  rmSync(join(folder, name))
  expect(() => readReleaseFiles(folder, checksums)).toThrow(`missing program ${name}`)
  mkdirSync(join(folder, name))
  expect(() => readReleaseFiles(folder, checksums)).toThrow(`missing program ${name}`)
  writeFileSync(join(folder, 'extra'), '')
  expect(() => readReleaseFiles(folder, checksums)).toThrow('unexpected file extra')
})

it('rejects a release that replaced its programs and its checksums', () => {
  const { folder, programs, checksums } = release()
  const [name, content] = [...programs][0]
  const changed = Buffer.concat([content, Buffer.from('!')])
  writeFileSync(join(folder, name), changed)
  writeFileSync(join(folder, 'SHA256SUMS'), checksums.replace(sha256(content), sha256(changed)))
  expect(() => readReleaseFiles(folder, checksums)).toThrow(
    'SHA256SUMS differs from crates/actimate/SHA256SUMS',
  )
})

it('rejects a list of checksums that is not complete and exact', () => {
  const { lines, checksums } = release()
  expect(parseChecksums(checksums).size).toBe(5)
  for (const [text, message] of [
    ['', 'invalid line'],
    [checksums.toUpperCase(), 'invalid line'],
    [checksums.replace('  ', ' '), 'invalid line'],
    [`${checksums}${lines[0]}`, 'twice'],
    [lines.slice(1).join(''), 'must list exactly'],
    [`${checksums}${lines[0].trimEnd()}-new\n`, 'must list exactly'],
  ]) {
    expect(() => parseChecksums(text), text).toThrow(message)
  }
})

it('the check command fails for a folder that is not the release', () => {
  const script = join(REPOSITORY_ROOT, 'scripts/release-files.ts')
  const { status, stderr } = spawnSync(process.execPath, [script, release().folder], { encoding: 'utf8' })
  expect(stderr).toContain('release files check failed: SHA256SUMS differs')
  expect(status).toBe(1)
})
