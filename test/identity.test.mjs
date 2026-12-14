/**
 * The placeholder commit identity rule and its two consumers.
 *
 * The pre-commit hook and `pnpm run doctor` must make the same decision from
 * one definition. These tests pin the rule's domain boundary and that both
 * consumers delegate to `scripts/identity.mjs` instead of carrying a copy.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { evaluateIdentity, isPlaceholderEmail, readIdentity } from '../scripts/identity.mjs'

/** Repository root, from `test/`. */
const root = fileURLToPath(new URL('..', import.meta.url))

/** Temporary directories to delete after the run. */
const created = []

after(() => {
  for (const directory of created) rmSync(directory, { recursive: true, force: true })
})

/**
 * Make a scratch directory that is deleted after the run.
 * @param prefix - directory name prefix.
 * @returns the absolute directory.
 */
function scratch(prefix) {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  created.push(directory)
  return directory
}

/**
 * Environment for the Git commands the tests run.
 *
 * `pnpm check` runs under the pre-commit hook, so a fixture commit would
 * otherwise be written into the plugin repository. `git rev-parse
 * --local-env-vars` is the same list `scripts/pre-commit` clears.
 * @returns a copy of the environment without Git's repository variables.
 */
function cleanEnvironment() {
  const environment = { ...process.env }
  const listing = spawnSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8', env: environment })
  for (const name of (listing.stdout ?? '').split('\n')) {
    if (name) delete environment[name]
  }
  return environment
}

/**
 * Write a Git config file.
 * @param content - file contents.
 * @returns the absolute file path.
 */
function configFile(content) {
  const file = join(scratch('identity-config-'), 'gitconfig')
  writeFileSync(file, content)
  return file
}

/**
 * Run Git in a directory and fail the test when it exits non-zero.
 * @param cwd - working directory.
 * @param environment - environment for Git.
 * @param args - arguments after `git`.
 * @returns the completed result.
 */
function git(cwd, environment, args) {
  const result = spawnSync('git', args, { cwd, env: environment, encoding: 'utf8' })
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`)
  return result
}

/**
 * Create an empty repository.
 * @param environment - environment for Git.
 * @returns the absolute repository path.
 */
function repository(environment) {
  const cwd = scratch('identity-repo-')
  git(cwd, environment, ['init', '-q', '-b', 'main'])
  return cwd
}

/**
 * A Git runner for `readIdentity`, scoped to one fixture.
 * @param cwd - working directory.
 * @param environment - environment for Git.
 * @returns a runner that never throws.
 */
function runner(cwd, environment) {
  return (args) => {
    const result = spawnSync('git', args, { cwd, env: environment, encoding: 'utf8' })
    return {
      status: result.status ?? -1,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    }
  }
}

describe('placeholder email rule', () => {
  test('reserved example and test domains are placeholders', () => {
    for (const email of [
      'test@example.com',
      'test@example.net',
      'test@example.org',
      'dev@sub.example.com',
      'dev@staging.invalid',
      'qa@demo.test',
      'qa@demo.example',
      'root@localhost',
      'root@dev.localhost',
      'Test@EXAMPLE.COM',
    ]) {
      assert.equal(isPlaceholderEmail(email), true, `${email} should be a placeholder`)
    }
  })

  test('real addresses that merely contain a reserved word are allowed', () => {
    for (const email of [
      'habo.hai@icloud.com',
      'dev@company.dev',
      'user@myexample.com',
      'user@example-company.com',
      'user@invalid-company.com',
      'user@test.cn',
    ]) {
      assert.equal(isPlaceholderEmail(email), false, `${email} should be allowed`)
    }
  })
})

describe('one rule shared by the gate and doctor', () => {
  test('the hook and doctor both use scripts/identity.mjs', () => {
    const hook = readFileSync(join(root, 'scripts/pre-commit'), 'utf8')
    const doctor = readFileSync(join(root, 'scripts/doctor.mjs'), 'utf8')
    assert.match(hook, /identity\.mjs/u)
    assert.match(doctor, /from '\.\/identity\.mjs'/u)
  })

  test('neither consumer carries its own reserved-domain list', () => {
    for (const file of ['scripts/pre-commit', 'scripts/doctor.mjs']) {
      const source = readFileSync(join(root, file), 'utf8')
      assert.doesNotMatch(source, /example\.com/u, `${file} repeats the placeholder domains`)
      assert.doesNotMatch(source, /['"]invalid['"]|\.invalid/u, `${file} repeats the placeholder domains`)
      assert.doesNotMatch(source, /PLACEHOLDER_DOMAINS/u, `${file} repeats the placeholder domains`)
    }
  })

  test('doctor takes the hook-free environment from identity.mjs instead of stripping it again', () => {
    const doctor = readFileSync(join(root, 'scripts/doctor.mjs'), 'utf8')
    assert.match(doctor, /hookFreeEnvironment/u)
    assert.doesNotMatch(doctor, /function hookFreeEnvironment/u, 'doctor repeats the environment stripping')
  })
})

describe('identity sources and repairs', () => {
  test('a system-level placeholder is reported as system and repaired in the system config', () => {
    const clean = cleanEnvironment()
    const system = configFile('[user]\n\tname = System Placeholder\n\temail = system@example.com\n')
    const global = configFile('')
    const environment = { ...clean, GIT_CONFIG_SYSTEM: system, GIT_CONFIG_GLOBAL: global }
    delete environment.GIT_CONFIG_NOSYSTEM
    const cwd = repository(environment)

    const identity = readIdentity(runner(cwd, environment))

    assert.equal(identity.email.value, 'system@example.com')
    assert.equal(identity.email.source, 'system')
    const verdict = evaluateIdentity(identity)
    assert.equal(verdict.ok, false)
    assert.equal(
      verdict.summary,
      '占位邮箱不会被 GitHub 归属到你的账号：System Placeholder <system@example.com>（来源：system）',
    )
    assert.deepEqual(verdict.fixes, ['git config --system user.email <你的真实邮箱>'])
  })

  test('a worktree-level placeholder is reported as worktree and repaired there', () => {
    const clean = cleanEnvironment()
    const global = configFile('[user]\n\tname = Global Name\n\temail = global@fixture.dev\n')
    const environment = { ...clean, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1' }
    const cwd = repository(environment)
    git(cwd, environment, ['config', 'user.name', 'Repo Name'])
    git(cwd, environment, ['config', 'user.email', 'repo@fixture.dev'])
    git(cwd, environment, ['config', 'extensions.worktreeConfig', 'true'])
    git(cwd, environment, ['config', '--worktree', 'user.email', 'worktree@example.com'])

    const identity = readIdentity(runner(cwd, environment))

    assert.equal(identity.email.value, 'worktree@example.com')
    assert.equal(identity.email.source, 'worktree')
    const verdict = evaluateIdentity(identity)
    assert.equal(verdict.ok, false)
    assert.match(verdict.summary, /来源：name=repo-local，email=worktree/u)
    assert.deepEqual(verdict.fixes, ['git config --worktree user.email <你的真实邮箱>'])
  })

  test('an unknown source points at show-origin to locate the effective value', () => {
    const verdict = evaluateIdentity({
      name: { value: 'Someone', source: 'other', local: undefined, global: undefined },
      email: { value: 'test@example.com', source: 'other', local: undefined, global: undefined },
    })

    assert.equal(verdict.ok, false)
    assert.deepEqual(verdict.fixes, ['git config --show-origin --get user.email'])
  })

  test('an unset identity is reported, not failed', () => {
    const environment = { ...cleanEnvironment(), GIT_CONFIG_GLOBAL: configFile(''), GIT_CONFIG_NOSYSTEM: '1' }
    const cwd = repository(environment)

    const verdict = evaluateIdentity(readIdentity(runner(cwd, environment)))

    assert.deepEqual(verdict, {
      ok: true,
      summary: '(未设置) <(未设置)>（来源：未配置）',
      fixes: [],
    })
  })
})
