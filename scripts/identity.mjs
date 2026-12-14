#!/usr/bin/env node
/**
 * The one definition of a placeholder commit email, shared by the pre-commit
 * hook and `pnpm run doctor`.
 *
 * A placeholder address uses an IANA special-use domain reserved for
 * documentation and tests. GitHub attributes a commit by its email, so a
 * commit made as `test <test@example.com>` passes every local check and
 * silently lands outside the author's account. The hook rejects such a commit;
 * doctor reports the effective identity, where it comes from, and fails on the
 * same rule. An unset identity is not a failure in either consumer: the hook
 * lets Git decide, and doctor reports it as `(未设置)` / `未配置` and passes.
 *
 * Run directly (`node scripts/identity.mjs`) to act as the pre-commit gate: it
 * exits 0 for an acceptable identity and 1 with the repair for a placeholder.
 */

import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * Domains reserved for examples and tests (RFC 2606 / RFC 6761). A match is
 * the domain itself or any subdomain of it.
 */
export const PLACEHOLDER_DOMAINS = Object.freeze([
  'example.com',
  'example.net',
  'example.org',
  'example',
  'invalid',
  'test',
  'localhost',
])

/**
 * Whether an email address is a placeholder from a reserved domain.
 * @param email - configured address.
 * @returns true when the address cannot belong to a real account owner.
 */
export function isPlaceholderEmail(email) {
  if (typeof email !== 'string') return false
  const normalized = email.trim().toLowerCase().replace(/\.+$/u, '')
  const separator = normalized.lastIndexOf('@')
  if (separator === -1) return false
  const domain = normalized.slice(separator + 1)
  if (!domain) return false
  return PLACEHOLDER_DOMAINS.some((reserved) => domain === reserved || domain.endsWith(`.${reserved}`))
}

/**
 * Read one config key and where its effective value comes from.
 * @param runGit - runner for `git` with the given arguments.
 * @param key - full config key, such as `user.email`.
 * @returns the effective value with the values in each scope.
 */
function readField(runGit, key) {
  const read = (args) => {
    const result = runGit(args)
    if (result.status !== 0) return undefined
    const value = (result.stdout ?? '').trim()
    return value === '' ? undefined : value
  }
  const local = read(['config', '--local', '--get', key])
  const global = read(['config', '--global', '--get', key])
  const scoped = runGit(['config', '--show-scope', '--get', key])
  let value
  let source
  if (scoped.status === 0) {
    const line = (scoped.stdout ?? '').split('\n')[0].replace(/\r$/u, '')
    const separator = line.indexOf('\t')
    if (separator !== -1) {
      const scope = line.slice(0, separator).trim()
      const raw = line.slice(separator + 1).trim()
      if (raw !== '') {
        value = raw
        source = scope === 'local' ? 'repo-local' : scope === 'command' ? 'other' : scope
      }
    }
  }
  if (value === undefined) {
    // Older Git without `--show-scope`, or a value the scoped read missed:
    // fall back to the effective value and infer the layer it came from.
    value = read(['config', '--get', key])
    if (value !== undefined) {
      if (local !== undefined && local === value) source = 'repo-local'
      else if (global !== undefined && global === value) source = 'global'
      else source = 'other'
    }
  }
  return { value, source, local, global }
}

/**
 * Read the effective commit identity and the scope each field comes from.
 * @param runGit - runner for `git` with the given arguments.
 * @returns the `user.name` and `user.email` fields.
 */
export function readIdentity(runGit) {
  return {
    name: readField(runGit, 'user.name'),
    email: readField(runGit, 'user.email'),
  }
}

/**
 * Whether a repo-local value is masking a different global value.
 * @param identity - identity from `readIdentity`.
 * @returns true when a repo-local `[user]` field overrides global.
 */
function overridesGlobal(identity) {
  return [identity.name, identity.email].some((field) =>
    field.local !== undefined && field.global !== undefined && field.local !== field.global,
  )
}

/**
 * Describe the effective identity and its source for a report line.
 * @param identity - identity from `readIdentity`.
 * @returns `name <email>（来源：...）`.
 */
function label(identity) {
  const name = identity.name.value ?? '(未设置)'
  const email = identity.email.value ?? '(未设置)'
  const nameSource = identity.name.source
  const emailSource = identity.email.source
  let source
  if (nameSource && emailSource && nameSource === emailSource) source = nameSource
  else if (nameSource && emailSource) source = `name=${nameSource}，email=${emailSource}`
  else if (nameSource) source = `name=${nameSource}，email 未设置`
  else if (emailSource) source = `name 未设置，email=${emailSource}`
  else source = '未配置'
  if (overridesGlobal(identity)) source = `${source}，覆盖 global`
  return `${name} <${email}>（来源：${source}）`
}

/**
 * Judge an identity, returning the report summary and repair commands.
 * @param identity - identity from `readIdentity`.
 * @returns the verdict.
 */
export function evaluateIdentity(identity) {
  const placeholder = identity.email.value !== undefined && isPlaceholderEmail(identity.email.value)
  if (!placeholder) return { ok: true, summary: label(identity), fixes: [] }
  const fixes = identity.email.source === 'repo-local'
    ? ['git config --local --remove-section user']
    : identity.email.source === 'global'
      ? ['git config --global user.email <你的真实邮箱>']
      : identity.email.source === 'system'
        ? ['git config --system user.email <你的真实邮箱>']
        : identity.email.source === 'worktree'
          ? ['git config --worktree user.email <你的真实邮箱>']
          : ['git config --show-origin --get user.email']
  return {
    ok: false,
    summary: `占位邮箱不会被 GitHub 归属到你的账号：${label(identity)}`,
    fixes,
  }
}

/**
 * Environment for a Git command with the repository variables a hook exports
 * removed.
 *
 * Git exports `GIT_DIR`, `GIT_INDEX_FILE` and friends to a hook, and anything
 * the hook runs inherits them. The list comes from `git rev-parse
 * --local-env-vars`, queried before they are removed.
 * @param base - environment to copy; defaults to the current process.
 * @returns a copy without Git's repository-local variables.
 */
export function hookFreeEnvironment(base = process.env) {
  const environment = { ...base }
  const listing = spawnSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8', env: environment })
  for (const name of (listing.stdout ?? '').split('\n')) {
    if (name) delete environment[name]
  }
  return environment
}

/**
 * Build a Git runner that never throws and always runs in a hook-free
 * environment.
 * @param environment - environment for every command; defaults to one with
 *   the hook's repository variables removed.
 * @returns a runner taking arguments after `git`.
 */
export function createGitRunner(environment = hookFreeEnvironment()) {
  return (argv) => {
    const result = spawnSync('git', argv, { encoding: 'utf8', env: environment })
    if (result.error) return { status: -1, stdout: '', stderr: result.error.message }
    return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  }
}

/**
 * Act as the pre-commit identity gate.
 * @returns the process exit code.
 */
function runGate() {
  const verdict = evaluateIdentity(readIdentity(createGitRunner()))
  if (verdict.ok) return 0
  process.stderr.write(`pre-commit: 拒绝提交：${verdict.summary}\n`)
  process.stderr.write('修法（可照抄）：\n')
  for (const fix of verdict.fixes) process.stderr.write(`  ${fix}\n`)
  process.stderr.write('改完用 git config user.name 与 git config user.email 确认生效身份后再提交。\n')
  return 1
}

/**
 * Whether this file is the entry point Node was started with.
 * @returns true when run directly.
 */
function isEntryPoint() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  process.exitCode = runGate()
}
