#!/usr/bin/env node
import { type ChildProcess, spawn, type SpawnOptions } from 'node:child_process'
import { dirname, join } from 'node:path'

type Target = Readonly<{ packageName: string; executable: string }>

type ProcessRef = Pick<NodeJS.Process, 'pid' | 'exitCode'> & {
  kill(pid: number, signal: string): unknown
  on(event: string, listener: () => void): unknown
  off(event: string, listener: () => void): unknown
}

type LaunchOptions = {
  platform?: string
  arch?: string
  libc?: string
  argv?: readonly string[]
  resolvePackageJson?: (specifier: string) => string
  spawnProcess?: (
    executable: string,
    argv: readonly string[],
    options: SpawnOptions,
  ) => Pick<ChildProcess, 'kill' | 'once'>
  processRef?: ProcessRef
  stderr?: { write(chunk: string): unknown }
}

const PLATFORM_PACKAGES: Readonly<Record<string, Target>> = {
  'darwin-arm64': { packageName: '@actimate/cli-darwin-arm64', executable: 'actimate' },
  'darwin-x64': { packageName: '@actimate/cli-darwin-x64', executable: 'actimate' },
  'linux-x64': { packageName: '@actimate/cli-linux-x64', executable: 'actimate' },
  'linux-arm64': { packageName: '@actimate/cli-linux-arm64', executable: 'actimate' },
  'win32-x64': { packageName: '@actimate/cli-windows-x64', executable: 'actimate.exe' },
}

function platformPackage(platform: string, arch: string): Target {
  const description = `${platform}-${arch}`
  const target = PLATFORM_PACKAGES[description]
  if (!target) {
    throw new Error(
      `Actimate CLI does not support ${description}. Supported platforms: ${Object.keys(PLATFORM_PACKAGES).join(', ')}.`,
    )
  }
  return target
}

function platformPackageName(platform: string, arch: string): string {
  return platformPackage(platform, arch).packageName
}

function detectedLinuxLibc(): string {
  try {
    const report = process.report.getReport() as { header?: { glibcVersionRuntime?: string } }
    return report.header?.glibcVersionRuntime ? 'glibc' : 'unsupported'
  } catch {
    return 'unsupported'
  }
}

function assertSupportedLinuxLibc(platform: string, libc: string | undefined): void {
  if (platform !== 'linux') return
  const detected = libc ?? detectedLinuxLibc()
  if (detected !== 'glibc') {
    throw new Error(
      `Actimate CLI Linux binaries require glibc; detected ${detected}. musl and other libc implementations are unsupported.`,
    )
  }
}

function resolvePlatformBinary(options: LaunchOptions = {}): string {
  const platform = options.platform ?? process.platform
  const resolvePackageJson = options.resolvePackageJson ?? require.resolve
  const target = platformPackage(platform, options.arch ?? process.arch)
  assertSupportedLinuxLibc(platform, options.libc)
  let packageJsonPath: string
  try {
    packageJsonPath = resolvePackageJson(`${target.packageName}/package.json`)
  } catch {
    throw new Error(
      `Missing optional package ${target.packageName}. Reinstall @actimate/cli with optional dependencies enabled.`,
    )
  }
  return join(dirname(packageJsonPath), 'bin', target.executable)
}

function launchPlatformCli(options: LaunchOptions = {}): Pick<ChildProcess, 'kill' | 'once'> {
  const processRef: ProcessRef = options.processRef ?? process
  const stderr = options.stderr ?? process.stderr
  const spawnProcess = options.spawnProcess ?? spawn
  const executable = resolvePlatformBinary(options)
  const child = spawnProcess(executable, options.argv ?? process.argv.slice(2), {
    stdio: 'inherit',
    shell: false,
  })
  const forward = {
    SIGINT: () => void child.kill('SIGINT'),
    SIGTERM: () => void child.kill('SIGTERM'),
  }
  processRef.on('SIGINT', forward.SIGINT)
  processRef.on('SIGTERM', forward.SIGTERM)
  const removeSignalHandlers = () => {
    processRef.off('SIGINT', forward.SIGINT)
    processRef.off('SIGTERM', forward.SIGTERM)
  }

  child.once('error', (error: Error) => {
    removeSignalHandlers()
    stderr.write(`actimate: Failed to start ${executable}: ${error.message}\n`)
    processRef.exitCode = 1
  })
  child.once('exit', (code: number | null, signal: string | null) => {
    removeSignalHandlers()
    if (signal) {
      processRef.kill(processRef.pid, signal)
      return
    }
    processRef.exitCode = code ?? 1
  })
  return child
}

if (require.main === module) {
  try {
    launchPlatformCli()
  } catch (error) {
    process.stderr.write(`actimate: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}

export { PLATFORM_PACKAGES, launchPlatformCli, platformPackageName, resolvePlatformBinary }
