import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { parse } from 'yaml'
import { REPOSITORY_ROOT } from '../scripts/platforms.ts'

type Step = {
  name?: string
  id?: string
  uses?: string
  run?: string
  if?: string
  with?: Record<string, unknown>
  env?: Record<string, string>
  'continue-on-error'?: unknown
}
type Job = {
  if?: string
  'runs-on'?: string
  'continue-on-error'?: unknown
  needs?: string | string[]
  outputs?: Record<string, string>
  environment?: string
  permissions?: Record<string, string>
  steps: Step[]
  strategy?: { matrix: { runner: string } }
}
type Workflow = { on: Record<string, unknown>; permissions: unknown; jobs: Record<string, Job> }

const FOLDER = join(REPOSITORY_ROOT, '.github/workflows')
const read = (name: string): Workflow => parse(readFileSync(join(FOLDER, name), 'utf8'))
const release = read('release.yml')
const PUBLISH_JOBS = {
  npm: { environment: 'npm-publish', secret: 'NPM_TOKEN' },
  pypi: { environment: 'pypi-publish', secret: undefined },
  crates: { environment: 'crates-publish', secret: 'CARGO_REGISTRY_TOKEN' },
}

/** A job may publish only after everything before it went well. */
function assertPublishJob(job: Job, environment: string): void {
  if (JSON.stringify(job.needs) !== '["prepare","smoke"]') throw new Error('must need prepare and smoke')
  if (job.environment !== environment) throw new Error(`must use the environment ${environment}`)
  // GitHub skips a job whose needs failed or were skipped, unless its condition says otherwise.
  if (job.if !== undefined) throw new Error('must not have its own condition')
}

function assertStart(workflow: Workflow): void {
  if (Object.keys(workflow.on).join() !== 'workflow_dispatch') throw new Error('must be started by hand')
  const { prepare, smoke } = workflow.jobs
  if (prepare.if !== "${{ github.ref == 'refs/heads/main' }}") throw new Error('must run on main only')
  if (smoke.needs !== 'prepare' || smoke.if !== undefined) throw new Error('smoke must need prepare')
}

/** A failed check has to stop the release. */
function assertNoIgnoredFailure(workflow: Workflow): void {
  const jobs = Object.values(workflow.jobs)
  for (const part of [...jobs, ...jobs.flatMap((job) => job.steps)]) {
    if (part['continue-on-error'] !== undefined) throw new Error('must not continue on error')
  }
  for (const { name, if: condition, run = '' } of jobs.flatMap((job) => job.steps)) {
    if (condition !== undefined && condition !== "${{ runner.os == 'Linux' }}") throw new Error(`${name} has a condition`)
    // The only alternative: Windows has no python3, and some systems have no python.
    const others = run.replace('python -m venv "$RUNNER_TEMP/wheel" || python3 -m venv "$RUNNER_TEMP/wheel"', '')
    if (/\|\||set \+e|; *true/.test(others)) throw new Error(`${name} ignores a failure`)
    // A pipe hides a failure of all but its last command. This one may fail.
    const pipes = others.replace(/if curl .* \| grep .*; then/, '')
    if (pipes.includes('|')) throw new Error(`${name} hides a failure in a pipe`)
  }
}

const runs = (job: Job) => job.steps.flatMap((step) => step.run ?? []).join('\n')

it('publishes only from main, by hand, and after all checks', () => {
  assertStart(release)
  for (const [name, { environment }] of Object.entries(PUBLISH_JOBS)) {
    expect(() => assertPublishJob(release.jobs[name], environment)).not.toThrow()
  }
  expect(Object.keys(release.jobs)).toEqual(['prepare', 'smoke', 'npm', 'pypi', 'crates'])
})

it('notices a publish job that would run after a failed or skipped check', () => {
  const { environment } = PUBLISH_JOBS.npm
  for (const condition of ['always()', '${{ !cancelled() }}', "github.ref == 'refs/heads/main'"]) {
    expect(() => assertPublishJob({ ...release.jobs.npm, if: condition }, environment)).toThrow('condition')
  }
  for (const needs of [undefined, 'prepare', ['prepare'], ['smoke']]) {
    expect(() => assertPublishJob({ ...release.jobs.npm, needs }, environment)).toThrow('must need')
  }
  expect(() => assertPublishJob({ ...release.jobs.npm, environment: undefined }, environment)).toThrow('environment')
})

it('notices a release that could start by itself or from another branch', () => {
  const change = (jobs: Record<string, Partial<Job>>, on = release.on) => () =>
    assertStart({
      ...release,
      on,
      jobs: { ...release.jobs, ...Object.fromEntries(Object.entries(jobs).map(([name, job]) => [name, { ...release.jobs[name], ...job }])) },
    })
  expect(change({})).not.toThrow()
  expect(change({}, { ...release.on, push: {} })).toThrow('by hand')
  expect(change({ prepare: { if: undefined } })).toThrow('main only')
  expect(change({ smoke: { if: 'always()' } })).toThrow('smoke must need prepare')
})

it('stops at every failed check', () => {
  const change = (name: string, job: Partial<Job>, step: Partial<Step> = {}) => () =>
    assertNoIgnoredFailure({
      ...release,
      jobs: {
        ...release.jobs,
        [name]: { ...release.jobs[name], ...job, steps: release.jobs[name].steps.map((old) => ({ ...old, ...step })) },
      },
    })
  for (const name of readdirSync(FOLDER)) expect(() => assertNoIgnoredFailure(read(name))).not.toThrow()
  expect(change('smoke', {})).not.toThrow()
  expect(change('smoke', { 'continue-on-error': true })).toThrow('continue on error')
  expect(change('smoke', {}, { 'continue-on-error': true })).toThrow('continue on error')
  expect(change('prepare', {}, { if: 'false' })).toThrow('has a condition')
  expect(change('prepare', {}, { run: 'npm test || true' })).toThrow('ignores a failure')
  expect(change('prepare', {}, { run: 'npm test | tee log' })).toThrow('hides a failure')
})

it('starts only after someone typed the version', () => {
  expect(release.on.workflow_dispatch).toMatchObject({ inputs: { version: { required: true, type: 'string' } } })
  const step = release.jobs.prepare.steps.find((candidate) => candidate.env?.TYPED)
  expect(step?.env).toEqual({ TYPED: '${{ inputs.version }}' })
  expect(step?.run).toBe(`test "$TYPED" = "$(node --print 'require("./package.json").version')"`)
  expect(release.jobs.prepare.steps.indexOf(step as Step)).toBe(2)
  expect(JSON.stringify(release).match(/inputs\./g)).toHaveLength(1)
})

it('checks the downloaded programs before it uses them', () => {
  const { prepare, npm } = release.jobs
  const steps = runs(prepare)
  const order = [
    'npm ci',
    'gh release download "v$version"',
    'node scripts/release-files.ts release-files',
    'npm test',
    'npm run pack:npm -- --release-files release-files --output-dir dist/npm',
    'python3 pypi/build_wheels.py release-files dist/wheels',
    'cargo package --locked --list --manifest-path crates/actimate/Cargo.toml',
    'cargo package --locked --manifest-path crates/actimate/Cargo.toml',
  ].map((command) => steps.indexOf(command))
  expect(order).not.toContain(-1)
  expect(order).toEqual([...order].sort((left, right) => left - right))
  expect(runs(npm)).toBe('node scripts/publish-npm.ts --artifact-dir dist/npm')
})

it('installs every package on every platform before it publishes', () => {
  const { prepare, smoke } = release.jobs
  // tests/smoke-runners.test.ts shows that the script asks for all five, unless both
  // Macs have already passed with exactly the same files.
  expect(smoke.strategy?.matrix).toEqual({ runner: '${{ fromJSON(needs.prepare.outputs.runners) }}' })
  expect(smoke['runs-on']).toBe('${{ matrix.runner }}')
  expect(prepare.outputs).toEqual({ runners: '${{ steps.smoke-runners.outputs.runners }}' })
  const packed = prepare.steps.findIndex((step) => step.run?.includes('build_wheels.py'))
  expect(prepare.steps.filter((step) => step.id !== undefined)).toEqual([prepare.steps[packed + 1]])
  expect(prepare.steps[packed + 1]).toEqual({
    name: 'Choose the machines that check the packages',
    id: 'smoke-runners',
    run: 'node scripts/smoke-runners.ts dist >> "$GITHUB_OUTPUT"',
  })
  const node = smoke.steps.find((step) => step.uses?.startsWith('actions/setup-node@'))
  expect(node?.with?.['node-version']).toBe(20)
  for (const command of [
    'node dist/npm/clean-install-smoke.mjs dist/npm',
    'docker run --rm --network none',
    'node:20-bookworm-slim@sha256:',
    'pip install --no-index --find-links dist/wheels actimate',
    'cargo run --locked',
  ]) {
    expect(runs(smoke)).toContain(command)
  }
  expect(readFileSync(join(REPOSITORY_ROOT, 'scripts/clean-install-smoke.mjs'), 'utf8')).not.toContain('--ignore-scripts')
})

it('gives each token to the one step that needs it, and no job more rights than it needs', () => {
  expect(release.permissions).toEqual({ contents: 'read' })
  for (const [name, job] of Object.entries(release.jobs)) {
    expect(job.permissions, name).toEqual(name === 'pypi' ? { 'id-token': 'write' } : undefined)
    const { secret } = PUBLISH_JOBS[name as keyof typeof PUBLISH_JOBS] ?? {}
    const used = [...JSON.stringify(job).matchAll(/secrets\.(\w+)/g)].map((match) => match[1])
    expect(used, name).toEqual(secret ? [secret] : [])
    const withSecret = job.steps.filter((step) => JSON.stringify(step).includes('secrets.'))
    expect(withSecret, name).toEqual(secret ? [job.steps.at(-1)] : [])
  }
  // The jobs with a token run no code of other packages.
  expect(runs(release.jobs.npm)).not.toMatch(/npm (ci|install)/)
  expect(runs(release.jobs.crates).match(/cargo .*/g)).toEqual([
    'cargo publish --locked --no-verify --manifest-path crates/actimate/Cargo.toml',
  ])
})

it('pins every action to a commit and never keeps the token of a checkout', () => {
  const names = readdirSync(FOLDER)
  expect(names.sort()).toEqual(['release.yml', 'test.yml'])
  for (const name of names) {
    const workflow = read(name)
    expect(workflow.permissions).toEqual({ contents: 'read' })
    for (const step of Object.values(workflow.jobs).flatMap((job) => job.steps)) {
      if (!step.uses) continue
      expect(step.uses).toMatch(/^[\w-]+\/[\w-]+@[0-9a-f]{40}$/)
      if (step.uses.toLowerCase().startsWith('actions/checkout@')) {
        expect(step.with).toEqual({ 'persist-credentials': false })
      }
    }
    expect(readFileSync(join(FOLDER, name), 'utf8')).not.toContain('pull_request_target')
  }
})
