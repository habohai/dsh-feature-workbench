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
import { cleanEnvironment } from './helpers/clean-environment.mjs'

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
  const run = (args) => {
    const result = spawnSync('git', args, { cwd, env: environment, encoding: 'utf8' })
    return {
      status: result.status ?? -1,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    }
  }
  return { run, environment }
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

    assert.equal(identity.author.email.value, 'system@example.com')
    assert.equal(identity.author.email.source, 'system')
    assert.equal(identity.committer.email.value, 'system@example.com')
    assert.equal(identity.committer.email.source, 'system')
    const verdict = evaluateIdentity(identity)
    assert.equal(verdict.ok, false)
    assert.equal(
      verdict.summary,
      '占位邮箱不会被 GitHub 归属到你的账号：author System Placeholder <system@example.com>（来源：system）；committer System Placeholder <system@example.com>（来源：system）',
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

    assert.equal(identity.author.email.value, 'worktree@example.com')
    assert.equal(identity.author.email.source, 'worktree')
    assert.equal(identity.committer.email.value, 'worktree@example.com')
    assert.equal(identity.committer.email.source, 'worktree')
    const verdict = evaluateIdentity(identity)
    assert.equal(verdict.ok, false)
    assert.match(verdict.summary, /来源：name=repo-local，email=worktree/u)
    assert.deepEqual(verdict.fixes, ['git config --worktree user.email <你的真实邮箱>'])
  })

  test('an unknown source points at show-origin to locate the effective value', () => {
    const unknown = {
      name: { value: 'Someone', source: 'other', local: undefined, global: undefined },
      email: { value: 'test@example.com', source: 'other', local: undefined, global: undefined },
    }
    const verdict = evaluateIdentity({
      author: unknown,
      committer: unknown,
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
      summary: 'author (未设置) <(未设置)>（来源：未配置）；committer (未设置) <(未设置)>（来源：未配置）',
      fixes: [],
    })
  })

  test('a GIT_AUTHOR_EMAIL placeholder fails even when the configured identity is real', () => {
    const environment = {
      ...cleanEnvironment(),
      GIT_CONFIG_GLOBAL: configFile('[user]\n\tname = Global Name\n\temail = global@fixture.dev\n'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
    }
    const cwd = repository(environment)
    git(cwd, environment, ['config', 'user.name', 'Repo Name'])
    git(cwd, environment, ['config', 'user.email', 'repo@fixture.dev'])

    const identity = readIdentity(runner(cwd, environment))

    assert.equal(identity.author.name.value, 'test')
    assert.equal(identity.author.name.source, 'env')
    assert.equal(identity.author.email.value, 'test@example.com')
    assert.equal(identity.author.email.source, 'env')
    assert.equal(identity.committer.email.value, 'repo@fixture.dev')
    assert.equal(identity.committer.email.source, 'repo-local')
    const verdict = evaluateIdentity(identity)
    assert.equal(verdict.ok, false)
    assert.match(verdict.summary, /author test <test@example\.com>（来源：env）/u)
    assert.doesNotMatch(verdict.summary, /committer/u)
    assert.deepEqual(verdict.fixes, ['unset GIT_AUTHOR_EMAIL'])
  })

  test('a GIT_COMMITTER_EMAIL placeholder is named as the committer and repaired in its env', () => {
    const environment = {
      ...cleanEnvironment(),
      GIT_CONFIG_GLOBAL: configFile('[user]\n\tname = Global Name\n\temail = global@fixture.dev\n'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    }
    const cwd = repository(environment)
    git(cwd, environment, ['config', 'user.name', 'Repo Name'])
    git(cwd, environment, ['config', 'user.email', 'repo@fixture.dev'])

    const identity = readIdentity(runner(cwd, environment))
    const verdict = evaluateIdentity(identity)

    assert.equal(identity.author.email.source, 'repo-local')
    assert.equal(identity.committer.email.value, 'test@example.invalid')
    assert.equal(identity.committer.email.source, 'env')
    assert.equal(verdict.ok, false)
    assert.match(verdict.summary, /committer test <test@example\.invalid>（来源：env）/u)
    assert.deepEqual(verdict.fixes, ['unset GIT_COMMITTER_EMAIL'])
  })

  test('a real env override passes while the config still holds a placeholder', () => {
    const environment = {
      ...cleanEnvironment(),
      GIT_CONFIG_GLOBAL: configFile(''),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Real Author',
      GIT_AUTHOR_EMAIL: 'author@fixture.dev',
      GIT_COMMITTER_NAME: 'Real Committer',
      GIT_COMMITTER_EMAIL: 'committer@fixture.dev',
    }
    const cwd = repository(environment)
    git(cwd, environment, ['config', 'user.name', 'test'])
    git(cwd, environment, ['config', 'user.email', 'test@example.com'])

    const verdict = evaluateIdentity(readIdentity(runner(cwd, environment)))

    assert.equal(verdict.ok, true)
    assert.match(verdict.summary, /author Real Author <author@fixture\.dev>（来源：env）/u)
    assert.match(verdict.summary, /committer Real Committer <committer@fixture\.dev>（来源：env）/u)
  })

  test('the EMAIL fallback Git uses is reported as env and judged too', () => {
    const environment = {
      ...cleanEnvironment(),
      GIT_CONFIG_GLOBAL: configFile(''),
      GIT_CONFIG_NOSYSTEM: '1',
      EMAIL: 'env@example.com',
    }
    const cwd = repository(environment)

    const identity = readIdentity(runner(cwd, environment))

    assert.equal(identity.author.email.value, 'env@example.com')
    assert.equal(identity.author.email.source, 'env')
    assert.equal(identity.committer.email.value, 'env@example.com')
    assert.equal(identity.committer.email.source, 'env')
    const verdict = evaluateIdentity(identity)
    assert.equal(verdict.ok, false)
    assert.deepEqual(verdict.fixes, ['unset EMAIL'])
  })

  test('a command-scope config override is reported as command', () => {
    const environment = {
      ...cleanEnvironment(),
      GIT_CONFIG_GLOBAL: configFile('[user]\n\tname = Global Name\n\temail = global@fixture.dev\n'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'user.email',
      GIT_CONFIG_VALUE_0: 'cmd@example.com',
    }
    const cwd = repository(environment)
    git(cwd, environment, ['config', 'user.name', 'Repo Name'])
    git(cwd, environment, ['config', 'user.email', 'repo@fixture.dev'])

    const identity = readIdentity(runner(cwd, environment))
    const verdict = evaluateIdentity(identity)

    assert.equal(identity.author.email.value, 'cmd@example.com')
    assert.equal(identity.author.email.source, 'command')
    assert.equal(identity.committer.email.source, 'command')
    assert.equal(verdict.ok, false)
    assert.match(verdict.summary, /email=command/u)
    assert.match(verdict.fixes[0], /-c user\.email|-c user\.email=…|GIT_CONFIG/u)
  })

  test('the author variables Git exports to a hook stay attributed to the config layer', () => {
    const environment = {
      ...cleanEnvironment(),
      GIT_CONFIG_GLOBAL: configFile('[user]\n\tname = Global Name\n\temail = global@fixture.dev\n'),
      GIT_CONFIG_NOSYSTEM: '1',
      // `git commit` exports the resolved author to pre-commit, even when the
      // value came from config. The layer is the one that supplied the value.
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
    }
    const cwd = repository(environment)
    git(cwd, environment, ['config', 'user.name', 'test'])
    git(cwd, environment, ['config', 'user.email', 'test@example.com'])

    const identity = readIdentity(runner(cwd, environment))
    const verdict = evaluateIdentity(identity)

    assert.equal(identity.author.name.source, 'repo-local')
    assert.equal(identity.author.email.source, 'repo-local')
    assert.equal(verdict.ok, false)
    assert.deepEqual(verdict.fixes, ['git config --local --remove-section user'])
  })

  test('git -c exports command-scope values to the hook without turning them into env', () => {
    const environment = {
      ...cleanEnvironment(),
      GIT_CONFIG_GLOBAL: configFile(''),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'user.email',
      GIT_CONFIG_VALUE_0: 'cmd@example.com',
      GIT_AUTHOR_NAME: 'Repo Name',
      GIT_AUTHOR_EMAIL: 'cmd@example.com',
    }
    const cwd = repository(environment)
    git(cwd, environment, ['config', 'user.name', 'Repo Name'])
    git(cwd, environment, ['config', 'user.email', 'repo@fixture.dev'])

    const identity = readIdentity(runner(cwd, environment))
    const verdict = evaluateIdentity(identity)

    assert.equal(identity.author.name.source, 'repo-local')
    assert.equal(identity.author.email.source, 'command')
    assert.equal(identity.committer.email.source, 'command')
    assert.equal(verdict.ok, false)
    assert.match(verdict.summary, /author Repo Name <cmd@example\.com>（来源：name=repo-local，email=command）/u)
    assert.match(verdict.fixes[0], /-c user\.email/u)
    assert.ok(!verdict.fixes.some((fix) => fix.includes('unset GIT_AUTHOR_EMAIL')), verdict.fixes.join('; '))
  })

  test('a real committer env override leaves only the config repair for the placeholder author', () => {
    const environment = {
      ...cleanEnvironment(),
      GIT_CONFIG_GLOBAL: configFile('[user]\n\tname = Global Name\n\temail = global@fixture.dev\n'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Real Committer',
      GIT_COMMITTER_EMAIL: 'real@fixture.dev',
    }
    const cwd = repository(environment)
    git(cwd, environment, ['config', 'user.name', 'test'])
    git(cwd, environment, ['config', 'user.email', 'test@example.com'])

    const identity = readIdentity(runner(cwd, environment))
    const verdict = evaluateIdentity(identity)

    assert.equal(identity.author.email.source, 'repo-local')
    assert.equal(identity.committer.email.value, 'real@fixture.dev')
    assert.equal(identity.committer.email.source, 'env')
    assert.equal(verdict.ok, false)
    assert.deepEqual(verdict.fixes, ['git config --local --remove-section user'])
  })
})
