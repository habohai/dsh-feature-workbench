#!/usr/bin/env node
/**
 * The one definition of a placeholder commit email, shared by the pre-commit
 * hook and `pnpm run doctor`.
 *
 * A placeholder address uses an IANA special-use domain reserved for
 * documentation and tests. GitHub attributes a commit by its email, so a
 * commit made as `test <test@example.com>` passes every local check and
 * silently lands outside the author's account. The hook rejects such a commit;
 * doctor reports the effective author and committer identities, where they come
 * from, and fails on the same rule.
 *
 * "Effective" means what Git itself will use: `git var GIT_AUTHOR_IDENT` and
 * `git var GIT_COMMITTER_IDENT`, including `GIT_AUTHOR_*` / `GIT_COMMITTER_*`
 * environment overrides. The source is the layer that supplied each field:
 * `env`, `command`, `system`, `global`, `repo-local` or `worktree`. An unset
 * identity is not a failure in either consumer: the hook lets Git decide, and
 * doctor reports it as `(未设置)` / `未配置` and passes.
 *
 * `git commit` exports the resolved author to the hook as `GIT_AUTHOR_*`
 * variables, so the presence of an environment variable alone is not an
 * override. The layer is the one whose value is actually effective: a variable
 * equal to the configured value stays attributed to that config scope, and
 * only a value that differs from config is reported as `env`.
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
  const system = read(['config', '--system', '--get', key])
  const worktree = read(['config', '--worktree', '--get', key])
  const scoped = runGit(['config', '--show-scope', '--get', key])
  let value
  let source
  if (scoped.status === 0) {
    const line = (scoped.stdout ?? '').split('\n')[0].replace(/\r$/u, '')
    const separator = line.indexOf('\t')
    if (separator !== -1) {
      const scope = line.slice(0, separator).trim()
      const raw = line.slice(separator + 1).trim()
      const mapped = sourceFromScope(scope)
      if (raw !== '' && mapped !== undefined) {
        value = raw
        source = mapped
      }
    }
  }
  if (value === undefined) {
    // Older Git without `--show-scope`, or a value the scoped read missed:
    // fall back to the effective value and infer the layer it came from. A
    // value matching none of the file scopes can only come from command scope.
    value = read(['config', '--get', key])
    if (value !== undefined) {
      if (local !== undefined && local === value) source = 'repo-local'
      else if (global !== undefined && global === value) source = 'global'
      else if (worktree !== undefined && worktree === value) source = 'worktree'
      else if (system !== undefined && system === value) source = 'system'
      else source = 'command'
    }
  }
  return { value, source, local, global }
}

/**
 * Map a `git config --show-scope` scope to the documented source label.
 * @param scope - scope name printed by Git.
 * @returns the source label, or undefined for a scope this module does not name.
 */
function sourceFromScope(scope) {
  if (scope === 'local') return 'repo-local'
  if (scope === 'system' || scope === 'global' || scope === 'worktree' || scope === 'command') return scope
  return undefined
}

/**
 * Parse the `name <email> timestamp timezone` line `git var` prints.
 * @param output - command stdout.
 * @returns the name and email, or undefined when the output is not an ident.
 */
function parseIdent(output) {
  const line = (output ?? '').trim().split('\n')[0] ?? ''
  const match = /^(.*) <([^<>]*)> [+-]?\d+ [+-]\d{4}$/u.exec(line)
  if (!match) return undefined
  return { name: match[1], email: match[2] }
}

/**
 * Pick the layer supplying one identity field.
 * @param environment - environment of the Git commands.
 * @param specific - the role-specific variable, such as `GIT_AUTHOR_EMAIL`.
 * @param fallback - the generic fallback variable Git consults after config,
 *   or undefined for names.
 * @param config - config value and scope for `user.name` / `user.email`.
 * @param effectiveValue - the value `git var` reports for this role, when known.
 * @returns the chosen value, source and variable name.
 */
function chooseField(environment, specific, fallback, config, effectiveValue) {
  const layers = { local: config.local, global: config.global }
  const envValue = (name) => {
    if (name === undefined || !Object.prototype.hasOwnProperty.call(environment, name)) return undefined
    const value = environment[name]
    return typeof value === 'string' ? value : undefined
  }
  const specificValue = envValue(specific)
  const fallbackValue = envValue(fallback)
  const candidates = []
  if (specificValue !== undefined) candidates.push({ variable: specific, value: specificValue })
  if (fallbackValue !== undefined) candidates.push({ variable: fallback, value: fallbackValue })
  const value = effectiveValue !== undefined
    ? effectiveValue
    : (config.value ?? specificValue ?? fallbackValue)
  let source
  let variable
  if (value === undefined) {
    source = undefined
  } else if (config.value !== undefined && value === config.value) {
    source = config.source
  } else {
    const matched = candidates.find((candidate) => candidate.value === value)
    if (matched !== undefined) {
      source = 'env'
      variable = matched.variable
    } else if (config.value !== undefined) {
      source = config.source
    } else if (candidates.length > 0) {
      source = 'env'
      variable = candidates[0].variable
    }
  }
  const field = { value: source === undefined ? undefined : value, source, ...layers }
  if (variable !== undefined) field.variable = variable
  return field
}

/**
 * Resolve the two fields of one role (author or committer).
 * @param environment - environment of the Git commands.
 * @param prefix - `GIT_AUTHOR` or `GIT_COMMITTER`.
 * @param configName - config value and scope for `user.name`.
 * @param configEmail - config value and scope for `user.email`.
 * @param effective - ident `git var` reports for this role.
 * @returns the name and email fields with their effective values and sources.
 */
function resolveRole(environment, prefix, configName, configEmail, effective) {
  return {
    name: chooseField(environment, `${prefix}_NAME`, undefined, configName, effective?.name),
    email: chooseField(environment, `${prefix}_EMAIL`, 'EMAIL', configEmail, effective?.email),
  }
}

/**
 * Read the effective commit identity Git will use and where each field comes
 * from. Author and committer are resolved separately because `GIT_AUTHOR_*`
 * and `GIT_COMMITTER_*` overrides apply to only one side.
 * @param git - runner from `createGitRunner`: `{ run, environment }`.
 * @returns the `author` and `committer` name/email fields.
 */
export function readIdentity(git) {
  const { run, environment } = git
  const configName = readField(run, 'user.name')
  const configEmail = readField(run, 'user.email')
  const author = parseIdent(run(['var', 'GIT_AUTHOR_IDENT']).stdout)
  const committer = parseIdent(run(['var', 'GIT_COMMITTER_IDENT']).stdout)
  return {
    author: resolveRole(environment, 'GIT_AUTHOR', configName, configEmail, author),
    committer: resolveRole(environment, 'GIT_COMMITTER', configName, configEmail, committer),
  }
}

/**
 * Whether a repo-local value is masking a different global value.
 * @param identity - identity from `readIdentity`.
 * @returns true when a repo-local `[user]` field overrides global.
 */
function overridesGlobal(identity) {
  return [identity.name, identity.email].some((field) =>
    field.source === 'repo-local'
      && field.local !== undefined
      && field.global !== undefined
      && field.local !== field.global,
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
 * The repair for one placeholder field, chosen by the layer that supplied it.
 * @param field - the placeholder email field.
 * @returns repair instructions that change that layer.
 */
function repairFor(field) {
  switch (field.source) {
    case 'env':
      return [`unset ${field.variable}`]
    case 'command':
      return ['去掉命令里的 -c user.email=…（或 GIT_CONFIG_COUNT / GIT_CONFIG_PARAMETERS）覆盖后重试']
    case 'repo-local':
      return ['git config --local --remove-section user']
    case 'global':
      return ['git config --global user.email <你的真实邮箱>']
    case 'system':
      return ['git config --system user.email <你的真实邮箱>']
    case 'worktree':
      return ['git config --worktree user.email <你的真实邮箱>']
    default:
      return ['git config --show-origin --get user.email']
  }
}

/**
 * The effective author and committer for a report line.
 * @param identity - identity from `readIdentity`.
 * @returns the labeled author and committer.
 */
function describeIdentity(identity) {
  return `author ${label(identity.author)}；committer ${label(identity.committer)}`
}

/**
 * Judge an identity, returning the report summary and repair commands.
 * @param identity - identity from `readIdentity`.
 * @returns the verdict.
 */
export function evaluateIdentity(identity) {
  const failures = []
  for (const role of ['author', 'committer']) {
    const field = identity[role]?.email
    if (field?.value !== undefined && isPlaceholderEmail(field.value)) {
      failures.push({ role, field })
    }
  }
  if (failures.length === 0) return { ok: true, summary: describeIdentity(identity), fixes: [] }
  const fixes = []
  for (const { field } of failures) {
    for (const fix of repairFor(field)) {
      if (!fixes.includes(fix)) fixes.push(fix)
    }
  }
  return {
    ok: false,
    summary: `占位邮箱不会被 GitHub 归属到你的账号：${failures
      .map(({ role }) => `${role} ${label(identity[role])}`)
      .join('；')}`,
    fixes,
  }
}

/**
 * The JSON-serializable form of an identity, for `doctor --json`.
 * @param identity - identity from `readIdentity`.
 * @returns author and committer name/email values and sources, or null.
 */
export function serializeIdentity(identity) {
  const field = (value) => ({ value: value.value ?? null, source: value.source ?? null })
  return {
    author: { name: field(identity.author.name), email: field(identity.author.email) },
    committer: { name: field(identity.committer.name), email: field(identity.committer.email) },
  }
}

/**
 * Environment for a Git command with the repository variables a hook exports
 * removed.
 *
 * Git exports `GIT_DIR`, `GIT_INDEX_FILE` and friends to a hook, and anything
 * the hook runs inherits them. The list comes from `git rev-parse
 * --local-env-vars`, queried before they are removed. Command-scope config
 * (`GIT_CONFIG_PARAMETERS` from `git -c`, `GIT_CONFIG_COUNT` from the
 * environment) is not repository location, so it stays: it is part of the
 * effective identity this module judges.
 * @param base - environment to copy; defaults to the current process.
 * @returns a copy without Git's repository-local variables.
 */
export function hookFreeEnvironment(base = process.env) {
  const environment = { ...base }
  const listing = spawnSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8', env: environment })
  for (const name of (listing.stdout ?? '').split('\n')) {
    if (name && name !== 'GIT_CONFIG_PARAMETERS' && name !== 'GIT_CONFIG_COUNT') delete environment[name]
  }
  return environment
}

/**
 * Build a Git runner that never throws and always runs in a hook-free
 * environment.
 * @param environment - environment for every command; defaults to one with
 *   the hook's repository variables removed.
 * @returns `{ run, environment }`; `run` takes arguments after `git`.
 */
export function createGitRunner(environment = hookFreeEnvironment()) {
  const run = (argv) => {
    const result = spawnSync('git', argv, { encoding: 'utf8', env: environment })
    if (result.error) return { status: -1, stdout: '', stderr: result.error.message }
    return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  }
  return { run, environment }
}

/**
 * Act as the pre-commit identity gate.
 * @returns the process exit code.
 */
function runGate() {
  const git = createGitRunner()
  const verdict = evaluateIdentity(readIdentity(git))
  if (verdict.ok) return 0
  process.stderr.write(`pre-commit: 拒绝提交：${verdict.summary}\n`)
  process.stderr.write('修法（可照抄）：\n')
  for (const fix of verdict.fixes) process.stderr.write(`  ${fix}\n`)
  process.stderr.write('改完用 git var GIT_AUTHOR_IDENT 与 git var GIT_COMMITTER_IDENT 确认生效身份后再提交。\n')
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
