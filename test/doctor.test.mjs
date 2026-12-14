/**
 * `scripts/doctor.mjs`: the four checks that each came out of an accident.
 *
 * Every case builds a throwaway repository, because the checks are about what
 * the repository *is*, not about what a function returns: a dead `main`, a
 * duplicated `branch.*.merge`, a hook that drifted from `scripts/pre-commit`.
 * The environment handed to Git is cleaned of the variables a hook exports
 * (`GIT_DIR`, `GIT_INDEX_FILE`, ...) — `pnpm check` runs under the pre-commit
 * hook, so without this the fixture commits would land in the real repository.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { cleanEnvironment } from './helpers/clean-environment.mjs'

/** Repository root, from `test/`. */
const root = fileURLToPath(new URL('..', import.meta.url))

/** The script under test. */
const doctor = join(root, 'scripts/doctor.mjs')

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
 * Write a global Git config with one identity.
 * @param name - `user.name`.
 * @param email - `user.email`.
 * @returns the absolute file path.
 */
function globalConfigFile(name, email) {
  const file = join(scratch('doctor-global-'), 'gitconfig')
  writeFileSync(file, `[user]\n\tname = ${name}\n\temail = ${email}\n`)
  return file
}

/**
 * Environment for everything spawned by this file.
 *
 * A controlled global identity keeps "repo-local overrides global" and
 * "falls back to global" deterministic instead of depending on the machine
 * running the tests.
 */
const environment = {
  ...cleanEnvironment(),
  GIT_CONFIG_GLOBAL: globalConfigFile('Global Doctor', 'global-doctor@fixture.dev'),
  GIT_CONFIG_NOSYSTEM: '1',
}

/**
 * Run Git in a directory and fail the test when it exits non-zero.
 * @param cwd - working directory.
 * @param args - arguments after `git`.
 * @returns the captured stdout.
 */
function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, env: environment, encoding: 'utf8' })
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

/**
 * Run the doctor script.
 * @param cwd - working directory.
 * @param args - arguments after the script name.
 * @param env - environment overrides for the child.
 * @returns the finished child process.
 */
function runDoctor(cwd, args = [], env = environment) {
  return spawnSync(process.execPath, [doctor, ...args], { cwd, env, encoding: 'utf8' })
}

/**
 * Link both hooks the way `scripts/install-hooks.sh` does in a plain clone.
 * @param repo - absolute repository path.
 * @param names - hook names to link.
 */
function linkHooks(repo, names = ['pre-commit', 'pre-merge-commit']) {
  for (const name of names) {
    const hook = join(repo, '.git', 'hooks', name)
    rmSync(hook, { force: true })
    symlinkSync('../../scripts/pre-commit', hook)
  }
}

/**
 * Make a repository whose `main` is pushed to an origin and whose hooks are
 * installed the production way (relative links), with an executable
 * `scripts/pre-commit` describing the gate that must not drift.
 * @returns the absolute repository path.
 */
function repository() {
  const base = scratch('doctor-fixture-')
  const origin = join(base, 'origin.git')
  git(base, ['init', '-q', '--bare', origin])

  const repo = join(base, 'repo')
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  const source = join(repo, 'scripts/pre-commit')
  writeFileSync(source, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  chmodSync(source, 0o755)
  const installer = join(repo, 'scripts/install-hooks.sh')
  writeFileSync(installer, readFileSync(join(root, 'scripts/install-hooks.sh')), { mode: 0o755 })
  chmodSync(installer, 0o755)

  git(repo, ['init', '-q', '-b', 'main'])
  git(repo, ['config', 'user.email', 'doctor@fixture.dev'])
  git(repo, ['config', 'user.name', 'doctor'])
  writeFileSync(join(repo, 'README.md'), '# fixture\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'init'])
  git(repo, ['remote', 'add', 'origin', origin])
  git(repo, ['push', '-q', '-u', 'origin', 'main'])
  linkHooks(repo)
  return repo
}

/**
 * Add an empty commit and return nothing.
 * @param repo - absolute repository path.
 * @param message - commit subject.
 */
function emptyCommit(repo, message) {
  git(repo, ['commit', '-q', '--allow-empty', '-m', message])
}

/**
 * Move `origin/main` forward by one commit without moving local `main`.
 * @param repo - absolute repository path.
 */
function advanceOrigin(repo) {
  const initial = git(repo, ['rev-parse', 'refs/remotes/origin/main']).trim()
  git(repo, ['checkout', '-q', '--detach', initial])
  emptyCommit(repo, 'upstream work')
  git(repo, ['push', '-q', 'origin', 'HEAD:main'])
  git(repo, ['fetch', '-q', 'origin'])
  git(repo, ['checkout', '-q', 'main'])
}

/**
 * Exit status and output of a doctor run, for messages.
 * @param result - finished child process.
 * @returns the process output.
 */
function output(result) {
  return `${result.stdout}${result.stderr}`
}

describe('a healthy checkout', () => {
  test('all four checks pass, in order, and the exit code is zero', () => {
    const repo = repository()

    const result = runDoctor(repo)

    assert.equal(result.status, 0, output(result))
    const main = result.stdout.indexOf('main ')
    const upstream = result.stdout.indexOf('upstream ')
    const hooks = result.stdout.indexOf('hooks ')
    const identity = result.stdout.indexOf('identity ')
    assert.ok(main !== -1 && upstream !== -1 && hooks !== -1 && identity !== -1, result.stdout)
    assert.ok(
      main < upstream && upstream < hooks && hooks < identity,
      'the report follows the order of the accidents',
    )
    assert.match(result.stdout, /^main\s+OK\s+main 与 origin\/main 一致/m)
    assert.match(result.stdout, /^upstream\s+OK\b/m)
    assert.match(result.stdout, /^hooks\s+OK\s+pre-commit、pre-merge-commit -> \.\.\/\.\.\/scripts\/pre-commit/m)
    assert.match(result.stdout, /内容与 scripts\/pre-commit 一致/)
    assert.match(
      result.stdout,
      /^identity\s+OK\s+author doctor <doctor@fixture\.dev>（来源：repo-local，覆盖 global）；committer doctor <doctor@fixture\.dev>（来源：repo-local，覆盖 global）$/m,
    )
    assert.match(result.stdout, /doctor: 4 项检查全部通过/)
  })

  test('--json keeps stdout machine readable', () => {
    const repo = repository()

    const result = runDoctor(repo, ['--json'])

    assert.equal(result.status, 0, output(result))
    const report = JSON.parse(result.stdout)
    assert.equal(report.ok, true)
    assert.deepEqual(report.checks.map((check) => check.name), ['main', 'upstream', 'hooks', 'identity'])
    assert.ok(report.checks.every((check) => check.status === 'ok'))
    const identity = report.checks.find((check) => check.name === 'identity')
    assert.equal(
      identity.summary,
      'author doctor <doctor@fixture.dev>（来源：repo-local，覆盖 global）；committer doctor <doctor@fixture.dev>（来源：repo-local，覆盖 global）',
    )
  })

  test('a checkout with core.bare=true is still checked normally', () => {
    // This repository's main checkout has core.bare=true while still holding a
    // working copy, so `git rev-parse --show-toplevel` refuses there. The
    // doctor must find the checkout through `git worktree list` instead.
    const repo = repository()
    git(repo, ['config', 'core.bare', 'true'])

    const result = runDoctor(repo)

    assert.equal(result.status, 0, output(result))
    assert.match(result.stdout, /^hooks\s+OK\b/m)
  })
})

describe('local main drift', () => {
  test('a main commit outside origin/main history fails and names main', () => {
    const repo = repository()
    git(repo, ['checkout', '-q', '-b', 'dead'])
    emptyCommit(repo, 'dead commit')
    git(repo, ['branch', '-f', 'main', 'dead'])

    const result = runDoctor(repo)

    assert.equal(result.status, 1, output(result))
    assert.match(result.stdout, /^main\s+FAIL\s+本地 main 领先 origin\/main 1 个提交/m)
    assert.match(result.stdout, /不在 origin\/main 的历史里/)
    assert.match(result.stdout, /reset --hard origin\/main/)
    assert.match(result.stdout, /doctor: 1\/4 项未通过/)
  })

  test('a behind main fails with the commit count and the fast-forward fix', () => {
    const repo = repository()
    advanceOrigin(repo)

    const result = runDoctor(repo)

    assert.equal(result.status, 1, output(result))
    assert.match(result.stdout, /^main\s+FAIL\s+本地 main 落后 origin\/main 1 个提交/m)
    assert.match(result.stdout, /git checkout main && git merge --ff-only origin\/main/)
  })

  test('a forked main reports both directions', () => {
    const repo = repository()
    git(repo, ['checkout', '-q', '-b', 'local'])
    emptyCommit(repo, 'local work')
    git(repo, ['branch', '-f', 'main', 'local'])
    git(repo, ['checkout', '-q', '-b', 'upstream', 'origin/main'])
    emptyCommit(repo, 'upstream work')
    git(repo, ['push', '-q', 'origin', 'upstream:main'])
    git(repo, ['fetch', '-q', 'origin'])
    git(repo, ['checkout', '-q', 'main'])

    const result = runDoctor(repo)

    assert.equal(result.status, 1, output(result))
    assert.match(result.stdout, /^main\s+FAIL\s+本地 main 与 origin\/main 分叉：领先 1、落后 1 个提交/m)
  })

  test('a missing origin/main is reported as undecidable, not as a crash', () => {
    const repo = repository()
    git(repo, ['update-ref', '-d', 'refs/remotes/origin/main'])

    const result = runDoctor(repo)

    assert.equal(result.status, 1, output(result))
    assert.match(result.stdout, /^main\s+FAIL\s+无法判断：没有 origin\/main/m)
    assert.match(result.stdout, /--fetch/)
    assert.doesNotMatch(result.stdout, /\n\s+at /, 'no stack trace')
  })
})

describe('offline by default', () => {
  test('a dead origin is never contacted without --fetch', () => {
    const repo = repository()
    git(repo, ['remote', 'set-url', 'origin', join(repo, 'no-such-origin.git')])

    const offline = runDoctor(repo)
    assert.equal(offline.status, 0, `${output(offline)}: the default run used the existing origin/main`)
    assert.match(offline.stdout, /^main\s+OK\b/m)

    const online = runDoctor(repo, ['--fetch'])
    assert.equal(online.status, 1, output(online))
    assert.match(online.stdout, /^main\s+FAIL\s+无法判断：git fetch origin 失败/m)
    assert.match(online.stdout, /--fetch/)
    assert.doesNotMatch(online.stdout, /\n\s+at /, 'no stack trace')
  })
})

describe('upstream configuration', () => {
  test('a multi-valued branch.main.merge fails with the replace-all fix', () => {
    const repo = repository()
    git(repo, ['config', '--add', 'branch.main.merge', 'refs/heads/other'])

    const result = runDoctor(repo)

    assert.equal(result.status, 1, output(result))
    assert.match(result.stdout, /^upstream\s+FAIL\s+branch\.main\.merge 有 2 个值/m)
    assert.match(result.stdout, /Cannot rebase onto multiple branches/)
    assert.match(result.stdout, /--replace-all branch\.main\.merge refs\/heads\/main/)
  })

  test('a multi-valued remote on another branch is found too', () => {
    const repo = repository()
    git(repo, ['checkout', '-q', '-b', 'feature'])
    git(repo, ['branch', '--set-upstream-to=origin/main', 'feature'])
    git(repo, ['config', '--add', 'branch.feature.remote', 'upstream'])
    git(repo, ['checkout', '-q', 'main'])

    const result = runDoctor(repo)

    assert.equal(result.status, 1, output(result))
    assert.match(result.stdout, /^upstream\s+FAIL\s+branch\.feature\.remote 有 2 个值/m)
    assert.match(result.stdout, /--replace-all branch\.feature\.remote/)
  })

  test('--json carries the failing check and its fix', () => {
    const repo = repository()
    git(repo, ['config', '--add', 'branch.main.merge', 'refs/heads/other'])

    const result = runDoctor(repo, ['--json'])

    assert.equal(result.status, 1)
    const report = JSON.parse(result.stdout)
    assert.equal(report.ok, false)
    const upstream = report.checks.find((check) => check.name === 'upstream')
    assert.equal(upstream.status, 'fail')
    assert.ok(upstream.fixes.some((fix) => fix.includes('--replace-all branch.main.merge')))
  })
})

describe('hook state', () => {
  test('a missing hook fails and points at the installer', () => {
    const repo = repository()
    rmSync(join(repo, '.git/hooks/pre-commit'))

    const result = runDoctor(repo)

    assert.equal(result.status, 1, output(result))
    assert.match(result.stdout, /^hooks\s+FAIL\s+pre-commit 未安装/m)
    assert.match(result.stdout, /scripts\/install-hooks\.sh/)
  })

  test('a copy that drifted from scripts/pre-commit fails', () => {
    const repo = repository()
    const hook = join(repo, '.git/hooks/pre-commit')
    rmSync(hook)
    writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    chmodSync(hook, 0o755)

    const result = runDoctor(repo)

    assert.equal(result.status, 1, output(result))
    assert.match(result.stdout, /^hooks\s+FAIL\s+pre-commit 是副本/m)
    assert.match(result.stdout, /内容也与 scripts\/pre-commit 不一致/)
  })

  test('a dangling link fails', () => {
    const repo = repository()
    const hook = join(repo, '.git/hooks/pre-merge-commit')
    rmSync(hook)
    symlinkSync('../../scripts/pre-commit-gone', hook)

    const result = runDoctor(repo)

    assert.equal(result.status, 1, output(result))
    assert.match(result.stdout, /^hooks\s+FAIL\s+pre-merge-commit 的链接悬空/m)
  })

  test('a link into a throwaway checkout fails even when the bytes match', () => {
    // The real hazard ticket 01 fixes: the shared hooks point into an agent
    // worktree under /tmp and die silently with it. Identical content is not
    // enough — the target itself must not be disposable.
    const repo = repository()
    const throwaway = scratch('doctor-throwaway-')
    mkdirSync(join(throwaway, 'scripts'), { recursive: true })
    writeFileSync(join(throwaway, 'scripts/pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    chmodSync(join(throwaway, 'scripts/pre-commit'), 0o755)
    const hook = join(repo, '.git/hooks/pre-commit')
    rmSync(hook)
    symlinkSync(join(throwaway, 'scripts/pre-commit'), hook)

    const result = runDoctor(repo)

    assert.equal(result.status, 1, output(result))
    assert.match(result.stdout, /^hooks\s+FAIL\s+pre-commit 指向 .+，不是 scripts\/install-hooks\.sh 会链接到的/m)
  })

  test('a branch worktree that edits scripts/pre-commit is diagnosed and repaired the same way', () => {
    const repo = repository()
    const branchDir = join(scratch('doctor-branch-'), 'checkout')
    git(repo, ['worktree', 'add', '-q', '--detach', branchDir])
    const edited = join(branchDir, 'scripts/pre-commit')
    writeFileSync(edited, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    chmodSync(edited, 0o755)

    // The installer picks the source that outlives worktrees, not this branch's
    // edited copy, so doctor must agree with it instead of reporting a failure
    // whose prescribed fix cannot change the answer.
    const printed = spawnSync('sh', [join(branchDir, 'scripts/install-hooks.sh'), '--print-source'], {
      cwd: branchDir,
      env: environment,
      encoding: 'utf8',
    })
    assert.equal(printed.status, 0, `${printed.stdout}${printed.stderr}`)
    assert.equal(printed.stdout.trim(), realpathSync(join(repo, 'scripts/pre-commit')))
    const healthy = runDoctor(branchDir)
    assert.equal(healthy.status, 0, output(healthy))
    assert.match(healthy.stdout, /^hooks\s+OK\b/m)

    // A hook pointing at the branch's copy is the broken state. Following the
    // reported fix in this very worktree must make doctor pass.
    for (const name of ['pre-commit', 'pre-merge-commit']) {
      const hook = join(repo, '.git', 'hooks', name)
      rmSync(hook, { force: true })
      symlinkSync(edited, hook)
    }
    const broken = runDoctor(branchDir)
    assert.equal(broken.status, 1, output(broken))
    assert.match(broken.stdout, /^hooks\s+FAIL\b/m)

    const installed = spawnSync('sh', [join(branchDir, 'scripts/install-hooks.sh')], {
      cwd: branchDir,
      env: environment,
      encoding: 'utf8',
    })
    assert.equal(installed.status, 0, `${installed.stdout}${installed.stderr}`)
    const repaired = runDoctor(branchDir)
    assert.equal(repaired.status, 0, output(repaired))
    assert.match(repaired.stdout, /^hooks\s+OK\b/m)
  })

  test('an uninstalled gate does not hide behind the other checks', () => {
    const repo = repository()
    rmSync(join(repo, '.git/hooks/pre-commit'))
    rmSync(join(repo, '.git/hooks/pre-merge-commit'))

    const result = runDoctor(repo)

    assert.equal(result.status, 1, output(result))
    assert.match(result.stdout, /pre-commit 未安装/)
    assert.match(result.stdout, /pre-merge-commit 未安装/)
  })
})

describe('invocation', () => {
  test('a hook environment does not redirect the checks to another repository', () => {
    const healthy = repository()
    const broken = repository()
    git(broken, ['config', '--add', 'branch.main.merge', 'refs/heads/other'])

    const result = spawnSync(process.execPath, [doctor], {
      cwd: healthy,
      encoding: 'utf8',
      env: { ...environment, GIT_DIR: join(broken, '.git'), GIT_WORK_TREE: broken, GIT_INDEX_FILE: join(broken, '.git/index') },
    })

    assert.equal(result.status, 0, `${output(result)}: GIT_DIR from a hook must be ignored`)
    assert.match(result.stdout, /doctor: 4 项检查全部通过/)
  })

  test('outside a Git work tree it says so and exits non-zero', () => {
    const directory = scratch('doctor-no-git-')

    const result = runDoctor(directory)

    assert.equal(result.status, 1, output(result))
    assert.match(output(result), /不是一个 Git 仓库/)
  })

  test('--help prints usage and succeeds', () => {
    const result = runDoctor(root, ['--help'])

    assert.equal(result.status, 0, output(result))
    assert.match(result.stdout, /用法: pnpm run doctor/)
  })

  test('package.json wires pnpm run doctor to the script', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

    assert.equal(manifest.scripts.doctor, 'node scripts/doctor.mjs')
  })

  test('an unknown option exits with a usage error', () => {
    const result = runDoctor(root, ['--nope'])

    assert.equal(result.status, 2, output(result))
    assert.match(result.stderr, /unknown option: --nope/)
  })
})

describe('commit identity', () => {
  test('a repo-local override is printed and marked as overriding global', () => {
    const repo = repository()
    git(repo, ['config', 'user.email', 'override@fixture.dev'])

    const result = runDoctor(repo)

    assert.equal(result.status, 0, output(result))
    assert.match(
      result.stdout,
      /^identity\s+OK\s+author doctor <override@fixture\.dev>（来源：repo-local，覆盖 global）；committer doctor <override@fixture\.dev>（来源：repo-local，覆盖 global）$/m,
    )
  })

  test('a placeholder repo-local email fails with the remove-section fix, and following it passes', () => {
    const repo = repository()
    git(repo, ['config', 'user.email', 'test@example.com'])
    git(repo, ['config', 'user.name', 'test'])

    const result = runDoctor(repo)

    assert.equal(result.status, 1, output(result))
    assert.match(
      result.stdout,
      /^identity\s+FAIL\s+占位邮箱不会被 GitHub 归属到你的账号：author test <test@example\.com>（来源：repo-local，覆盖 global）；committer test <test@example\.com>（来源：repo-local，覆盖 global）$/m,
    )
    assert.match(result.stdout, /git config --local --remove-section user/)
    assert.match(result.stdout, /doctor: 1\/4 项未通过/)

    git(repo, ['config', '--local', '--remove-section', 'user'])
    const repaired = runDoctor(repo)
    assert.equal(repaired.status, 0, output(repaired))
    assert.match(
      repaired.stdout,
      /^identity\s+OK\s+author Global Doctor <global-doctor@fixture\.dev>（来源：global）；committer Global Doctor <global-doctor@fixture\.dev>（来源：global）$/m,
    )
  })

  test('a placeholder global email fails with the global fix instead of the repo-local one', () => {
    const repo = repository()
    git(repo, ['config', '--local', '--remove-section', 'user'])
    const globalConfig = globalConfigFile('Test', 'test@example.invalid')

    const result = runDoctor(repo, [], { ...environment, GIT_CONFIG_GLOBAL: globalConfig })

    assert.equal(result.status, 1, output(result))
    assert.match(
      result.stdout,
      /^identity\s+FAIL\s+占位邮箱.*author Test <test@example\.invalid>（来源：global）；committer Test <test@example\.invalid>（来源：global）$/m,
    )
    assert.match(result.stdout, /git config --global user\.email/)
    assert.doesNotMatch(result.stdout, /--remove-section user/m)
  })

  test('a placeholder from the system config fails with the system fix', () => {
    const repo = repository()
    git(repo, ['config', '--local', '--remove-section', 'user'])
    const emptyGlobal = join(scratch('doctor-global-empty-'), 'gitconfig')
    writeFileSync(emptyGlobal, '')
    const systemConfig = join(scratch('doctor-system-'), 'gitconfig')
    writeFileSync(systemConfig, '[user]\n\tname = System Placeholder\n\temail = system@example.com\n')
    const systemEnvironment = { ...environment, GIT_CONFIG_GLOBAL: emptyGlobal, GIT_CONFIG_SYSTEM: systemConfig }
    delete systemEnvironment.GIT_CONFIG_NOSYSTEM

    const result = runDoctor(repo, [], systemEnvironment)

    assert.equal(result.status, 1, output(result))
    assert.match(
      result.stdout,
      /^identity\s+FAIL\s+占位邮箱.*author System Placeholder <system@example\.com>（来源：system）；committer System Placeholder <system@example\.com>（来源：system）$/m,
    )
    assert.match(result.stdout, /git config --system user\.email/)
    assert.doesNotMatch(result.stdout, /--remove-section user/m)
  })

  test('a missing identity is reported without failing, matching the hook', () => {
    const repo = repository()
    git(repo, ['config', '--local', '--remove-section', 'user'])
    const emptyGlobal = join(scratch('doctor-global-empty-'), 'gitconfig')
    writeFileSync(emptyGlobal, '')

    const result = runDoctor(repo, [], { ...environment, GIT_CONFIG_GLOBAL: emptyGlobal })

    assert.equal(result.status, 0, output(result))
    assert.match(
      result.stdout,
      /^identity\s+OK\s+author \(未设置\) <\(未设置\)>（来源：未配置）；committer \(未设置\) <\(未设置\)>（来源：未配置）$/m,
    )
    assert.doesNotMatch(result.stdout, /修法:/u)
  })

  test('--json carries the identity check, its summary and its fixes', () => {
    const repo = repository()
    git(repo, ['config', 'user.email', 'test@example.com'])

    const result = runDoctor(repo, ['--json'])

    assert.equal(result.status, 1)
    const report = JSON.parse(result.stdout)
    assert.equal(report.ok, false)
    assert.deepEqual(report.checks.map((check) => check.name), ['main', 'upstream', 'hooks', 'identity'])
    const identity = report.checks.find((check) => check.name === 'identity')
    assert.equal(identity.status, 'fail')
    assert.match(
      identity.summary,
      /^占位邮箱不会被 GitHub 归属到你的账号：author doctor <test@example\.com>/,
    )
    assert.ok(identity.fixes.includes('git config --local --remove-section user'))
  })

  test('a GIT_AUTHOR_EMAIL placeholder fails and names the env repair', () => {
    const repo = repository()

    const result = runDoctor(repo, [], {
      ...environment,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
    })

    assert.equal(result.status, 1, output(result))
    assert.match(
      result.stdout,
      /^identity\s+FAIL\s+占位邮箱不会被 GitHub 归属到你的账号：author test <test@example\.com>（来源：env）$/m,
    )
    assert.match(result.stdout, /unset GIT_AUTHOR_EMAIL/)
    assert.doesNotMatch(result.stdout, /--remove-section user/m)
    assert.match(result.stdout, /doctor: 1\/4 项未通过/)
  })

  test('a GIT_COMMITTER_EMAIL placeholder fails and names the committer', () => {
    const repo = repository()

    const result = runDoctor(repo, [], {
      ...environment,
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    })

    assert.equal(result.status, 1, output(result))
    assert.match(
      result.stdout,
      /^identity\s+FAIL\s+占位邮箱不会被 GitHub 归属到你的账号：committer test <test@example\.invalid>（来源：env）$/m,
    )
    assert.match(result.stdout, /unset GIT_COMMITTER_EMAIL/)
  })

  test('a real env identity passes while the configured identity is a placeholder', () => {
    const repo = repository()
    git(repo, ['config', 'user.email', 'test@example.com'])
    git(repo, ['config', 'user.name', 'test'])

    const result = runDoctor(repo, [], {
      ...environment,
      GIT_AUTHOR_NAME: 'Real Author',
      GIT_AUTHOR_EMAIL: 'author@fixture.dev',
      GIT_COMMITTER_NAME: 'Real Committer',
      GIT_COMMITTER_EMAIL: 'committer@fixture.dev',
    })

    assert.equal(result.status, 0, output(result))
    assert.match(
      result.stdout,
      /^identity\s+OK\s+author Real Author <author@fixture\.dev>（来源：env）；committer Real Committer <committer@fixture\.dev>（来源：env）$/m,
    )
  })

  test('a command-scope config override is shown as command and fails on a placeholder', () => {
    const repo = repository()

    const result = runDoctor(repo, [], {
      ...environment,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'user.email',
      GIT_CONFIG_VALUE_0: 'cmd@example.com',
    })

    assert.equal(result.status, 1, output(result))
    assert.match(result.stdout, /^identity\s+FAIL\s+占位邮箱.*email=command/m)
    assert.match(result.stdout, /-c user\.email/u)
    assert.match(result.stdout, /GIT_CONFIG_COUNT/u)
  })

  test('a worktree-level placeholder is shown as worktree and repaired there', () => {
    const repo = repository()
    git(repo, ['config', 'extensions.worktreeConfig', 'true'])
    git(repo, ['config', '--worktree', 'user.email', 'worktree@example.com'])

    const result = runDoctor(repo)

    assert.equal(result.status, 1, output(result))
    assert.match(result.stdout, /^identity\s+FAIL\s+占位邮箱.*email=worktree/m)
    assert.match(result.stdout, /git config --worktree user\.email/)
    assert.doesNotMatch(result.stdout, /--remove-section user/m)
  })

  test('--json carries the effective author and committer with their sources', () => {
    const repo = repository()

    const result = runDoctor(repo, ['--json'], {
      ...environment,
      GIT_AUTHOR_NAME: 'Env Author',
      GIT_AUTHOR_EMAIL: 'author@fixture.dev',
    })

    assert.equal(result.status, 0, output(result))
    const report = JSON.parse(result.stdout)
    const identity = report.checks.find((check) => check.name === 'identity')
    assert.match(identity.summary, /author Env Author <author@fixture\.dev>（来源：env）/u)
    assert.match(identity.summary, /committer doctor <doctor@fixture\.dev>（来源：repo-local，覆盖 global）/u)
    assert.deepEqual(identity.identity.author.name, { value: 'Env Author', source: 'env' })
    assert.deepEqual(identity.identity.author.email, { value: 'author@fixture.dev', source: 'env' })
    assert.deepEqual(identity.identity.committer.email, { value: 'doctor@fixture.dev', source: 'repo-local' })
  })

  test('--json reports a repo-local placeholder even when git exported the author env', () => {
    const repo = repository()
    git(repo, ['config', 'user.email', 'test@example.com'])
    git(repo, ['config', 'user.name', 'test'])

    const result = runDoctor(repo, ['--json'], {
      ...environment,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
    })

    assert.equal(result.status, 1, output(result))
    const report = JSON.parse(result.stdout)
    const identity = report.checks.find((check) => check.name === 'identity')
    assert.equal(identity.status, 'fail')
    assert.match(identity.summary, /author test <test@example\.com>（来源：repo-local/u)
    assert.deepEqual(identity.identity.author.email, { value: 'test@example.com', source: 'repo-local' })
    assert.ok(identity.fixes.includes('git config --local --remove-section user'))
    assert.ok(
      !identity.fixes.some((fix) => fix.includes('unset GIT_AUTHOR_EMAIL')),
      `an exported author env is not the repair: ${identity.fixes.join('; ')}`,
    )
  })
})

describe('documentation', () => {
  test('no doctor text still counts three checks', () => {
    const source = readFileSync(join(root, 'scripts/doctor.mjs'), 'utf8')
    assert.doesNotMatch(source, /三条|三项|三件/u)
  })

  test('README and USAGE describe the identity check alongside the others', () => {
    const readme = readFileSync(join(root, 'README.md'), 'utf8')
    const usage = readFileSync(join(root, 'docs/USAGE.md'), 'utf8')

    assert.match(readme, /检查四件/u, 'README still counts three doctor checks')
    assert.doesNotMatch(readme, /检查三件/u)
    assert.match(readme, /提交身份/u)
    assert.match(readme, /system \/ global \/ repo-local \/ worktree/u)
    assert.match(readme, /\(未设置\)/u)
    assert.match(usage, /提交身份/u)
    assert.match(usage, /identity/u)
    assert.match(usage, /system \/ global \/ repo-local \/ worktree/u)
    assert.match(usage, /\(未设置\)/u)
  })

  test('README and USAGE describe the effective ident and the --author limit', () => {
    const readme = readFileSync(join(root, 'README.md'), 'utf8')
    const usage = readFileSync(join(root, 'docs/USAGE.md'), 'utf8')

    for (const [file, text] of [['README.md', readme], ['docs/USAGE.md', usage]]) {
      const prose = text.replace(/`/gu, '').replace(/\s+/gu, ' ')
      // The range is the effective ident Git actually uses, including the env
      // overrides — not simply "some config exists".
      assert.match(
        prose,
        /(?:身份检查读的是|检查的是) Git 实际生效的 ident/u,
        `${file} does not say the check judges the effective ident Git uses`,
      )
      assert.match(
        prose,
        /GIT_AUTHOR_EMAIL \/ GIT_COMMITTER_EMAIL 等 ?(?:环境覆盖也算生效身份|env 覆盖也参与)/u,
        `${file} does not say env overrides are part of the effective identity`,
      )
      // And it says explicitly that the one-shot --author override is outside
      // the pre-commit check's reach, so the doc cannot read as "covered".
      assert.match(
        prose,
        /git commit --author=… 这类[^。]*pre-commit 进程继承不到[^。]*不在(?:本轮)?(?:检查|拦截)范围内/u,
        `${file} does not state that --author is outside the pre-commit check`,
      )
    }
  })
})
