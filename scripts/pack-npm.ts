// Packs the six npm packages from the programs of a release and checks every
// archive before any of them is written to the output folder.
//
// Usage: npm run pack:npm -- --release-files <folder> --output-dir <new folder>

import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  assertMatchingEntries,
  parseTarMembers,
  validateBinaryContent,
  validateFileMode,
  validatePackageManifest,
  validateTarContent,
  validateTarFileList,
  validateTarMembers,
} from './archive.ts'
import { RELEASE_PLATFORMS, RELEASE_VERSION, REPOSITORY_ROOT, tarballName } from './platforms.ts'
import { readReleaseFiles, sha256 } from './release-files.ts'

export type PackageSpec = {
  packageName: string
  packageDirectory: string
  executable: string
  /** The program to put in the package. The main package has the launcher instead. */
  releaseFile?: string
  expectedManifest: Record<string, unknown>
}

type FileEvidence = { path: string; bytes: number; mode: string }

export type PackageEvidence = {
  package: string
  tarball: string
  tarballBytes: number
  tarballSha256: string
  files: FileEvidence[]
  scans: {
    rawTar: 'pass'
    members: 'pass'
    extractedContent: 'pass'
    binary: 'pass' | 'not-applicable'
    manifest: 'pass'
  }
}

export type PackOptions = {
  repositoryRoot?: string
  releaseFiles?: ReadonlyMap<string, Uint8Array>
  packPackage?: (spec: PackageSpec, stage: string, destination: string) => string
  rename?: (from: string, to: string) => void
}

function fail(message: string): never {
  throw new Error(`npm packing failed: ${message}`)
}

export function packageSpecs(): PackageSpec[] {
  const launcher = 'bin/actimate.cjs'
  return [
    {
      packageName: '@actimate/cli',
      packageDirectory: 'npm/cli',
      executable: launcher,
      expectedManifest: {
        name: '@actimate/cli',
        version: RELEASE_VERSION,
        files: [launcher, 'README.md', 'LICENSE'],
        bin: { actimate: `./${launcher}` },
        optionalDependencies: Object.fromEntries(
          RELEASE_PLATFORMS.map((platform) => [platform.packageName, RELEASE_VERSION]),
        ),
      },
    },
    ...RELEASE_PLATFORMS.map((platform) => {
      const executable = `bin/${platform.executable}`
      return {
        packageName: platform.packageName,
        packageDirectory: platform.packageDirectory,
        executable,
        releaseFile: platform.releaseFile,
        expectedManifest: {
          name: platform.packageName,
          version: RELEASE_VERSION,
          files: [executable, 'README.md', 'LICENSE'],
          os: [platform.platform],
          cpu: [platform.arch],
          ...(platform.libc ? { libc: [platform.libc] } : {}),
        },
      }
    }),
  ]
}

function assertNoOtherPackages(root: string, specs: readonly PackageSpec[]): void {
  const expected = new Set(specs.map((spec) => spec.packageDirectory))
  for (const name of readdirSync(join(root, 'npm'))) {
    if (!expected.has(`npm/${name}`)) fail(`unexpected npm package npm/${name}`)
  }
}

function readManifest(root: string, spec: PackageSpec): Record<string, unknown> {
  const path = join(root, spec.packageDirectory, 'package.json')
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
    fail(`missing manifest ${spec.packageDirectory}/package.json`)
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    fail(`invalid JSON in ${spec.packageDirectory}/package.json`)
  }
}

/** The manifests in the repository stay private, so only this copy can be published. */
export function readPublishableManifests(root: string): Map<string, string> {
  const specs = packageSpecs()
  assertNoOtherPackages(root, specs)
  return new Map(
    specs.map((spec) => {
      const manifest = readManifest(root, spec)
      validatePackageManifest(manifest, spec.expectedManifest, 'private')
      return [spec.packageName, `${JSON.stringify({ ...manifest, private: false }, null, 2)}\n`]
    }),
  )
}

function stagePackage(
  root: string,
  spec: PackageSpec,
  manifest: string,
  releaseFiles: ReadonlyMap<string, Uint8Array>,
  stage: string,
): void {
  mkdirSync(join(stage, 'bin'), { recursive: true })
  const texts: Array<[string, string | Uint8Array]> = [
    ['package.json', manifest],
    ['README.md', readFileSync(join(root, 'README.md'))],
    ['LICENSE', readFileSync(join(root, 'LICENSE'))],
  ]
  for (const [name, content] of texts) {
    writeFileSync(join(stage, name), content)
    chmodSync(join(stage, name), 0o644)
  }
  const program = spec.releaseFile
    ? releaseFiles.get(spec.releaseFile)
    : readFileSync(join(root, spec.packageDirectory, spec.executable))
  if (!program) fail(`missing program for ${spec.packageName}`)
  writeFileSync(join(stage, spec.executable), program)
  chmodSync(join(stage, spec.executable), 0o755)
}

function packPackage(spec: PackageSpec, stage: string, destination: string): string {
  const cache = join(destination, 'npm-cache')
  const packed = spawnSync('npm', ['pack', '--json', '--pack-destination', destination], {
    cwd: stage,
    encoding: 'utf8',
    env: { ...process.env, npm_config_cache: cache },
  })
  if (packed.status !== 0) fail(`npm pack for ${spec.packageName} exited ${packed.status}`)
  const archive = join(destination, tarballName(spec.packageName))
  if (!existsSync(archive)) fail(`npm pack did not produce ${basename(archive)}`)
  return archive
}

function filesystemEntries(root: string, current = root): string[] {
  return readdirSync(current, { withFileTypes: true }).flatMap((entry) => {
    const path = join(current, entry.name)
    const name = relative(root, path)
    if (entry.isDirectory()) return [`${name}/`, ...filesystemEntries(root, path)]
    if (!entry.isFile()) fail(`unsupported archive member ${name}`)
    return [name]
  })
}

function validateExtractedFile(root: string, path: string, spec: PackageSpec): FileEvidence {
  const { mode, size } = lstatSync(join(root, path))
  validateFileMode(path, mode, spec.executable)
  const bytes = readFileSync(join(root, path))
  if (path === spec.executable && spec.releaseFile) validateBinaryContent(path, bytes)
  else validateTarContent(path, bytes.toString('utf8'))
  if (path === 'package.json') {
    validatePackageManifest(JSON.parse(bytes.toString('utf8')), spec.expectedManifest, 'publishable')
  }
  return { path, bytes: size, mode: (mode & 0o777).toString(8).padStart(4, '0') }
}

export function validateArchive(spec: PackageSpec, archive: string, workDirectory: string): PackageEvidence {
  const bytes = readFileSync(archive)
  const members = parseTarMembers(bytes, spec.releaseFile && `package/${spec.executable}`)
  const files = validateTarMembers(members)
  validateTarFileList(files, ['package.json', spec.executable, 'README.md', 'LICENSE'])
  const extracted = mkdtempSync(join(workDirectory, 'extract-'))
  if (spawnSync('tar', ['-xzf', archive, '-C', extracted]).status !== 0) {
    fail(`tar extraction failed for ${spec.packageName}`)
  }
  const root = join(extracted, 'package')
  assertMatchingEntries(
    members.map((member) => member.name.slice('package/'.length)).filter(Boolean),
    filesystemEntries(root),
  )
  return {
    package: spec.packageName,
    tarball: basename(archive),
    tarballBytes: bytes.byteLength,
    tarballSha256: sha256(bytes),
    files: [...files].sort().map((path) => validateExtractedFile(root, path, spec)),
    scans: {
      rawTar: 'pass',
      members: 'pass',
      extractedContent: 'pass',
      binary: spec.releaseFile ? 'pass' : 'not-applicable',
      manifest: 'pass',
    },
  }
}

function assertProvenance(name: string, bytes: Uint8Array, evidence: PackageEvidence | undefined): void {
  if (!evidence) fail(`missing validation evidence for ${name}`)
  if (bytes.byteLength !== evidence.tarballBytes || sha256(bytes) !== evidence.tarballSha256) {
    fail(`archive provenance mismatch for ${name}`)
  }
}

function assertNewOutput(outputDirectory: string): void {
  if (lstatSync(outputDirectory, { throwIfNoEntry: false })) {
    fail(`output already exists: ${basename(outputDirectory)}`)
  }
}

/** Writes everything to a temporary folder next to the output and renames it. */
export function exportArtifacts(
  outputDirectory: string,
  archives: readonly string[],
  evidence: readonly PackageEvidence[],
  smokeScript: Uint8Array,
  rename: (from: string, to: string) => void = renameSync,
): void {
  if (archives.length !== 6 || evidence.length !== 6) {
    fail('all six packages must pass before they are exported')
  }
  assertNewOutput(outputDirectory)
  const parent = dirname(outputDirectory)
  if (!existsSync(parent)) fail(`the parent folder of ${basename(outputDirectory)} does not exist`)
  const staging = mkdtempSync(join(parent, `.${basename(outputDirectory)}.stage-`))
  try {
    for (const archive of archives) {
      const name = basename(archive)
      const accepted = evidence.find((item) => item.tarball === name)
      assertProvenance(name, readFileSync(archive), accepted)
      copyFileSync(archive, join(staging, name))
      assertProvenance(name, readFileSync(join(staging, name)), accepted)
    }
    writeFileSync(join(staging, 'clean-install-smoke.mjs'), smokeScript)
    const report = {
      schemaVersion: 1,
      releaseVersion: RELEASE_VERSION,
      manifestPrivacy: 'publishable',
      smokeScript: { bytes: smokeScript.byteLength, sha256: sha256(smokeScript) },
      packages: evidence,
    }
    writeFileSync(join(staging, 'preflight-evidence.json'), `${JSON.stringify(report, null, 2)}\n`)
    assertNewOutput(outputDirectory)
    rename(staging, outputDirectory)
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

export function packRelease(
  releaseDirectory: string,
  outputDirectory: string,
  options: PackOptions = {},
): PackageEvidence[] {
  const root = options.repositoryRoot ?? REPOSITORY_ROOT
  const pack = options.packPackage ?? packPackage
  const output = resolve(outputDirectory)
  assertNewOutput(output)
  const manifests = readPublishableManifests(root)
  const releaseFiles = options.releaseFiles ?? readReleaseFiles(resolve(releaseDirectory))
  const work = mkdtempSync(join(tmpdir(), 'actimate-npm-pack-'))
  try {
    const packed = join(work, 'packed')
    mkdirSync(packed)
    const specs = packageSpecs()
    const archives = specs.map((spec, index) => {
      const stage = join(work, `stage-${index}`)
      stagePackage(root, spec, manifests.get(spec.packageName) ?? '', releaseFiles, stage)
      return pack(spec, stage, packed)
    })
    const evidence = specs.map((spec, index) => validateArchive(spec, archives[index], work))
    const smokeScript = readFileSync(join(REPOSITORY_ROOT, 'scripts/clean-install-smoke.mjs'))
    exportArtifacts(output, archives, evidence, smokeScript, options.rename)
    return evidence
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: { 'release-files': { type: 'string' }, 'output-dir': { type: 'string' } },
    })
    if (!values['release-files'] || !values['output-dir']) {
      fail('--release-files and --output-dir are required')
    }
    for (const item of packRelease(values['release-files'], values['output-dir'])) {
      console.log(`${item.tarball} ${item.tarballBytes} bytes`)
      for (const file of item.files) console.log(`  ${file.mode} ${file.bytes} ${file.path}`)
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
