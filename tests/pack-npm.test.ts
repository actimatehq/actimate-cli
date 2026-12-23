import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import {
  exportArtifacts,
  type PackageEvidence,
  type PackageSpec,
  type PackOptions,
  packageSpecs,
  packRelease,
  readPublishableManifests,
} from '../scripts/pack-npm.ts'
import { RELEASE_VERSION, REPOSITORY_ROOT, tarballName } from '../scripts/platforms.ts'
import { sha256 } from '../scripts/release-files.ts'
import { bytes, copyRepository, DIRECTORY, fakePrograms, rawTar, REGULAR, temporaryFolder, type TarEntry } from './helpers.ts'

const LINUX = 'npm/cli-linux-x64/package.json'

/** Writes the archive that npm would, or a changed one. */
function fakePack(change: (entries: TarEntry[], spec: PackageSpec) => TarEntry[] = (entries) => entries) {
  return (spec: PackageSpec, stage: string, destination: string) => {
    const entry = (name: string, mode = 0o644) => ({
      name: `package/${name}`,
      type: REGULAR,
      mode,
      data: readFileSync(join(stage, name)),
    })
    const entries = [
      entry('package.json'),
      { name: 'package/bin/', type: DIRECTORY },
      entry(spec.executable, 0o755),
      entry('README.md'),
      entry('LICENSE'),
    ]
    const path = join(destination, tarballName(spec.packageName))
    writeFileSync(path, rawTar(change(entries, spec)))
    return path
  }
}

function pack(output: string, options: PackOptions = {}) {
  return packRelease('/unused', output, {
    releaseFiles: fakePrograms(),
    packPackage: fakePack(),
    ...options,
  })
}

function snapshot(root: string) {
  return packageSpecs().map(({ packageDirectory }) => {
    const path = join(root, packageDirectory, 'package.json')
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined
  })
}

function editManifest(root: string, change: Record<string, unknown>): void {
  const manifest = JSON.parse(readFileSync(join(root, LINUX), 'utf8'))
  writeFileSync(join(root, LINUX), JSON.stringify({ ...manifest, ...change }))
}

/** Six small archives and their evidence. */
function accepted(folder: string) {
  const archives = Array.from({ length: 6 }, (_, index) => join(folder, `fixture-${index}.tgz`))
  const evidence = archives.map((path, index): PackageEvidence => {
    const content = bytes(`fixture-${index}`)
    writeFileSync(path, content)
    return {
      package: `fixture-${index}`,
      tarball: `fixture-${index}.tgz`,
      tarballBytes: content.byteLength,
      tarballSha256: sha256(content),
      files: [],
      scans: {
        rawTar: 'pass',
        members: 'pass',
        extractedContent: 'pass',
        binary: 'not-applicable',
        manifest: 'pass',
      },
    }
  })
  return { archives, evidence }
}

it('packs six packages, checks each one and exports them', () => {
  const output = join(temporaryFolder(), 'packages')
  const evidence = pack(output)
  const names = packageSpecs().map((spec) => spec.packageName)
  expect(names).toHaveLength(6)
  expect(names[0]).toBe('@actimate/cli')
  expect(evidence.map((item) => item.package)).toEqual(names)
  evidence.forEach((item, index) => {
    expect(item.files.map((file) => file.path)).toEqual([
      'LICENSE',
      'README.md',
      packageSpecs()[index].executable,
      'package.json',
    ])
    expect(item.files.map((file) => file.mode)).toEqual(['0644', '0644', '0755', '0644'])
    expect(item.scans).toEqual({
      rawTar: 'pass',
      members: 'pass',
      extractedContent: 'pass',
      binary: index === 0 ? 'not-applicable' : 'pass',
      manifest: 'pass',
    })
  })
  expect(readdirSync(output).sort()).toEqual(
    [...names.map((name) => tarballName(name)), 'clean-install-smoke.mjs', 'preflight-evidence.json'].sort(),
  )
})

it('puts the right program into each package', () => {
  const output = join(temporaryFolder(), 'packages')
  pack(output)
  for (const spec of packageSpecs()) {
    const archive = join(output, tarballName(spec.packageName))
    const { stdout } = spawnSync('tar', ['-xzOf', archive, `package/${spec.executable}`], {
      encoding: 'utf8',
    })
    const launcher = readFileSync(join(REPOSITORY_ROOT, 'npm/cli/bin/actimate.cjs'), 'utf8')
    expect(stdout).toBe(spec.releaseFile ? `program ${spec.releaseFile}` : launcher)
  }
})

it('rejects an archive that npm packed in an unexpected way', () => {
  const readme = (entries: TarEntry[]) => entries[3]
  const cases: Array<[string, Parameters<typeof fakePack>[0]]> = [
    ['unexpected file src/index.ts', (entries) => [...entries, { ...readme(entries), name: 'package/src/index.ts' }]],
    ['sourcemap file bin/deep/x.js.map', (entries) => [...entries, { ...readme(entries), name: 'package/bin/deep/x.js.map' }]],
    ['missing file LICENSE', (entries) => entries.slice(0, -1)],
    ['executable mode for', (entries) => entries.map((entry) => ({ ...entry, mode: entry.type === DIRECTORY ? 0o755 : 0o644 }))],
    ['unknown Actimate host found', (entries) => entries.map((entry) => (entry === readme(entries) ? { ...entry, data: bytes('actimate.test') } : entry))],
    ['duplicate tar destination README.md', (entries) => [...entries, readme(entries)]],
  ]
  for (const [message, change] of cases) {
    const folder = temporaryFolder()
    const onlyLast: typeof change = (entries, spec) =>
      spec.packageName === '@actimate/cli-windows-x64' ? change?.(entries, spec) ?? [] : entries
    // `.map` is found before the list of files is compared.
    const expected = message.startsWith('sourcemap') ? /sourcemap file|\.map found/ : message
    expect(() => pack(join(folder, 'out'), { packPackage: fakePack(onlyLast) }), message).toThrow(expected)
    expect(readdirSync(folder)).toEqual([])
  }
})

it('packs the same files to the same bytes twice, without a date', () => {
  const folder = temporaryFolder()
  const options = { releaseFiles: fakePrograms() }
  const first = packRelease('/unused', join(folder, 'first'), options)
  const second = packRelease('/unused', join(folder, 'second'), options)
  expect(second).toEqual(first)
  const names = readdirSync(join(folder, 'first'))
  expect(names).toHaveLength(8)
  expect(readdirSync(join(folder, 'second'))).toEqual(names)
  for (const name of names) {
    const [one, two] = ['first', 'second'].map((part) => readFileSync(join(folder, part, name)))
    expect(two.equals(one), name).toBe(true)
  }
  expect(JSON.stringify(first)).not.toMatch(/timestamp|createdAt|generatedAt/i)

  const changed = { releaseFiles: new Map(options.releaseFiles).set('actimate-linux-x64', bytes('changed')) }
  expect(packRelease('/unused', join(folder, 'third'), changed)).not.toEqual(first)
})

it('makes exactly the six manifests public, and only in the packed copy', () => {
  const root = copyRepository()
  const before = snapshot(root)
  const manifests = readPublishableManifests(root)
  expect([...manifests.keys()]).toEqual(packageSpecs().map((spec) => spec.packageName))
  packageSpecs().forEach((spec, index) => {
    const original = JSON.parse(before[index] ?? '')
    expect(original.private).toBe(true)
    expect(JSON.parse(manifests.get(spec.packageName) ?? '')).toEqual({ ...original, private: false })
  })
  const output = join(temporaryFolder(), 'packages')
  pack(output, { repositoryRoot: root })
  expect(snapshot(root)).toEqual(before)
  const archive = join(output, tarballName('@actimate/cli'))
  const { stdout } = spawnSync('tar', ['-xzOf', archive, 'package/package.json'], { encoding: 'utf8' })
  expect(JSON.parse(stdout)).toMatchObject({ name: '@actimate/cli', version: RELEASE_VERSION, private: false })
})

it('stops at any wrong manifest before it packs or changes something', () => {
  const cases: Array<[string, (root: string) => void]> = [
    ['missing manifest npm/cli-linux-x64/package.json', (root) => rmSync(join(root, LINUX))],
    ['invalid JSON in npm/cli-linux-x64/package.json', (root) => writeFileSync(join(root, LINUX), '{')],
    ['private must be true', (root) => editManifest(root, { private: false })],
    ['name does not match', (root) => editManifest(root, { name: '@actimate/other' })],
    ['version does not match', (root) => editManifest(root, { version: '0.0.1' })],
    ['unexpected npm package npm/cli-solaris-x64', (root) => mkdirSync(join(root, 'npm/cli-solaris-x64'))],
  ]
  for (const [message, change] of cases) {
    const root = copyRepository()
    const folder = temporaryFolder()
    change(root)
    const before = snapshot(root)
    const packPackage = vi.fn()
    expect(() => pack(join(folder, 'out'), { repositoryRoot: root, packPackage }), message).toThrow(message)
    expect(packPackage).not.toHaveBeenCalled()
    expect(snapshot(root)).toEqual(before)
    expect(readdirSync(folder)).toEqual([])
  }
})

it('leaves the repository and the output untouched when packing fails', () => {
  const root = copyRepository()
  const before = snapshot(root)
  const folder = temporaryFolder()
  writeFileSync(join(folder, 'keep.json'), '{"keep":true}\n')
  let calls = 0
  const packPackage: PackOptions['packPackage'] = (...args) => {
    calls += 1
    if (calls === 2) throw new Error('injected packing failure')
    return fakePack()(...args)
  }
  expect(() => pack(join(folder, 'out'), { repositoryRoot: root, packPackage })).toThrow(
    'injected packing failure',
  )
  expect(calls).toBe(2)
  expect(snapshot(root)).toEqual(before)
  expect(readdirSync(folder)).toEqual(['keep.json'])
  expect(readFileSync(join(folder, 'keep.json'), 'utf8')).toBe('{"keep":true}\n')
})

it('removes its temporary folder when the last rename fails', () => {
  const folder = temporaryFolder()
  writeFileSync(join(folder, 'keep.json'), '{"keep":true}\n')
  const rename = vi.fn(() => {
    throw new Error('injected rename failure')
  })
  expect(() => pack(join(folder, 'out'), { rename })).toThrow('injected rename failure')
  expect(rename).toHaveBeenCalledTimes(1)
  expect(readdirSync(folder)).toEqual(['keep.json'])
  expect(readFileSync(join(folder, 'keep.json'), 'utf8')).toBe('{"keep":true}\n')
})

it('never writes to an output that exists, whatever it is', () => {
  const folder = temporaryFolder()
  const outside = temporaryFolder()
  writeFileSync(join(outside, 'keep.json'), '{"keep":true}\n')
  writeFileSync(join(folder, 'file'), 'keep')
  mkdirSync(join(folder, 'empty'))
  symlinkSync(outside, join(folder, 'link'))
  symlinkSync(join(folder, 'missing'), join(folder, 'broken-link'))
  const packPackage = vi.fn()
  for (const name of ['file', 'empty', 'link', 'broken-link', 'empty/../file']) {
    expect(() => pack(join(folder, name), { packPackage }), name).toThrow('output already exists')
  }
  expect(packPackage).not.toHaveBeenCalled()
  expect(readdirSync(folder).sort()).toEqual(['broken-link', 'empty', 'file', 'link'])
  expect(readFileSync(join(folder, 'file'), 'utf8')).toBe('keep')
  expect(readdirSync(outside)).toEqual(['keep.json'])
  expect(readFileSync(join(outside, 'keep.json'), 'utf8')).toBe('{"keep":true}\n')
})

it('does not replace an output that appears while it packs', () => {
  const output = join(temporaryFolder(), 'out')
  const packPackage: PackOptions['packPackage'] = (...args) => {
    mkdirSync(output, { recursive: true })
    writeFileSync(join(output, 'keep.json'), '{"keep":true}\n')
    return fakePack()(...args)
  }
  expect(() => pack(output, { packPackage })).toThrow('output already exists')
  expect(readdirSync(output)).toEqual(['keep.json'])
})

it('does not create the folder above the output, also when it disappears', () => {
  const folder = temporaryFolder()
  const parent = join(folder, 'parent')
  expect(() => pack(join(parent, 'out'))).toThrow('the parent folder of out does not exist')
  mkdirSync(parent)
  let calls = 0
  const packPackage: PackOptions['packPackage'] = (...args) => {
    calls += 1
    if (calls === 6) rmSync(parent, { recursive: true })
    return fakePack()(...args)
  }
  expect(() => pack(join(parent, 'out'), { packPackage })).toThrow('the parent folder of out does not exist')
  expect(calls).toBe(6)
  expect(existsSync(parent)).toBe(false)
})

it('exports only the archives that were checked, together with the smoke script', () => {
  const folder = temporaryFolder()
  const { archives, evidence } = accepted(folder)
  const script = bytes('captured smoke script')
  const output = join(folder, 'output')
  exportArtifacts(output, archives, evidence, script)
  expect(readdirSync(output).sort()).toEqual(
    ['clean-install-smoke.mjs', ...evidence.map((item) => item.tarball), 'preflight-evidence.json'].sort(),
  )
  expect(readFileSync(join(output, 'clean-install-smoke.mjs'), 'utf8')).toBe('captured smoke script')
  expect(JSON.parse(readFileSync(join(output, 'preflight-evidence.json'), 'utf8'))).toEqual({
    schemaVersion: 1,
    releaseVersion: RELEASE_VERSION,
    manifestPrivacy: 'publishable',
    smokeScript: { bytes: script.byteLength, sha256: sha256(script) },
    packages: evidence,
  })

  writeFileSync(archives[1], 'changed after the check')
  expect(() => exportArtifacts(join(folder, 'changed'), archives, evidence, script)).toThrow(
    'archive provenance mismatch for fixture-1.tgz',
  )
  expect(() => exportArtifacts(join(folder, 'short'), archives, evidence.slice(0, 5), script)).toThrow(
    'all six packages must pass before they are exported',
  )
  expect(readdirSync(folder).filter((name) => /changed|short/.test(name))).toEqual([])
})

it('the output is complete at the moment it appears', () => {
  const folder = temporaryFolder()
  const output = join(folder, 'out')
  const rename = vi.fn((from: string, to: string) => {
    expect(existsSync(output)).toBe(false)
    expect(readdirSync(from)).toHaveLength(8)
    renameSync(from, to)
  })
  pack(output, { rename })
  expect(rename).toHaveBeenCalledWith(expect.stringContaining(join(folder, '.out.stage-')), output)
  expect(readdirSync(folder)).toEqual(['out'])
})

it('the pack command needs both folders and fails without a valid release', () => {
  const script = join(REPOSITORY_ROOT, 'scripts/pack-npm.ts')
  const folder = temporaryFolder()
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
  for (const args of [[], ['--release-files', folder], ['--output-dir', join(folder, 'out')]]) {
    const result = run(...args)
    expect(result.stderr).toContain('--release-files and --output-dir are required')
    expect(result.status).toBe(1)
  }
  const result = run('--release-files', folder, '--output-dir', join(folder, 'out'))
  expect(result.stderr).not.toBe('')
  expect(result.stdout).toBe('')
  expect(result.status).toBe(1)
  expect(readdirSync(folder)).toEqual([])
})
