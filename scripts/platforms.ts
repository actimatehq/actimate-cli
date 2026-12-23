import { fileURLToPath } from 'node:url'
import rootPackage from '../package.json' with { type: 'json' }
import platforms from '../platforms.json' with { type: 'json' }

export type ReleasePlatform = {
  platform: string
  arch: string
  libc?: string
  packageName: string
  packageDirectory: string
  executable: string
  releaseFile: string
  wheelTag: string
}

export const REPOSITORY_ROOT = fileURLToPath(new URL('..', import.meta.url))
export const RELEASE_VERSION = rootPackage.version
export const RELEASE_PLATFORMS: readonly ReleasePlatform[] = platforms
export const REPOSITORY_URL = 'git+https://github.com/actimatehq/actimate-cli.git'

/** The npm packages in the order they are published: the launcher needs the others. */
export const RELEASE_PACKAGE_ORDER: readonly string[] = [
  ...RELEASE_PLATFORMS.map((platform) => platform.packageName).sort(),
  '@actimate/cli',
]

/** The name `npm pack` gives the archive of a package. */
export function tarballName(packageName: string, version = RELEASE_VERSION): string {
  return `${packageName.slice(1).replace('/', '-')}-${version}.tgz`
}
