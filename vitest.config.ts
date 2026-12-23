import { existsSync } from 'node:fs'
import { defineConfig } from 'vitest/config'

// The tests in tests/programs need the five programs of a release. The release
// workflow downloads them, and RELEASING.md says how to do it by hand.
const hasPrograms = existsSync(new URL('release-files/SHA256SUMS', import.meta.url))
if (!hasPrograms) {
  console.warn('release-files/ is empty, so the tests in tests/programs do not run.')
}

export default defineConfig({
  test: {
    include: ['tests/*.test.ts', ...(hasPrograms ? ['tests/programs/*.test.ts'] : [])],
    testTimeout: 120_000,
  },
})
