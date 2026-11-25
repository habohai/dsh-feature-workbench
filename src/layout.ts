/**
 * Naming and path conventions shared by every tool.
 *
 * The layout is `<session project>/<workspace>/<repository>`: one directory per
 * requirement, and inside it one worktree per repository, keeping the
 * repository's own name. Documents live under `<workspace>/<docsDir>`.
 */

import { join } from 'node:path'
import type { WorkbenchSettings } from './config.js'

/** Workspace directory names are single path segments already safe for Git branch names. */
const WORKSPACE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u
/** Repository directory names are single path segments. */
const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u

/** Branch kind implied by a workspace directory prefix. */
const BRANCH_KIND: Readonly<Record<string, string>> = {
  feat: 'feat',
  workspace: 'feat',
  fix: 'fix',
  bug: 'fix',
  hotfix: 'fix',
  chore: 'chore',
  refactor: 'refactor',
  docs: 'docs',
}

/** Document kinds accepted by `workspace_docs_write`. */
export type DocKind = 'prd' | 'design' | 'pr-review' | 'qa' | 'bug' | 'note'

/** Every accepted document kind, in the order the tool advertises them. */
export const DOC_KINDS: readonly DocKind[] = ['prd', 'design', 'pr-review', 'qa', 'bug', 'note']

/**
 * Validate a workspace directory name.
 * @param value - model-supplied workspace name.
 * @returns the normalized name.
 * @throws when the name is not a single safe path segment.
 */
export function requireWorkspaceName(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('workspace must be a non-empty directory name, such as feat-dcu-mlu')
  }
  const workspace = value.trim()
  if (workspace === '.' || workspace === '..' || workspace.includes('/') || workspace.includes('\\')) {
    throw new Error(`workspace must be one directory name without separators, got ${JSON.stringify(value)}`)
  }
  if (!WORKSPACE_PATTERN.test(workspace) || workspace.length > 80) {
    throw new Error(`workspace may contain only letters, digits, dot, underscore and hyphen (max 80), got ${JSON.stringify(value)}`)
  }
  return workspace
}

/**
 * Validate a repository directory name.
 * @param value - model-supplied repository name.
 * @returns the normalized name.
 * @throws when the name is not a single safe path segment.
 */
export function requireRepositoryName(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('repository name must be a non-empty directory name, such as taichu-info')
  }
  const name = value.trim()
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\') || !REPO_PATTERN.test(name)) {
    throw new Error(`repository name must be one safe directory name, got ${JSON.stringify(value)}`)
  }
  return name
}

/**
 * Derive the development branch for a workspace.
 *
 * `feat-dcu-mlu` becomes `feat/dcu-mlu`, `fix-login` becomes `fix/login`, and
 * any other name gets the configured prefix.
 * @param workspace - workspace directory name.
 * @param branchPrefix - prefix for names without a recognized kind prefix.
 * @returns the branch name.
 */
export function branchForFeature(workspace: string, branchPrefix: string): string {
  const match = /^([A-Za-z]+)[-_](.+)$/u.exec(workspace)
  if (match !== null) {
    const kind = BRANCH_KIND[match[1].toLowerCase()]
    if (kind !== undefined) return `${kind}/${match[2]}`
  }
  return `${branchPrefix}/${workspace}`
}

/**
 * Turn arbitrary text into a lowercase file-name segment.
 * @param value - raw text, such as a document title or an agent name.
 * @param fallback - value used when nothing usable remains.
 * @returns a `[a-z0-9-]+` segment of at most 60 characters.
 */
export function slugify(value: unknown, fallback = 'untitled'): string {
  const slug = String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 60)
    .replace(/-+$/u, '')
  return slug === '' ? fallback : slug
}

/**
 * Identify the writer of a review or QA record.
 * @param value - agent or human label supplied to the tool.
 * @returns a safe short label.
 */
export function authorLabel(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') return 'agent'
  const safe = raw.replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 40)
  return safe === '' ? 'agent' : safe
}

/**
 * Local calendar date used in bug file names.
 * @param now - injection point for tests.
 * @returns `YYYYMMDD`.
 */
export function localDateStamp(now = new Date()): string {
  const year = String(now.getFullYear())
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}${month}${day}`
}

/** Inputs that decide a document path. */
export interface DocPathDetails {
  title: string
  pr?: unknown
  author?: unknown
  now?: Date
}

/**
 * Resolve where one document write goes.
 *
 * | kind | destination |
 * | --- | --- |
 * | `prd` | `docs/prd.md` |
 * | `design` | `docs/design.md` |
 * | `pr-review` | `docs/pr/<pr>/review-<author>.md` |
 * | `qa` | `docs/pr/<pr>/qa-<author>.md` |
 * | `bug` | `docs/bugs/<date>-<slug>.md` |
 * | `note` | `docs/notes/<slug>.md` |
 *
 * @param settings - normalized plugin settings.
 * @param kind - document kind.
 * @param details - title, PR identifier, author, and date.
 * @returns the path relative to the workspace directory.
 */
export function docRelativePath(settings: WorkbenchSettings, kind: DocKind, details: DocPathDetails): string {
  const docs = settings.docsDir
  switch (kind) {
    case 'prd':
      return `${docs}/prd.md`
    case 'design':
      return `${docs}/design.md`
    case 'pr-review':
    case 'qa': {
      const pr = requirePrIdentifier(details.pr)
      const file = kind === 'pr-review' ? 'review' : 'qa'
      return `${docs}/pr/${pr}/${file}-${authorLabel(details.author)}.md`
    }
    case 'bug':
      return `${docs}/bugs/${localDateStamp(details.now)}-${slugify(details.title, 'bug')}.md`
    case 'note':
      return `${docs}/notes/${slugify(details.title, 'note')}.md`
    default:
      throw new Error(`unsupported document kind ${JSON.stringify(kind)}`)
  }
}

/**
 * Validate a PR identifier used as a directory name.
 * @param value - PR number or short identifier.
 * @returns the normalized identifier.
 */
export function requirePrIdentifier(value: unknown): string {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return String(value)
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('pr is required for pr-review and qa documents, for example "128" or "taichu-infra-128"')
  }
  const pr = value.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(pr) || pr.length > 60) {
    throw new Error(`pr must be one safe directory name, got ${JSON.stringify(value)}`)
  }
  return pr
}

/**
 * Absolute workspace directory for a name.
 * @param root - project root.
 * @param workspace - validated workspace name.
 * @returns the workspace directory.
 */
export function workspacePath(root: string, workspace: string): string {
  return join(root, workspace)
}

/** Schemes a `source` may use to name a remote instead of a local checkout. */
const REMOTE_URL_PATTERN = /^(?:https?|ssh|git|file):\/\//iu
/** SCP-style remote, such as `git@host:owner/repo.git`. */
const SCP_URL_PATTERN = /^[\w.-]+@[\w.-]+:/u

/**
 * Whether a source string names a remote rather than a local checkout.
 * @param value - `repos[].source`.
 * @returns whether it looks like a Git URL.
 */
export function isRemoteSource(value: string): boolean {
  return REMOTE_URL_PATTERN.test(value) || SCP_URL_PATTERN.test(value)
}

/**
 * Derive a repository name from a remote URL.
 * @param url - Git URL.
 * @returns a safe directory name, or undefined when the URL has no usable tail.
 */
export function nameFromRemote(url: string): string | undefined {
  const cleaned = url.trim().replace(/\/+$/u, '').replace(/\.git$/u, '')
  const tail = cleaned.split(/[/:]/u).pop() ?? ''
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(tail) ? tail : undefined
}
