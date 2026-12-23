import { gzipSync } from 'node:zlib'
import { expect, it } from 'vitest'
import {
  assertMatchingEntries,
  containsUnknownHost,
  parseTarMembers,
  tarMemberType,
  validateBinaryContent,
  validateFileMode,
  validateRawTarStream,
  validateTarContent,
  validateTarFileList,
  validateTarMembers,
} from '../scripts/archive.ts'
import { bytes, DIRECTORY, rawTar, REGULAR, type TarEntry } from './helpers.ts'

const PROGRAM = 'package/bin/actimate'
const USER_ID = 'user_12345678901234567890'
const STANDARD_LIBRARY =
  '/rustc/0123456789abcdef0123456789abcdef01234567/library/std/src/../../backtrace/src/lib.rs'
// Put together here, so that a search for private details does not find this file.
const MAC_FOLDER = ['', 'Users', 'someone'].join('/')
const AWS_LC = '/aws-lc/crypto/decrepit/ripemd/../../fipsmodule/digest/md32_common.h'
const PRIVATE_DETAILS = [
  'https://actimate.test',
  '/api/v1/internal/secret',
  '../../outside',
  USER_ID,
  `${MAC_FOLDER}/project`,
  '/home/runner/work',
  '/root/.cargo',
  'C:\\Users\\someone',
  'see actimate-private',
  'src/ACTIMATE-Other/x',
  'https://github.com/someone/actimate-cli/pull/1',
  'git@github.com:actimatehq/other.git',
  'packages/some-tool/src/main.rs',
  'apps/shop/index.html',
  'services/api/x',
  'infra/api/x',
  'packages\\some-tool\\src\\main.rs',
  'see actimate-other/actimate#1',
  'see ActimateOther/actimate#1',
  '.hidden-work/x',
  ...['ghp_', 'gho_', 'github_pat_', 'npm_', 'pypi-', 'cio'].map((prefix) => prefix + 'a1'.repeat(16)),
]
const file = (name: string) => ({ name, type: 'file' })
const manifest = (mutate?: TarEntry['mutate']): TarEntry => ({
  name: 'package/package.json',
  type: REGULAR,
  mutate,
})

it('rejects two members with the same destination', () => {
  expect(() => validateTarMembers([file('package/bin/x'), file('package/bin/x')])).toThrow(
    'duplicate tar destination bin/x',
  )
  const folder = { name: 'package/bin/x/', type: 'directory' }
  expect(() => validateTarMembers([folder, file('package/bin/x')])).toThrow('duplicate tar destination')
})

it('rejects every other way to write a path', () => {
  for (const name of [
    'package/dist/./index.js',
    'package/dist//index.js',
    'package/dist/../index.js',
    '/package/dist/index.js',
    'package\\dist\\index.js',
    'other/index.js',
  ]) {
    expect(() => validateTarMembers([file(name)]), name).toThrow(/unsafe|non-canonical/)
  }
})

it('rejects links, devices and other special members', () => {
  for (const type of ['hardlink', 'symlink', 'fifo', 'block', 'character']) {
    expect(() => validateTarMembers([{ name: 'package/x', type }])).toThrow(
      `unsupported tar member type ${type}`,
    )
  }
})

it('knows only the codes of regular files and folders', () => {
  expect(tarMemberType(0)).toBe('file')
  expect(tarMemberType(REGULAR)).toBe('file')
  expect(tarMemberType(DIRECTORY)).toBe('directory')
  for (const code of ['1', '2', '3', '4', '6', 'h', 'l', 'p', 'b', 'c', 's', 'x', 'g', 'L', 'K', '-', 'd']) {
    expect(tarMemberType(code.charCodeAt(0))).toBe(code)
    expect(() => validateTarMembers([{ name: 'package/x', type: code }])).toThrow(
      `unsupported tar member type ${code}`,
    )
  }
})

it('rejects private details in the name of a member', () => {
  for (const name of [
    'package/dist/actimate.test',
    'package/dist/internal/secret',
    'package/dist/sourceMappingURL',
    'package/dist/../../outside',
    `package/dist/${USER_ID}`,
    'package/dist/home/runner/x',
    'package/dist/source.map',
  ]) {
    expect(() => validateTarMembers([file(name)]), name).toThrow()
  }
})

it('accepts ordinary files and folders', () => {
  const members = [{ name: 'package/bin/', type: 'directory' }, file('package/bin/actimate')]
  expect(validateTarMembers(members)).toEqual(['bin/actimate'])
})

it('rejects a trailing slash that does not fit the type', () => {
  expect(() => validateTarMembers([file('package/bin/')])).toThrow('trailing slash')
  expect(() => validateTarMembers([{ name: 'package/bin', type: 'directory' }])).toThrow('trailing slash')
})

it('rejects private details anywhere inside a program', () => {
  for (const detail of [...PRIVATE_DETAILS, 'https://ACTIMATE%2ETEST/private']) {
    const program = Buffer.concat([
      Uint8Array.of(0x00, 0xff),
      bytes(detail),
      Uint8Array.of(0x80, 0x00),
    ])
    expect(() => validateBinaryContent('bin/actimate', program), detail).toThrow('found in bin/actimate')
  }
})

it('names what it found inside a program', () => {
  const check = (text: string) => () => validateBinaryContent('bin/actimate', bytes(text))
  expect(check(`x ${USER_ID} x`)).toThrow('a user ID found in bin/actimate')
  expect(check(`x ${MAC_FOLDER}/x`)).toThrow('a folder of the build computer found in bin/actimate')
  expect(check('x api.actimate.test x')).toThrow('unknown Actimate host found in bin/actimate')
  expect(check('x actimate-private x')).toThrow('the name of another Actimate project found in bin/actimate')
  expect(check('x .hidden-work/x')).toThrow('a folder of the source code found in bin/actimate')
  expect(check(`x npm_${'a1'.repeat(16)} x`)).toThrow('a token found in bin/actimate')
})

it('accepts the public names that programs and packages contain', () => {
  for (const text of [
    'src/actimate-cli/src/main.rs',
    'actimate-contracts',
    'actimate-0123456789abcdef',
    '@actimate/cli-linux-x64',
    'git+https://github.com/actimatehq/actimate-cli.git',
    'https://github.com/actimatehq/actimate-cli/releases',
    '/.well-known/oauth-authorization-server',
    'npm_config_update_notifier',
  ]) {
    expect(() => validateBinaryContent('bin/actimate', bytes(text)), text).not.toThrow()
    expect(() => validateTarContent('README.md', text), text).not.toThrow()
  }
})

it('accepts names of source maps inside a program', () => {
  for (const text of ['items.map((item) => item.id)', 'x.map', '//# sourceMappingURL=x']) {
    expect(() => validateBinaryContent('bin/actimate', bytes(text))).not.toThrow()
  }
})

it('accepts ../../ only in the known paths of open source code', () => {
  const check = (text: string) => () => validateBinaryContent('bin/actimate', bytes(text))
  expect(check(`x${STANDARD_LIBRARY}x${AWS_LC}x`)).not.toThrow()
  for (const text of [
    `${STANDARD_LIBRARY} and ../../packages/private-source`,
    `../../${STANDARD_LIBRARY}`,
    STANDARD_LIBRARY.replace('01234567/', '0123456/'),
    STANDARD_LIBRARY.replace('library/std', 'library/other'),
    STANDARD_LIBRARY.replace('backtrace', 'services'),
    `${AWS_LC} and ../../packages/private-source`,
    AWS_LC.replace('/aws-lc', ''),
    AWS_LC.replace('fipsmodule', 'services'),
  ]) {
    expect(check(text), text).toThrow('../../ found in bin/actimate')
  }
})

it('applies the rules for programs only to the program of an archive', () => {
  const program = (text: string, mutate?: TarEntry['mutate']) =>
    rawTar([{ name: PROGRAM, type: REGULAR, data: bytes(text), mutate }])
  const text = `${STANDARD_LIBRARY} x.map`
  expect(parseTarMembers(program(text), PROGRAM)).toEqual([file(PROGRAM)])
  expect(() => parseTarMembers(program(text))).toThrow('.map found in raw tar stream')
  expect(() => parseTarMembers(program(`${text} ../../x`), PROGRAM)).toThrow(
    '../../ found in bin/actimate',
  )
  const marked = program(text, (header) => header.set(bytes('../../'), 265))
  expect(() => parseTarMembers(marked, PROGRAM)).toThrow('../../ found in raw tar stream')
})

it('accepts exactly the four files of a package', () => {
  for (const executable of ['bin/actimate.cjs', 'bin/actimate']) {
    const files = ['package.json', executable, 'README.md', 'LICENSE']
    const check = (actual: string[]) => () => validateTarFileList(actual, files)
    expect(check(files)).not.toThrow()
    expect(check([...files, 'bin/hidden-source.ts'])).toThrow('unexpected file bin/hidden-source.ts')
    expect(check([...files, 'dist/output.js'])).toThrow('unexpected file dist/output.js')
    expect(check([...files, 'nested/deep/actimate.map'])).toThrow('sourcemap file nested/deep/actimate.map')
    for (const missing of files) {
      expect(check(files.filter((name) => name !== missing))).toThrow(`missing file ${missing}`)
    }
  }
})

it('rejects private details and source maps in text files', () => {
  for (const content of [...PRIVATE_DETAILS, 'sourceMappingURL=x', '"x": "workspace:*"']) {
    expect(() => validateTarContent('README.md', content), content).toThrow('found in README.md')
  }
  expect(() => validateTarContent('README.md', 'see dist/index.js.map')).toThrow('.map found in README.md')
})

it('allows only the program to be executable, and it must be', () => {
  const check = (path: string, mode: number) => () => validateFileMode(path, mode, 'bin/actimate')
  expect(check('bin/actimate', 0o100755)).not.toThrow()
  expect(check('README.md', 0o100644)).not.toThrow()
  expect(check('bin/actimate', 0o644)).toThrow('executable mode for bin/actimate must be 0755')
  expect(check('README.md', 0o755)).toThrow('non-executable mode for README.md must be 0644')
  expect(check('README.md', 0o666)).toThrow('non-executable mode')
})

it('reads names with spaces and line breaks exactly', () => {
  const data = bytes('safe')
  const archive = rawTar([
    { name: 'dist/safe filename.js', prefix: 'package', type: REGULAR, data },
    { name: 'dist/line\nname.js', prefix: 'package', type: REGULAR, data },
  ])
  expect(parseTarMembers(archive)).toEqual([
    file('package/dist/safe filename.js'),
    file('package/dist/line\nname.js'),
  ])
})

it('rejects archives that are cut off or damaged', () => {
  const damaged = new Uint8Array(1024)
  damaged[0] = 0x80
  expect(() => parseTarMembers(bytes('not gzip'))).toThrow('invalid gzip tar archive')
  expect(() => parseTarMembers(gzipSync(new Uint8Array(512)))).toThrow('missing tar end blocks')
  expect(() => parseTarMembers(gzipSync(damaged))).toThrow('at byte')
  const tooLong = manifest((header) => header.set(bytes('00000010000\0'), 124))
  expect(() => parseTarMembers(rawTar([tooLong]))).toThrow('truncated tar member package/package.json')
  const noName = manifest((header) => header.fill(0, 0, 100))
  expect(() => parseTarMembers(rawTar([noName]))).toThrow('empty tar member name')
})

it('rejects content that hides outside of a file', () => {
  const folder = { name: 'package/bin/', type: DIRECTORY, data: bytes('payload') }
  expect(() => parseTarMembers(rawTar([folder]))).toThrow('directory tar member has payload')
  const padded = { ...manifest(), data: Uint8Array.of(1), padding: Uint8Array.of(1) }
  expect(() => parseTarMembers(rawTar([padded]))).toThrow('non-zero tar member padding')
  expect(() => parseTarMembers(rawTar([manifest()], Uint8Array.of(1)))).toThrow(
    'non-zero bytes after tar end blocks',
  )
})

it('stops when the extracted files are not the checked ones', () => {
  const message = 'extracted archive entries differ from validated entries'
  expect(() => assertMatchingEntries(['package.json'], ['package.json', 'bin/x'])).toThrow(message)
  expect(() => assertMatchingEntries(['package.json', 'bin/x'], ['package.json'])).toThrow(message)
})

it('expects the folders that extracted files need', () => {
  expect(() =>
    assertMatchingEntries(
      ['LICENSE', 'bin/actimate.cjs', 'package.json', 'README.md'],
      ['LICENSE', 'README.md', 'bin/', 'bin/actimate.cjs', 'package.json'],
    ),
  ).not.toThrow()
})

it('rejects private details in unused parts of an archive header', () => {
  expect(() => parseTarMembers(rawTar([manifest()]))).not.toThrow()
  for (const offset of [265, 157, 40]) {
    const marked = manifest((header) => header.set(bytes('actimate.test'), offset))
    expect(() => parseTarMembers(rawTar([marked]))).toThrow(
      'unknown Actimate host found in raw tar stream',
    )
  }
  for (const detail of [...PRIVATE_DETAILS, '//# sourceMappingURL=x']) {
    expect(() => validateRawTarStream(bytes(detail)), detail).toThrow('found in raw tar stream')
  }
})

it('finds an unknown Actimate host in any spelling', () => {
  for (const host of [
    'https://WEB.ACTIMATE.TEST',
    'https://actimate%2Etest',
    'https://AcTiMaTe%2etEsT',
    'actimate.testx',
    'safe-actimate.testx',
    'web.actimate.test.example',
    'actimate.test-safe',
  ]) {
    expect(containsUnknownHost(host), host).toBe(true)
    expect(() => validateRawTarStream(bytes(host))).toThrow()
    expect(() => validateTarMembers([file(`package/dist/${host}`)])).toThrow()
    expect(() => validateTarContent('README.md', host)).toThrow()
    expect(() => validateBinaryContent('bin/actimate', bytes(host))).toThrow()
  }
  for (const safe of ['actimateXtest', 'actimate%2Dtest', 'https://api.actimate.io', 'actimate.cjs']) {
    expect(containsUnknownHost(safe), safe).toBe(false)
    expect(() => validateRawTarStream(bytes(safe))).not.toThrow()
    expect(() => validateTarMembers([file(`package/dist/${safe.replace('https://', '')}`)])).not.toThrow()
    expect(() => validateTarContent('README.md', safe)).not.toThrow()
  }
})
