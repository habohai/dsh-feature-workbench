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
  const source = join(directory, 'scripts/pre-commit')
  writeFileSync(source, readFileSync(join(root, 'scripts/pre-commit')), { mode: 0o755 })
  chmodSync(source, 0o755)
  succeed(directory, 'git', ['init', '-q', '-b', 'main'])
  succeed(directory, 'git', ['config', 'user.email', 'test@example.com'])
  succeed(directory, 'git', ['config', 'user.name', 'test'])
  succeed(directory, 'git', ['add', '.'])
  succeed(directory, 'git', ['commit', '-qm', 'init'])
  return directory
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
