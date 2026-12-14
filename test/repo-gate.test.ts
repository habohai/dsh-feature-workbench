/**
 * The gate as a repository asset: the hook installer, the `prepare` wiring and
 * the CI workflow.
 *
 * The hook itself is the interesting part. Git keeps one hooks directory per
 * repository and every worktree shares it, so a link into an agent's throwaway
 * worktree turns the gate off *silently* as soon as that worktree is deleted —
 * the exact failure the installer exists to prevent. The tests below encode that
 * shape, not just "a hook was written".
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

/** Repository root, from `.test-build/test/`. */
const root = fileURLToPath(new URL('../..', import.meta.url))

/** The installer under test. */
const installer = join(root, 'scripts/install-hooks.sh')

/** Temporary directories to delete after the run. */
const created: string[] = []

after(() => {
  for (const directory of created) rmSync(directory, { recursive: true, force: true })
})

/**
 * Run a command and fail the test when it exits non-zero.
 * @param cwd - working directory.
 * @param file - executable.
 * @param args - arguments.
 * @returns the completed result.
 */
function succeed(cwd: string, file: string, args: readonly string[]) {
  const result = spawnSync(file, args, { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, `${file} ${args.join(' ')} failed: ${result.stderr}`)
  return result
}

/**
 * Run `scripts/install-hooks.sh` in a directory.
 * @param cwd - working directory.
 * @returns the completed result, whatever its exit status.
 */
function installHooks(cwd: string) {
  return spawnSync('sh', [installer], { cwd, encoding: 'utf8' })
}

/**
 * Make a scratch directory that is deleted after the run.
 * @param prefix - directory name prefix.
 * @returns the absolute directory.
 */
function scratch(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  created.push(directory)
  return directory
}

/**
 * Make a repository with one commit and an executable `scripts/pre-commit`.
 * @returns the absolute repository path.
 */
function repository(): string {
  const directory = scratch('hook-fixture-')
  mkdirSync(join(directory, 'scripts'), { recursive: true })
  for (const name of ['pre-commit', 'identity.mjs']) {
    const source = join(directory, 'scripts', name)
    writeFileSync(source, readFileSync(join(root, 'scripts', name)), { mode: 0o755 })
    chmodSync(source, 0o755)
  }
  succeed(directory, 'git', ['init', '-q', '-b', 'main'])
  succeed(directory, 'git', ['config', 'user.email', 'dev@fixture.dev'])
  succeed(directory, 'git', ['config', 'user.name', 'dev'])
  succeed(directory, 'git', ['add', '.'])
  succeed(directory, 'git', ['commit', '-qm', 'init'])
  return directory
}

/**
 * Put a stand-in `pnpm` on PATH so a fixture commit stops after the identity
 * gate instead of running the real checks.
 * @returns the directory to prepend to PATH.
 */
function stubPnpm(): string {
  const bin = scratch('hook-bin-')
  const pnpm = join(bin, 'pnpm')
  writeFileSync(pnpm, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  chmodSync(pnpm, 0o755)
  return bin
}

/**
 * Environment for a fixture commit: the developer's environment without the
 * identity overrides that would make the fixture non-deterministic.
 * @param bin - directory with the stand-in `pnpm`.
 * @param overrides - extra environment variables for the commit.
 * @returns the environment for the commit.
 */
function commitEnvironment(bin: string, overrides: Record<string, string> = {}) {
  const environment: Record<string, string> = { ...process.env } as Record<string, string>
  for (const name of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) {
    delete environment[name]
  }
  return { ...environment, PATH: `${bin}:${process.env.PATH ?? ''}`, ...overrides }
}

/**
 * Attempt an empty commit through the installed gate.
 * @param repo - absolute repository path.
 * @param bin - directory with the stand-in `pnpm`.
 * @param subject - commit subject.
 * @param overrides - extra environment variables for the commit.
 * @returns the completed result, whatever its exit status.
 */
function commit(repo: string, bin: string, subject: string, overrides: Record<string, string> = {}) {
  return spawnSync('git', ['commit', '-q', '--allow-empty', '-m', subject], {
    cwd: repo,
    encoding: 'utf8',
    env: commitEnvironment(bin, overrides),
  })
}

/**
 * Attempt an empty commit with the shell utilities the hook needs but without
 * `node` on PATH.
 * @param repo - absolute repository path.
 * @param subject - commit subject.
 * @returns the completed result, whatever its exit status.
 */
function commitWithoutNode(repo: string, subject: string) {
  const bin = scratch('hook-no-node-')
  for (const name of ['git', 'dirname', 'readlink']) {
    const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim()
    assert.ok(found, `${name} not found on PATH`)
    symlinkSync(found, join(bin, name))
  }
  return spawnSync('git', ['commit', '-q', '--allow-empty', '-m', subject], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, PATH: bin },
  })
}

describe('install-hooks.sh', () => {
  test('links both hooks to scripts/pre-commit and says nothing when repeated', () => {
    const repo = repository()

    const first = installHooks(repo)
    assert.equal(first.status, 0, first.stderr)
    assert.match(first.stdout, /linked pre-commit pre-merge-commit/)

    for (const name of ['pre-commit', 'pre-merge-commit']) {
      const hook = join(repo, '.git/hooks', name)
      assert.equal(readlinkSync(hook), '../../scripts/pre-commit', `${name} is not a relative link`)
      assert.equal(realpathSync(hook), realpathSync(join(repo, 'scripts/pre-commit')), `${name} does not reach the source`)
    }

    const second = installHooks(repo)
    assert.equal(second.status, 0)
    assert.equal(second.stdout, '')
    assert.equal(second.stderr, '')
  })

  test('points at a checkout that outlives the worktree it was installed from', () => {
    const repo = repository()
    const worktree = join(scratch('hook-worktree-'), 'checkout')
    succeed(repo, 'git', ['worktree', 'add', '-q', worktree, '-b', 'feature'])

    const result = installHooks(worktree)
    assert.equal(result.status, 0, result.stderr)

    const hook = join(repo, '.git/hooks/pre-commit')
    assert.equal(realpathSync(hook), realpathSync(join(repo, 'scripts/pre-commit')))
    assert.ok(
      !realpathSync(hook).startsWith(realpathSync(worktree)),
      'the shared hook points into the ephemeral worktree and would dangle when it is deleted',
    )
    assert.equal(readlinkSync(join(repo, '.git/hooks/pre-merge-commit')), '../../scripts/pre-commit')
  })

  test('replaces a copied hook instead of leaving two authorities behind', () => {
    const repo = repository()
    assert.equal(installHooks(repo).status, 0)

    const hook = join(repo, '.git/hooks/pre-commit')
    rmSync(hook)
    writeFileSync(hook, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    chmodSync(hook, 0o755)

    const result = installHooks(repo)
    assert.equal(result.status, 0)
    assert.match(result.stdout, /linked pre-commit/)
    assert.equal(realpathSync(hook), realpathSync(join(repo, 'scripts/pre-commit')))
  })

  test('does not fail the install outside a Git work tree', () => {
    const directory = scratch('hook-no-git-')

    const result = installHooks(directory)

    assert.equal(result.status, 0)
    assert.match(result.stderr, /not a Git work tree/)
    assert.deepEqual(readdirSync(directory), [])
  })
})

describe('gate wiring', () => {
  test('prepare installs the hooks on every pnpm install', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>
    }
    assert.match(manifest.scripts?.prepare ?? '', /scripts\/install-hooks\.sh/)
  })

  test('CI runs the same gate on pushes and pull requests', () => {
    const workflow = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')
    assert.match(workflow, /^ {2}push:$/m)
    assert.match(workflow, /^ {2}pull_request:$/m)
    assert.match(workflow, /pnpm install --frozen-lockfile/)
    assert.match(workflow, /pnpm check/)
  })
})

describe('commit identity gate', () => {
  test('a placeholder email is rejected before the commit lands', () => {
    const repo = repository()
    assert.equal(installHooks(repo).status, 0)
    succeed(repo, 'git', ['config', 'user.email', 'test@example.com'])
    succeed(repo, 'git', ['config', 'user.name', 'test'])
    const before = succeed(repo, 'git', ['rev-parse', 'HEAD']).stdout.trim()

    const result = commit(repo, stubPnpm(), 'placeholder')

    assert.notEqual(result.status, 0)
    const output = `${result.stdout}${result.stderr}`
    assert.match(output, /author test <test@example\.com>（来源：repo-local/u)
    assert.match(output, /git config --local --remove-section user/)
    assert.doesNotMatch(output, /unset GIT_AUTHOR_EMAIL/u, 'the placeholder came from config, not env')
    assert.equal(succeed(repo, 'git', ['rev-parse', 'HEAD']).stdout.trim(), before, 'no commit may land')
  })

  test('a reserved .invalid test domain is rejected too', () => {
    const repo = repository()
    assert.equal(installHooks(repo).status, 0)
    succeed(repo, 'git', ['config', 'user.email', 'qa@staging.invalid'])
    const before = succeed(repo, 'git', ['rev-parse', 'HEAD']).stdout.trim()

    const result = commit(repo, stubPnpm(), 'invalid-domain')

    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /qa@staging\.invalid/)
    assert.equal(succeed(repo, 'git', ['rev-parse', 'HEAD']).stdout.trim(), before, 'no commit may land')
  })

  test('a real identity commits normally through the hook', () => {
    const repo = repository()
    assert.equal(installHooks(repo).status, 0)

    const result = commit(repo, stubPnpm(), 'real identity')

    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
    assert.equal(succeed(repo, 'git', ['log', '-1', '--format=%s']).stdout.trim(), 'real identity')
  })

  test('a GIT_AUTHOR_EMAIL placeholder is rejected even when the configured identity is real', () => {
    const repo = repository()
    assert.equal(installHooks(repo).status, 0)
    const before = succeed(repo, 'git', ['rev-parse', 'HEAD']).stdout.trim()

    const result = commit(repo, stubPnpm(), 'author env placeholder', {
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
    })

    assert.notEqual(result.status, 0)
    const output = `${result.stdout}${result.stderr}`
    assert.match(output, /author test <test@example\.com>（来源：env）/u)
    assert.match(output, /unset GIT_AUTHOR_EMAIL/u)
    assert.equal(succeed(repo, 'git', ['rev-parse', 'HEAD']).stdout.trim(), before, 'no commit may land')
  })

  test('a GIT_COMMITTER_EMAIL placeholder is rejected too', () => {
    const repo = repository()
    assert.equal(installHooks(repo).status, 0)
    const before = succeed(repo, 'git', ['rev-parse', 'HEAD']).stdout.trim()

    const result = commit(repo, stubPnpm(), 'committer env placeholder', {
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    })

    assert.notEqual(result.status, 0)
    const output = `${result.stdout}${result.stderr}`
    assert.match(output, /committer test <test@example\.invalid>（来源：env）/u)
    assert.match(output, /unset GIT_COMMITTER_EMAIL/u)
    assert.equal(succeed(repo, 'git', ['rev-parse', 'HEAD']).stdout.trim(), before, 'no commit may land')
  })

  test('a real env override commits even when the config holds a placeholder', () => {
    const repo = repository()
    assert.equal(installHooks(repo).status, 0)
    succeed(repo, 'git', ['config', 'user.email', 'test@example.com'])
    succeed(repo, 'git', ['config', 'user.name', 'test'])

    const result = commit(repo, stubPnpm(), 'real env identity', {
      GIT_AUTHOR_NAME: 'Real Author',
      GIT_AUTHOR_EMAIL: 'author@fixture.dev',
      GIT_COMMITTER_NAME: 'Real Committer',
      GIT_COMMITTER_EMAIL: 'committer@fixture.dev',
    })

    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
    assert.equal(succeed(repo, 'git', ['log', '-1', '--format=%s']).stdout.trim(), 'real env identity')
    assert.equal(succeed(repo, 'git', ['log', '-1', '--format=%ae']).stdout.trim(), 'author@fixture.dev')
    assert.equal(succeed(repo, 'git', ['log', '-1', '--format=%ce']).stdout.trim(), 'committer@fixture.dev')
  })

  test('a command-scope -c user.email placeholder is rejected before the commit lands', () => {
    const repo = repository()
    assert.equal(installHooks(repo).status, 0)
    const before = succeed(repo, 'git', ['rev-parse', 'HEAD']).stdout.trim()

    const result = spawnSync('git', [
      '-c',
      'user.email=test@example.com',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'command scope placeholder',
    ], {
      cwd: repo,
      encoding: 'utf8',
      env: commitEnvironment(stubPnpm()),
    })

    assert.notEqual(result.status, 0)
    const output = `${result.stdout}${result.stderr}`
    assert.match(output, /author dev <test@example\.com>（来源：[^）]*email=command/u)
    assert.match(output, /email=command/u)
    assert.match(output, /-c user\.email/u)
    assert.doesNotMatch(output, /unset GIT_AUTHOR_EMAIL/u)
    assert.equal(succeed(repo, 'git', ['rev-parse', 'HEAD']).stdout.trim(), before, 'no commit may land')
  })

  test('a real committer env override does not hide the placeholder author config fix', () => {
    const repo = repository()
    assert.equal(installHooks(repo).status, 0)
    succeed(repo, 'git', ['config', 'user.email', 'test@example.com'])
    succeed(repo, 'git', ['config', 'user.name', 'test'])
    const globalConfig = join(scratch('hook-global-'), 'gitconfig')
    writeFileSync(globalConfig, '[user]\n\tname = Global Real\n\temail = global@fixture.dev\n')
    const overrides = {
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_COMMITTER_NAME: 'Real Committer',
      GIT_COMMITTER_EMAIL: 'real@fixture.dev',
    }
    const before = succeed(repo, 'git', ['rev-parse', 'HEAD']).stdout.trim()

    const rejected = commit(repo, stubPnpm(), 'placeholder author with real committer env', overrides)

    assert.notEqual(rejected.status, 0)
    const output = `${rejected.stdout}${rejected.stderr}`
    assert.match(output, /author test <test@example\.com>（来源：repo-local/u)
    assert.doesNotMatch(output, /committer .*占位邮箱|占位邮箱.*committer/u)
    assert.match(output, /git config --local --remove-section user/)
    assert.doesNotMatch(output, /unset GIT_AUTHOR_EMAIL/u)
    assert.doesNotMatch(output, /unset GIT_COMMITTER_EMAIL/u)
    assert.equal(succeed(repo, 'git', ['rev-parse', 'HEAD']).stdout.trim(), before, 'no commit may land')

    succeed(repo, 'git', ['config', '--local', '--remove-section', 'user'])
    const repaired = commit(repo, stubPnpm(), 'after the config repair', overrides)
    assert.equal(repaired.status, 0, `${repaired.stdout}${repaired.stderr}`)
    assert.equal(succeed(repo, 'git', ['log', '-1', '--format=%s']).stdout.trim(), 'after the config repair')
  })

  test('the hook refuses the commit when scripts/identity.mjs is missing', () => {
    const repo = repository()
    assert.equal(installHooks(repo).status, 0)
    rmSync(join(repo, 'scripts/identity.mjs'))
    const before = succeed(repo, 'git', ['rev-parse', 'HEAD']).stdout.trim()

    const result = commit(repo, stubPnpm(), 'without identity script')

    assert.notEqual(result.status, 0)
    const output = `${result.stdout}${result.stderr}`
    assert.match(output, /scripts\/identity\.mjs not found/u)
    assert.match(output, /refusing the commit/u)
    assert.equal(succeed(repo, 'git', ['rev-parse', 'HEAD']).stdout.trim(), before, 'no commit may land')
  })

  test('the hook refuses the commit when node is unavailable', () => {
    const repo = repository()
    assert.equal(installHooks(repo).status, 0)
    const before = succeed(repo, 'git', ['rev-parse', 'HEAD']).stdout.trim()

    const result = commitWithoutNode(repo, 'without node')

    assert.notEqual(result.status, 0)
    const output = `${result.stdout}${result.stderr}`
    assert.match(output, /node not found/u)
    assert.match(output, /refusing the commit/u)
    assert.equal(succeed(repo, 'git', ['rev-parse', 'HEAD']).stdout.trim(), before, 'no commit may land')
  })

  test('the hook follows the shared rule file instead of hardcoding it', () => {
    const repo = repository()
    assert.equal(installHooks(repo).status, 0)
    succeed(repo, 'git', ['config', 'user.email', 'test@example.com'])
    succeed(repo, 'git', ['config', 'user.name', 'test'])
    const rules = join(repo, 'scripts/identity.mjs')

    // A rule that accepts everything lets the placeholder commit through:
    // the hook itself is not deciding by its own copy of the rule.
    writeFileSync(rules, 'process.exit(0)\n')
    const allowed = commit(repo, stubPnpm(), 'allowed by the edited rule')
    assert.equal(allowed.status, 0, `${allowed.stdout}${allowed.stderr}`)

    // A rule that rejects everything stops a real identity: the verdict moves
    // with the shared file in both directions.
    writeFileSync(rules, 'process.exit(1)\n')
    succeed(repo, 'git', ['config', 'user.email', 'dev@fixture.dev'])
    const before = succeed(repo, 'git', ['rev-parse', 'HEAD']).stdout.trim()
    const rejected = commit(repo, stubPnpm(), 'rejected by the edited rule')
    assert.notEqual(rejected.status, 0)
    assert.equal(succeed(repo, 'git', ['rev-parse', 'HEAD']).stdout.trim(), before, 'no commit may land')
  })
})
