// Checks for npm archives: the raw tar stream, its members and their content.

import { gunzipSync } from 'node:zlib'
import { REPOSITORY_URL } from './platforms.ts'

export type TarMember = { name: string; type: string }
export type ManifestPrivacy = 'private' | 'publishable'
type Manifest = Record<string, unknown>

// What may follow "actimate." in a published file. Any other name could be an
// internal host.
const KNOWN_NAMES = new Set(['io', 'cli', 'cjs', 'exe', 'pdb'])
// What may follow "actimate-". Any other name could be a private repository or
// package. The compiler adds 16 digits to the names of its files.
const KNOWN_PARTS = /^(?:cli|contracts|keychain|darwin|linux|windows|[0-9a-f]{16})$/i
const KNOWN_REPOSITORY = 'actimatehq/actimate-cli'
// Hidden folders that open source code in the programs mentions. There, words
// often stand right before a dot, as in "Security.framework/".
const KNOWN_FOLDERS = new Set([
  'well-known',
  'build-id',
  // Not a folder: a program keeps its texts without gaps, here the end of a
  // sentence, the three results of a login and the page "/cli/connected".
  'successfaileddenied',
])
// Open source code that is part of every program names its own files like this:
// the standard library of Rust and the cryptography library AWS-LC.
const PUBLIC_PATHS =
  /\/rustc\/[0-9a-f]{40}\/library\/std\/src\/\.\.\/\.\.\/backtrace\/|\/aws-lc\/crypto\/decrepit\/ripemd\/\.\.\/\.\.\/fipsmodule\//g
const BUILD_FOLDERS = /\/(?:Users|home|root)\/|[A-Z]:\\Users\\/
const SOURCE_FOLDERS = /(?:packages|apps|services|infra)[\\/][\w@.-]/
const USER_ID = /user_[A-Za-z0-9]{20,}/
const TOKEN = /(?:gh[opsur]_|github_pat_|npm_|pypi-|cio)[A-Za-z0-9]{20,}/

function fail(message: string): never {
  throw new Error(`package check failed: ${message}`)
}

export function containsUnknownHost(value: string): boolean {
  const decoded = value.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  )
  return [...decoded.matchAll(/actimate\.([a-z]+)/gi)].some(
    ([, name]) => !KNOWN_NAMES.has(name.toLowerCase()),
  )
}

function hasUnknownName(value: string): boolean {
  const names = [...value.matchAll(/actimate-([a-z0-9]+)/gi)]
  const repositories = [...value.matchAll(/(?:github\.com[/:]|\b(?=actimate\w*\/actimate))([\w.-]+\/[\w-]+)/gi)]
  return (
    names.some(([, name]) => !KNOWN_PARTS.test(name)) ||
    repositories.some(([, name]) => name !== KNOWN_REPOSITORY)
  )
}

function hasUnknownFolder(value: string): boolean {
  const hidden = [...value.matchAll(/(?<![\w.])\.([a-z][a-z-]{4,})\//g)]
  return SOURCE_FOLDERS.test(value) || hidden.some(([, name]) => !KNOWN_FOLDERS.has(name))
}

function assertNothingPrivate(value: string, place: string): void {
  if (containsUnknownHost(value)) fail(`unknown Actimate host found in ${place}`)
  if (value.includes('/internal/')) fail(`/internal/ found in ${place}`)
  if (value.replace(PUBLIC_PATHS, '').includes('../../')) fail(`../../ found in ${place}`)
  if (BUILD_FOLDERS.test(value)) fail(`a folder of the build computer found in ${place}`)
  if (USER_ID.test(value)) fail(`a user ID found in ${place}`)
  if (TOKEN.test(value)) fail(`a token found in ${place}`)
  if (hasUnknownName(value)) fail(`the name of another Actimate project found in ${place}`)
  if (hasUnknownFolder(value)) fail(`a folder of the source code found in ${place}`)
}

/** Checks everything that is text. Programs may contain names of source maps. */
export function validateTarContent(relativePath: string, content: string): void {
  assertNothingPrivate(content, relativePath)
  for (const marker of ['sourceMappingURL', '.map', 'workspace:']) {
    if (content.includes(marker)) fail(`${marker} found in ${relativePath}`)
  }
}

export function validateBinaryContent(relativePath: string, content: Uint8Array): void {
  assertNothingPrivate(Buffer.from(content).toString('latin1'), relativePath)
}

export function validateRawTarStream(bytes: Uint8Array): void {
  validateTarContent('raw tar stream', Buffer.from(bytes).toString('latin1'))
}

function decodeField(bytes: Uint8Array, start: number, length: number): string {
  const value = bytes.subarray(start, start + length)
  const end = value.indexOf(0)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(
      value.subarray(0, end < 0 ? value.length : end),
    )
  } catch {
    fail(`invalid UTF-8 in tar header field at byte ${start}`)
  }
}

function octalField(bytes: Uint8Array, start: number, length: number): number {
  const text = decodeField(bytes, start, length).trim()
  if (!/^[0-7]+$/.test(text)) fail(`invalid tar numeric field at byte ${start}`)
  return Number.parseInt(text, 8)
}

export function tarMemberType(code: number): string {
  if (code === 0 || code === 0x30) return 'file'
  if (code === 0x35) return 'directory'
  return String.fromCharCode(code)
}

function assertHeaderChecksum(header: Uint8Array, offset: number): void {
  const checksum = header.reduce(
    (total, byte, index) => total + (index >= 148 && index < 156 ? 0x20 : byte),
    0,
  )
  if (checksum !== octalField(header, 148, 8)) fail(`invalid tar header checksum at byte ${offset}`)
}

function parseTarMember(bytes: Uint8Array, offset: number) {
  const header = bytes.subarray(offset, offset + 512)
  assertHeaderChecksum(header, offset)
  const name = decodeField(header, 0, 100)
  if (!name) fail(`empty tar member name at byte ${offset}`)
  const prefix = decodeField(header, 345, 155)
  const fullName = prefix ? `${prefix}/${name}` : name
  const type = tarMemberType(header[156])
  const size = octalField(header, 124, 12)
  const payloadEnd = offset + 512 + size
  const end = offset + 512 + Math.ceil(size / 512) * 512
  if (end > bytes.length) fail(`truncated tar member ${fullName}`)
  if (type === 'directory' && size !== 0) fail(`directory tar member has payload ${fullName}`)
  if (bytes.subarray(payloadEnd, end).some((byte) => byte !== 0)) {
    fail(`non-zero tar member padding ${fullName}`)
  }
  return { member: { name: fullName, type }, header, payload: bytes.subarray(offset + 512, payloadEnd), end }
}

/** `program` names the one member that is a program and not text. */
export function parseTarMembers(gzipBytes: Uint8Array, program?: string): TarMember[] {
  let bytes: Uint8Array
  try {
    bytes = gunzipSync(gzipBytes)
  } catch {
    fail('invalid gzip tar archive')
  }
  const members: TarMember[] = []
  let offset = 0
  let zeroBlocks = 0
  while (offset + 512 <= bytes.length) {
    if (bytes.subarray(offset, offset + 512).every((byte) => byte === 0)) {
      zeroBlocks += 1
      offset += 512
      if (zeroBlocks < 2) continue
      if (bytes.subarray(offset).some((byte) => byte !== 0)) {
        fail('non-zero bytes after tar end blocks')
      }
      return members
    }
    zeroBlocks = 0
    const { member, header, payload, end } = parseTarMember(bytes, offset)
    validateRawTarStream(header)
    if (member.name === program) validateBinaryContent(member.name.replace(/^package\//, ''), payload)
    else validateRawTarStream(payload)
    members.push(member)
    offset = end
  }
  fail('truncated tar header or missing tar end blocks')
}

function relativeMemberPath({ name }: TarMember): string {
  if (!name.startsWith('package/') || name.includes('\\')) fail(`unsafe tar member ${name}`)
  const relative = name.slice('package/'.length).replace(/\/$/, '')
  if (relative && relative.split('/').some((part) => ['', '.', '..'].includes(part))) {
    fail(`non-canonical tar member ${name}`)
  }
  return relative
}

/** Returns the paths of all files, relative to the package. */
export function validateTarMembers(members: readonly TarMember[]): string[] {
  const seen = new Set<string>()
  const files: string[] = []
  for (const member of members) {
    const path = relativeMemberPath(member)
    if (member.type !== 'file' && member.type !== 'directory') {
      fail(`unsupported tar member type ${member.type} at ${member.name}`)
    }
    if (seen.has(path)) fail(`duplicate tar destination ${path}`)
    seen.add(path)
    validateTarContent(`tar member ${path}`, path)
    if (member.name.endsWith('/') !== (member.type === 'directory')) {
      fail(`trailing slash does not match the type of tar member ${member.name}`)
    }
    if (member.type === 'file') files.push(path)
  }
  return files
}

export function validateTarFileList(files: readonly string[], expected: readonly string[]): void {
  for (const file of files) {
    if (file.endsWith('.map')) fail(`sourcemap file ${file}`)
    if (!expected.includes(file)) fail(`unexpected file ${file}`)
  }
  for (const file of expected) {
    if (!files.includes(file)) fail(`missing file ${file}`)
  }
}

export function validateFileMode(relativePath: string, mode: number, executablePath: string): void {
  const permissions = mode & 0o777
  if (relativePath === executablePath && permissions !== 0o755) {
    fail(`executable mode for ${relativePath} must be 0755`)
  }
  if (relativePath !== executablePath && permissions !== 0o644) {
    fail(`non-executable mode for ${relativePath} must be 0644`)
  }
}

export function assertMatchingEntries(expected: readonly string[], actual: readonly string[]): void {
  const complete = new Set(expected)
  for (const entry of expected) {
    const parts = entry.replace(/\/$/, '').split('/')
    for (let index = 1; index < parts.length; index += 1) {
      complete.add(`${parts.slice(0, index).join('/')}/`)
    }
  }
  if (JSON.stringify([...actual].sort()) !== JSON.stringify([...complete].sort())) {
    fail('extracted archive entries differ from validated entries')
  }
}

const LIFECYCLE_SCRIPTS = [
  'preinstall',
  'install',
  'postinstall',
  'prepublish',
  'prepack',
  'prepare',
  'postpack',
  'prepublishOnly',
]
const DEPENDENCY_FIELDS = [
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
  'bundledDependencies',
  'bundleDependencies',
]

function validateScripts(scripts: unknown): void {
  if (scripts === undefined) return
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) {
    fail('package manifest scripts must be an object')
  }
  for (const lifecycle of LIFECYCLE_SCRIPTS) {
    if (Object.hasOwn(scripts, lifecycle)) {
      fail(`package manifest forbids npm lifecycle script ${lifecycle}`)
    }
  }
}

function validateMetadata(manifest: Manifest): void {
  if (manifest.license !== 'SEE LICENSE IN LICENSE') {
    fail('package manifest license must be SEE LICENSE IN LICENSE')
  }
  if (typeof manifest.description !== 'string' || !manifest.description.trim()) {
    fail('package manifest description is required')
  }
  const repository = manifest.repository as Record<string, unknown> | undefined
  if (
    repository?.type !== 'git' ||
    repository.url !== REPOSITORY_URL ||
    typeof repository.directory !== 'string'
  ) {
    fail('package manifest repository metadata is invalid')
  }
  const { keywords } = manifest
  if (
    !Array.isArray(keywords) ||
    keywords.length === 0 ||
    keywords.some((keyword) => typeof keyword !== 'string' || !keyword)
  ) {
    fail('package manifest keywords are required')
  }
}

function validateDependencies(manifest: Manifest, expected: Manifest): void {
  for (const field of DEPENDENCY_FIELDS) {
    if (expected[field] === undefined && manifest[field] !== undefined) {
      fail(`package manifest ${field} must be absent`)
    }
  }
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([key, entry]) => [key, canonical(entry)]),
  )
}

export function validatePackageManifest(
  manifest: Manifest,
  expected: Manifest,
  privacy: ManifestPrivacy = 'private',
): void {
  if (JSON.stringify(manifest).includes('workspace:')) {
    fail('package manifest contains a workspace specifier')
  }
  const expectedPrivate = privacy === 'private'
  if (manifest.private !== expectedPrivate) {
    fail(`package manifest private must be ${expectedPrivate} in ${privacy} mode`)
  }
  validateScripts(manifest.scripts)
  validateMetadata(manifest)
  validateDependencies(manifest, expected)
  for (const [field, value] of Object.entries(expected)) {
    if (JSON.stringify(canonical(manifest[field])) !== JSON.stringify(canonical(value))) {
      fail(`package manifest ${field} does not match release contract`)
    }
  }
}
