#!/usr/bin/env node
/**
 * `pnpm doctor`: the four environment checks that each came out of an accident.
 *
 * 1. `main` once sat on a dead commit that emptied `src/` for a whole day,
 *    because nobody compared the local branch with `origin/main`. A stale or
 *    forked `main` is reported with commit counts and the branch number, not
 *    just "different".
 * 2. `.git/config` had two `[branch "main"]` sections with a `merge` each, and
 *    `git pull` died with `Cannot rebase onto multiple branches`. Multi-valued
 *    upstream keys are reported with the exact `git config --replace-all` that
 *    collapses them.
 * 3. A hook that is missing or broken is skipped *silently* by Git. Ticket 01
 *    installs `scripts/pre-commit` as shared relative links, never copies, so
 *    the check asks `scripts/install-hooks.sh --print-source` which file the
 *    links must resolve to and compares it byte for byte. Asking the installer
 *    keeps the diagnosis and its repair on one definition of the source: a
 *    branch that edits `scripts/pre-commit` is not the shared source, so it
 *    cannot produce a failure whose prescribed fix leaves the failure in place.
 *    A copy is already a failure: it is the drift the links exist to prevent.
 * 4. A shared `.git/config` carried a repo-local `[user]` override to a
 *    placeholder address, so every local gate stayed green while the commits
 *    landed outside the author's account. `identity` prints the effective
 *    `name <email>` and its source (repo-local / global), shows a repo-local
 *    override of global, and fails on a placeholder address using the same
 *    rule as the pre-commit hook (`scripts/identity.mjs`).
 *
 * The script is offline by default. It trusts the `origin/main` ref that is
 * already on disk and only touches the network with `--fetch`, because a
 * doctor that needs the network is a doctor nobody runs on a plane.
 */

import { spawnSync } from 'node:child_process'
import { accessSync, constants, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { evaluateIdentity, readIdentity } from './identity.mjs'

/** The two hooks the gate owns. Both must be installed. */
const HOOKS = ['pre-commit', 'pre-merge-commit']

/**
 * Usage text.
 *
 * The `run` is not optional: pnpm ships its own `doctor` (installation
 * diagnostics) and a built-in command is dispatched before a package script of
 * the same name, so `pnpm doctor` never reaches this file.
 */
const USAGE = `用法: pnpm run doctor [--fetch] [--json]（pnpm 自带 \`pnpm doctor\`，所以脚本要用 run 调用）

检查本地环境的四件事，每条一行结论，任一条不满足以非零退出：

  main      本地 main 不落后、不领先 origin/main（分叉也算漂移）
  upstream  每个本地分支的 branch.<name>.remote / .merge 是单值
  hooks     pre-commit / pre-merge-commit 已装、解析到 scripts/pre-commit 且内容一致
  identity  生效的提交身份 name <email> 与来源（global / repo-local）；占位邮箱直接失败

默认离线：用本地已有的 origin/main 比较，不联网。

  --fetch   先跑 git fetch --prune origin 再比较
  --json    机器可读输出（stdout 只有 JSON）
  -h, --help
`

/**
 * Environment for every Git command this script runs.
 *
 * Git sets `GIT_DIR`, `GIT_INDEX_FILE` and friends before running a hook, so
 * `git` from here would otherwise ignore its working directory and act on the
 * repository that triggered the hook. The list comes from
 * `git rev-parse --local-env-vars` — the same command `scripts/pre-commit`
 * uses — instead of a second hand-maintained copy. The query itself tolerates
 * those variables, so it can run before they are removed.
 * @returns a copy of the environment without Git's repository-local variables.
 */
function hookFreeEnvironment() {
  const environment = { ...process.env }
  const listing = spawnSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' })
  for (const name of (listing.stdout ?? '').split('\n')) {
    if (name) delete environment[name]
  }
  return environment
}

/** Environment for every Git command this script runs. */
const environment = hookFreeEnvironment()

/**
 * Run Git and return its result, never throwing.
 * @param argv - arguments after `git`.
 * @returns the completed result.
 */
function git(argv) {
  const result = spawnSync('git', argv, {
    encoding: 'utf8',
    env: environment,
  })
  if (result.error) return { status: -1, stdout: '', stderr: result.error.message }
  return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

/**
 * First non-empty line of a command's error output.
 * @param text - captured output.
 * @returns a single line.
 */
function firstLine(text) {
  return (text ?? '').trim().split('\n')[0] ?? ''
}

/**
 * Parse the command line.
 * @param argv - arguments after the script name.
 * @returns the requested options.
 * @throws when an argument is not understood.
 */
function parseArgs(argv) {
  const options = { fetch: false, json: false, help: false }
  for (const argument of argv) {
    if (argument === '--fetch') options.fetch = true
    else if (argument === '--json') options.json = true
    else if (argument === '--help' || argument === '-h') options.help = true
    else throw new Error(`unknown option: ${argument}`)
  }
  return options
}

/**
 * Resolve a revision to a full object name.
 * @param revision - ref or revision to resolve.
 * @returns the object name, or undefined when it does not exist.
 */
function resolveRef(revision) {
  const result = git(['rev-parse', '--verify', '--quiet', revision])
  return result.status === 0 ? result.stdout.trim() : undefined
}

/**
 * Count the commits in a revision range.
 * @param range - range such as `origin/main..main`.
 * @returns the count, or undefined when Git refuses the range.
 */
function countCommits(range) {
  const result = git(['rev-list', '--count', range])
  if (result.status !== 0) return undefined
  const count = Number.parseInt(result.stdout.trim(), 10)
  return Number.isNaN(count) ? undefined : count
}

/**
 * Abbreviate an object name the way Git does.
 * @param sha - full object name.
 * @returns the first seven characters.
 */
function short(sha) {
  return sha.slice(0, 7)
}

/**
 * Check whether a path is at or below a directory.
 * @param path - absolute path to test.
 * @param directory - absolute directory.
 * @returns true when path is the directory or inside it.
 */
function isInside(path, directory) {
  return path === directory || path.startsWith(directory.endsWith('/') ? directory : `${directory}/`)
}

/**
 * Resolve a path through symbolic links.
 * @param path - path to resolve.
 * @returns the real path, or undefined when it cannot be resolved.
 */
function realpath(path) {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

/**
 * Read a file, or return undefined when it cannot be read.
 * @param path - file to read.
 * @returns file contents as bytes.
 */
function readMaybe(path) {
  try {
    return readFileSync(path)
  } catch {
    return undefined
  }
}

/**
 * Whether a path can be executed.
 * @param path - file to test.
 * @returns true when the process may execute it.
 */
function isExecutable(path) {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Locate the directory holding the checkout the script runs in.
 *
 * `git rev-parse --show-toplevel` is the normal answer, but this repository's
 * main checkout has `core.bare = true` while still holding a working copy, and
 * there `--show-toplevel` refuses ("this operation must be run in a work
 * tree"). Its `git worktree list` entry still names the directory, so that is
 * the fallback — never an assumption that `--show-toplevel` works.
 * @param commonDir - absolute common Git directory.
 * @returns the absolute checkout root, best effort.
 */
function workingTreeRoot(commonDir) {
  const top = git(['rev-parse', '--show-toplevel'])
  if (top.status === 0 && top.stdout.trim()) return top.stdout.trim()

  const cwd = realpath(process.cwd()) ?? process.cwd()
  const listing = git(['worktree', 'list', '--porcelain'])
  let best
  for (const block of listing.stdout.split('\n\n')) {
    const line = block.split('\n').find((entry) => entry.startsWith('worktree '))
    if (!line) continue
    const listed = line.slice('worktree '.length).trim()
    if (!listed) continue
    const path = realpath(listed) ?? listed
    if (!isInside(cwd, path)) continue
    if (best === undefined || path.length > best.length) best = path
  }
  if (best !== undefined) return best

  const nextToGit = dirname(commonDir)
  if (readMaybe(join(nextToGit, 'scripts/pre-commit')) !== undefined) return nextToGit
  return cwd
}

/**
 * Read the repository topology once.
 * @returns the directories, or an error message.
 */
function locateRepository() {
  const rev = git(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'])
  let output = rev.stdout.trim()
  if (rev.status !== 0) {
    // Git older than 2.31 has no --path-format; its paths are relative to cwd.
    const fallback = git(['rev-parse', '--git-dir', '--git-common-dir'])
    if (fallback.status !== 0) {
      return { error: `不是一个 Git 仓库（${firstLine(fallback.stderr) || firstLine(rev.stderr) || 'git rev-parse 失败'}）` }
    }
    output = fallback.stdout
      .trim()
      .split('\n')
      .map((line) => resolve(process.cwd(), line.trim()))
      .join('\n')
  }
  const [gitDir, commonDir] = output.split('\n').filter(Boolean)
  if (!gitDir || !commonDir) return { error: '无法解析 Git 目录（git rev-parse --git-dir / --git-common-dir）' }
  return { gitDir, commonDir, root: workingTreeRoot(commonDir) }
}

/**
 * Fetch the origin remote, only when `--fetch` asked for it.
 * @returns whether the fetch succeeded, and why it did not.
 */
function fetchOrigin() {
  const result = spawnSync('git', ['fetch', '--quiet', '--prune', 'origin'], {
    encoding: 'utf8',
    env: environment,
    timeout: 120_000,
  })
  if (result.error) return { ok: false, message: `git fetch origin 失败（${result.error.message}）` }
  if (result.status !== 0) {
    return { ok: false, message: `git fetch origin 失败（${firstLine(result.stderr) || `退出码 ${result.status}`}）` }
  }
  return { ok: true }
}

/**
 * Build one check result.
 * @param name - check name shown in the output.
 * @param summary - one-line conclusion.
 * @param fixes - commands that repair the state.
 * @returns the result object.
 */
function ok(name, summary) {
  return { name, status: 'ok', summary, fixes: [] }
}

/**
 * Build one failed check result.
 * @param name - check name shown in the output.
 * @param summary - one-line conclusion saying what is wrong.
 * @param fixes - commands that repair the state.
 * @returns the result object.
 */
function failed(name, summary, fixes) {
  return { name, status: 'fail', summary, fixes }
}

/**
 * Check 1: local `main` must match `origin/main`.
 *
 * Equal passes. Behind is drift too: the point is that the checkout's main is
 * not the shared main, and the accident proved nobody notices that for a day.
 * Ahead and forked are the dangerous shape — commits that exist nowhere on
 * `origin/main`, which is how a dead `init` commit stayed in place.
 * @param fetched - result of an explicitly requested fetch, when one happened.
 * @returns the check result.
 */
function checkMain(fetched) {
  if (fetched && !fetched.ok) {
    return failed('main', `无法判断：${fetched.message}`, [
      '确认网络与 origin 远端可用，或去掉 --fetch 用本地已有的 origin/main 比较',
    ])
  }

  const origin = resolveRef('refs/remotes/origin/main')
  if (origin === undefined) {
    const remotes = git(['remote']).stdout.split('\n').filter(Boolean)
    const reason = remotes.includes('origin')
      ? '没有 origin/main（从未 fetch 过？）'
      : '这个仓库没有 origin 远端'
    return failed('main', `无法判断：${reason}`, [
      remotes.includes('origin') ? 'git fetch origin（或 pnpm doctor --fetch）' : 'git remote add origin <url> 后再 git fetch origin',
    ])
  }

  const local = resolveRef('refs/heads/main')
  if (local === undefined) {
    return failed('main', '本地没有 main 分支，无法判断是否漂移', ['git branch main origin/main'])
  }
  if (local === origin) return ok('main', `main 与 origin/main 一致（${short(local)}）`)

  const ahead = countCommits('refs/remotes/origin/main..refs/heads/main')
  const behind = countCommits('refs/heads/main..refs/remotes/origin/main')
  if (ahead === undefined || behind === undefined) {
    return failed('main', '无法判断：git rev-list 数不清 main 与 origin/main 的距离', [
      '检查仓库是否损坏：git fsck --no-progress',
    ])
  }

  if (ahead === 0) {
    return failed('main', `本地 main 落后 origin/main ${behind} 个提交（main ${short(local)} → origin/main ${short(origin)}）`, [
      'git checkout main && git merge --ff-only origin/main',
      'main 被别的 worktree 占用时改跑 `git branch -f main origin/main`',
    ])
  }
  if (behind === 0) {
    return failed('main', `本地 main 领先 origin/main ${ahead} 个提交，这些提交不在 origin/main 的历史里（main ${short(local)}）`, [
      'git log --oneline origin/main..main 看多出来的提交是什么',
      '确认不需要后把 main 指回上游：git checkout main && git reset --hard origin/main',
    ])
  }
  return failed('main', `本地 main 与 origin/main 分叉：领先 ${ahead}、落后 ${behind} 个提交（main ${short(local)}）`, [
    'git log --oneline origin/main..main 看 main 上独有的提交',
    '确认不需要后把 main 指回上游：git checkout main && git reset --hard origin/main',
  ])
}

/**
 * The branch a `branch.<name>.<key>` config key belongs to.
 * @param key - full key, such as `branch.feat/x.merge`.
 * @returns the branch name.
 */
function branchOfKey(key) {
  const rest = key.slice('branch.'.length)
  return rest.slice(0, rest.lastIndexOf('.'))
}

/**
 * Check 2: every local branch's upstream keys must be single-valued.
 *
 * Two values on `branch.<name>.merge` is the accident: `git pull` fails with
 * `Cannot rebase onto multiple branches`. Unset keys are normal (a feature
 * branch needs no upstream), so only duplicates fail.
 * @returns the check result.
 */
function checkUpstream() {
  const result = git(['config', '--local', '--get-regexp', '^branch\\..*\\.(remote|merge)$'])
  if (result.status !== 0 && !(result.status === 1 && result.stdout.trim() === '')) {
    return failed('upstream', `无法读取仓库配置：${firstLine(result.stderr) || `退出码 ${result.status}`}`, [
      '检查 .git/config 是否可读：git config --local --list',
    ])
  }

  const values = new Map()
  for (const line of result.stdout.split('\n')) {
    if (!line.trim()) continue
    const separator = line.indexOf(' ')
    const key = separator === -1 ? line : line.slice(0, separator)
    const value = separator === -1 ? '' : line.slice(separator + 1).trim()
    values.set(key, [...(values.get(key) ?? []), value])
  }

  const duplicated = [...values].filter(([, list]) => list.length > 1)
  const branches = git(['for-each-ref', '--format=%(refname:short)', 'refs/heads']).stdout.split('\n').filter(Boolean)
  const configured = new Set([...values.keys()].map(branchOfKey)).size

  if (duplicated.length > 0) {
    const headline = duplicated
      .map(([key, list]) => `${key} 有 ${list.length} 个值（${list.join('、')}）`)
      .join('；')
    return failed('upstream', `${headline}：git pull 会报 Cannot rebase onto multiple branches`, [
      ...duplicated.map(([key, list]) => `git config --replace-all ${key} ${list[0]}`),
      '只保留该分支真正的上游；改完用 git config --get-all branch.<name>.merge 确认只剩一个值',
    ])
  }

  return ok('upstream', `${branches.length} 个本地分支的上游配置没有多值（${configured} 个配了上游）`)
}

/**
 * The source `scripts/install-hooks.sh` would link the hooks to.
 *
 * The installer owns the topology rule (the working copy next to `.git`, else
 * the first surviving worktree), so the check asks it instead of deriving a
 * second answer. That is what keeps the reported fix effective: running the
 * installer in the checkout must make the same check pass.
 * @param repository - located repository.
 * @returns the absolute source path, or an error message.
 */
function hookSource(repository) {
  const installer = join(repository.root, 'scripts/install-hooks.sh')
  const result = spawnSync('sh', [installer, '--print-source'], {
    cwd: repository.root,
    encoding: 'utf8',
    env: environment,
  })
  if (result.error) return { error: result.error.message }
  if (result.status !== 0) {
    return { error: firstLine(result.stderr) || `退出码 ${result.status}` }
  }
  const source = result.stdout.trim()
  if (!source) return { error: 'scripts/install-hooks.sh --print-source 没有输出路径' }
  return { source }
}

/**
 * Check 3: both hooks installed, resolving to `scripts/install-hooks.sh`'s
 * source, same bytes.
 *
 * The source comes from the installer, so a hook that points at a branch
 * worktree's edited copy fails even when the bytes match — that link dies with
 * the worktree and silently switches the gate off.
 * @param repository - located repository.
 * @returns the check result.
 */
function checkHooks(repository) {
  const hooksDir = join(repository.commonDir, 'hooks')
  const chosen = hookSource(repository)
  if (chosen.error !== undefined) {
    return failed('hooks', `无法确定 install-hooks.sh 会链接到的源：${chosen.error}`, [
      '在插件仓检出里运行 sh scripts/install-hooks.sh --print-source 看它报什么',
      '确认仓库拓扑：git worktree list，且至少一个检出存在 scripts/pre-commit',
    ])
  }
  const source = chosen.source
  const sourceBytes = readMaybe(source)
  if (sourceBytes === undefined) {
    return failed('hooks', `install-hooks.sh 会链接到的源不存在（${source}），无法比对`, [
      '确认该检出的 scripts/pre-commit 存在；它删掉或移走了就要从版本库恢复',
    ])
  }
  if (!isExecutable(source)) {
    return failed('hooks', `install-hooks.sh 会链接到 ${source}，但它不可执行（安装会被跳过）`, [
      `chmod +x ${source}`,
      'sh scripts/install-hooks.sh 重新链接',
    ])
  }
  const sourceReal = realpath(source)

  const problems = []
  const links = []
  for (const name of HOOKS) {
    const hook = join(hooksDir, name)
    let entry
    try {
      entry = lstatSync(hook)
    } catch {
      problems.push(`${name} 未安装（${hook}）`)
      continue
    }
    if (!entry.isSymbolicLink()) {
      const copy = readMaybe(hook)
      const same = copy !== undefined && copy.equals(sourceBytes)
      problems.push(
        `${name} 是副本而不是指向 scripts/pre-commit 的链接`
          + (same ? '（内容暂时一致，但改源头它不会跟着变）' : '，内容也与 scripts/pre-commit 不一致'),
      )
      continue
    }

    const target = readlinkSync(hook)
    const resolved = realpath(hook)
    if (resolved === undefined) {
      problems.push(`${name} 的链接悬空：${target}`)
      continue
    }
    if (!isExecutable(hook)) {
      problems.push(`${name} 不可执行（Git 会静默跳过它）`)
      continue
    }
    if (!statSync(resolved).isFile()) {
      problems.push(`${name} 指向 ${resolved}，不是文件`)
      continue
    }
    if (resolved !== sourceReal) {
      problems.push(`${name} 指向 ${resolved}，不是 scripts/install-hooks.sh 会链接到的 ${sourceReal}`)
      continue
    }
    const bytes = readMaybe(hook)
    if (bytes === undefined || !bytes.equals(sourceBytes)) {
      problems.push(`${name}（${target}）的内容与 scripts/pre-commit 不一致`)
      continue
    }
    links.push({ name, target })
  }

  if (problems.length > 0) {
    return failed('hooks', problems.join('；'), [
      'sh scripts/install-hooks.sh 重新链接（链到它按仓库拓扑选出的源）',
      '改完再跑一次 pnpm doctor 确认三条都通过',
    ])
  }

  const targets = new Set(links.map((link) => link.target))
  if (targets.size === 1) {
    return ok('hooks', `${links.map((link) => link.name).join('、')} -> ${[...targets][0]}（内容与 scripts/pre-commit 一致）`)
  }
  return ok('hooks', `${links.map((link) => `${link.name} -> ${link.target}`).join('、')}（内容与 scripts/pre-commit 一致）`)
}

/**
 * Check 4: the effective commit identity must not be a placeholder.
 *
 * The placeholder rule, the report label and the repair commands come from
 * `scripts/identity.mjs`, the same file the pre-commit hook runs, so the two
 * never disagree.
 * @returns the check result.
 */
function checkIdentity() {
  const verdict = evaluateIdentity(readIdentity(git))
  return verdict.ok ? ok('identity', verdict.summary) : failed('identity', verdict.summary, verdict.fixes)
}

/**
 * Render the checks for a person.
 * @param checks - check results.
 * @returns the report text, ending in a newline.
 */
function render(checks) {
  const width = Math.max(...checks.map((check) => check.name.length))
  const lines = []
  for (const check of checks) {
    const status = check.status === 'ok' ? 'OK  ' : 'FAIL'
    lines.push(`${check.name.padEnd(width)}  ${status}  ${check.summary}`)
    for (const fix of check.fixes) lines.push(`${' '.repeat(width)}  修法: ${fix}`)
  }
  const failures = checks.filter((check) => check.status !== 'ok').length
  lines.push('')
  lines.push(failures === 0
    ? `doctor: ${checks.length} 项检查全部通过`
    : `doctor: ${failures}/${checks.length} 项未通过，按上面的修法处理`)
  return `${lines.join('\n')}\n`
}

/**
 * Entry point.
 * @param argv - arguments after the script name.
 * @returns the process exit code.
 */
function main(argv) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    process.stderr.write(`doctor: ${error.message}\n\n${USAGE}`)
    return 2
  }
  if (options.help) {
    process.stdout.write(USAGE)
    return 0
  }

  const repository = locateRepository()
  if (repository.error) {
    if (options.json) process.stdout.write(`${JSON.stringify({ ok: false, error: repository.error, checks: [] }, null, 2)}\n`)
    else process.stderr.write(`doctor: ${repository.error}\n`)
    return 1
  }

  const fetched = options.fetch ? fetchOrigin() : undefined
  const checks = [checkMain(fetched), checkUpstream(), checkHooks(repository), checkIdentity()]
  const healthy = checks.every((check) => check.status === 'ok')

  if (options.json) process.stdout.write(`${JSON.stringify({ ok: healthy, checks }, null, 2)}\n`)
  else process.stdout.write(render(checks))
  return healthy ? 0 : 1
}

process.exitCode = main(process.argv.slice(2))
