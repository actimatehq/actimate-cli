import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { expect, it, vi } from 'vitest'
import { RELEASE_PLATFORMS } from '../scripts/platforms.ts'

type Child = EventEmitter & { kill: ReturnType<typeof vi.fn> }
type Options = Record<string, unknown>
type Launcher = {
  PLATFORM_PACKAGES: Record<string, { packageName: string; executable: string }>
  platformPackageName(platform: string, arch: string): string
  resolvePlatformBinary(options: Options): string
  launchPlatformCli(options: Options): Child
}

const launcher: Launcher = createRequire(import.meta.url)('../npm/cli/bin/actimate.cjs')

function fakeProcess() {
  return Object.assign(new EventEmitter(), {
    pid: 456,
    exitCode: undefined as number | undefined,
    kill: vi.fn(),
  })
}

function launch(options: Options = {}) {
  const child: Child = Object.assign(new EventEmitter(), { kill: vi.fn() })
  const processRef = fakeProcess()
  const spawnProcess = vi.fn(() => child)
  const stderr = { write: vi.fn() }
  launcher.launchPlatformCli({
    platform: 'linux',
    arch: 'x64',
    libc: 'glibc',
    argv: [],
    resolvePackageJson: (name: string) => `/install/node_modules/${name}`,
    spawnProcess,
    processRef,
    stderr,
    ...options,
  })
  return { child, processRef, spawnProcess, stderr }
}

function expectNoSignalHandlers(processRef: EventEmitter): void {
  expect(processRef.listenerCount('SIGINT')).toBe(0)
  expect(processRef.listenerCount('SIGTERM')).toBe(0)
}

it('maps every supported system to its optional package', () => {
  const expected = [
    ['darwin', 'arm64', '@actimate/cli-darwin-arm64'],
    ['darwin', 'x64', '@actimate/cli-darwin-x64'],
    ['linux', 'x64', '@actimate/cli-linux-x64'],
    ['linux', 'arm64', '@actimate/cli-linux-arm64'],
    ['win32', 'x64', '@actimate/cli-windows-x64'],
  ]
  for (const [platform, arch, packageName] of expected) {
    expect(launcher.platformPackageName(platform, arch)).toBe(packageName)
  }
  expect(Object.keys(launcher.PLATFORM_PACKAGES)).toHaveLength(expected.length)
})

it('knows the same packages and executables as platforms.json', () => {
  expect(launcher.PLATFORM_PACKAGES).toEqual(
    Object.fromEntries(
      RELEASE_PLATFORMS.map(({ platform, arch, packageName, executable }) => [
        `${platform}-${arch}`,
        { packageName, executable },
      ]),
    ),
  )
})

it('rejects an unsupported system before it looks for a package', () => {
  const resolvePackageJson = vi.fn()
  const spawnProcess = vi.fn()
  for (const [platform, arch] of [
    ['freebsd', 'x64'],
    ['win32', 'arm64'],
  ]) {
    const message = `Actimate CLI does not support ${platform}-${arch}`
    expect(() => launcher.platformPackageName(platform, arch)).toThrow(message)
    expect(() => launch({ platform, arch, resolvePackageJson, spawnProcess })).toThrow(message)
  }
  expect(resolvePackageJson).not.toHaveBeenCalled()
  expect(spawnProcess).not.toHaveBeenCalled()
})

it('names the missing optional package and says how to install it', () => {
  const resolvePackageJson = () => {
    throw new Error('not found')
  }
  expect(() =>
    launcher.resolvePlatformBinary({ platform: 'linux', arch: 'arm64', libc: 'glibc', resolvePackageJson }),
  ).toThrow(
    'Missing optional package @actimate/cli-linux-arm64. Reinstall @actimate/cli with optional dependencies enabled.',
  )
})

it('finds the program of the Linux package for glibc', () => {
  const resolvePackageJson = () => '/install/node_modules/@actimate/cli-linux-x64/package.json'
  expect(
    launcher.resolvePlatformBinary({ platform: 'linux', arch: 'x64', libc: 'glibc', resolvePackageJson }),
  ).toBe('/install/node_modules/@actimate/cli-linux-x64/bin/actimate')
})

it('rejects musl Linux before it looks for a package or starts one', () => {
  const resolvePackageJson = vi.fn()
  const spawnProcess = vi.fn()
  expect(() => launch({ libc: 'musl', resolvePackageJson, spawnProcess })).toThrow(
    'Actimate CLI Linux binaries require glibc; detected musl. musl and other libc implementations are unsupported.',
  )
  expect(resolvePackageJson).not.toHaveBeenCalled()
  expect(spawnProcess).not.toHaveBeenCalled()
})

it('asks Node.js which libc Linux has', () => {
  const getReport = vi.spyOn(process.report, 'getReport')
  const start = () => launch({ libc: undefined }).spawnProcess
  try {
    getReport.mockReturnValue({ header: { glibcVersionRuntime: '2.36' } })
    expect(start()).toHaveBeenCalledOnce()
    getReport.mockReturnValue({ header: {} })
    expect(start).toThrow('require glibc; detected unsupported')
    getReport.mockImplementation(() => {
      throw new Error('no report')
    })
    expect(start).toThrow('require glibc; detected unsupported')
  } finally {
    getReport.mockRestore()
  }
})

it('takes the program next to the manifest of the platform package', () => {
  const resolvePackageJson = vi.fn(
    () => '/install/node_modules/@actimate/cli-windows-x64/package.json',
  )
  expect(
    launcher.resolvePlatformBinary({ platform: 'win32', arch: 'x64', resolvePackageJson }),
  ).toBe('/install/node_modules/@actimate/cli-windows-x64/bin/actimate.exe')
  expect(resolvePackageJson.mock.calls).toEqual([['@actimate/cli-windows-x64/package.json']])
})

it('starts the program without a shell and passes on arguments, signals and the exit code', () => {
  const { child, processRef, spawnProcess } = launch({ argv: ['ops', 'search', 'habits'] })
  expect(spawnProcess.mock.calls).toEqual([
    [
      '/install/node_modules/@actimate/cli-linux-x64/bin/actimate',
      ['ops', 'search', 'habits'],
      { stdio: 'inherit', shell: false },
    ],
  ])
  processRef.emit('SIGINT')
  processRef.emit('SIGTERM')
  expect(child.kill.mock.calls).toEqual([['SIGINT'], ['SIGTERM']])

  child.emit('exit', 7, null)
  expect(processRef.exitCode).toBe(7)
  expect(processRef.kill).not.toHaveBeenCalled()
  expectNoSignalHandlers(processRef)
})

it('reports a missing or damaged program, removes its signal handlers and fails', () => {
  for (const code of ['ENOENT', 'ENOEXEC']) {
    const { child, processRef, stderr } = launch({ platform: 'darwin' })
    child.emit('error', new Error(`spawn ${code}`))
    const executable = '/install/node_modules/@actimate/cli-darwin-x64/bin/actimate'
    expect(stderr.write.mock.calls).toEqual([
      [`actimate: Failed to start ${executable}: spawn ${code}\n`],
    ])
    expect(processRef.exitCode).toBe(1)
    expectNoSignalHandlers(processRef)
  }
})

it('ends with the same signal as the program, after removing its own handlers', () => {
  const { child, processRef } = launch({ platform: 'darwin', arch: 'arm64' })
  processRef.kill.mockImplementation(() => expectNoSignalHandlers(processRef))
  child.emit('exit', null, 'SIGTERM')
  expect(processRef.kill.mock.calls).toEqual([[456, 'SIGTERM']])
  expect(processRef.exitCode).toBeUndefined()
})
