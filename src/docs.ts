/**
 * Workspace documents: scaffolding, writes, and the generated `WORKSPACE.md` index.
 *
 * Every review or QA note belongs to exactly one PR directory and one author
 * file, so the next person debugging a bug can jump from the PR to the finding
 * without reading a whole conversation.
 */

import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, sep } from 'node:path'
import { ensureAgentsMd, writeFileIfMissing } from './agents-md.js'
import type { WorkbenchSettings } from './config.js'
import { canonicalPath, checkoutState, pathExists, worktreeEntries } from './git.js'
import type { WorktreeEntry } from './git.js'
import { describeReferences } from './refs.js'
import { authorLabel, docRelativePath } from './layout.js'
import type { DocKind } from './layout.js'

/** Generated index file that marks a directory as a Workspace. */
export const WORKSPACE_INDEX = 'WORKSPACE.md'

/** Index file name used before the Workspace rename; still recognised. */
export const LEGACY_FEATURE_INDEX = 'FEATURE.md'

/**
 * Whether a directory carries the Workspace marker (new or legacy name).
 * @param directory - workspace directory.
 * @returns true when either index file exists.
 */
/**
 * Resolve the project root above a directory that may itself be a Workspace.
 *
 * A Session can be opened directly in `<project>/<workspace>` (or inside one of
 * its worktrees); the project root is the Workspace's parent, not the Workspace.
 * @param directory - absolute directory to inspect.
 * @returns the project root.
 */
export async function projectRootOf(directory: string): Promise<string> {
  let probe = await canonicalPath(directory)
  for (let depth = 0; depth < 4; depth += 1) {
    if (await isWorkspaceDirectory(probe)) return dirname(probe)
    const parent = dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  return canonicalPath(directory)
}

export async function isWorkspaceDirectory(directory: string): Promise<boolean> {
  return await pathExists(join(directory, WORKSPACE_INDEX)) || await pathExists(join(directory, LEGACY_FEATURE_INDEX))
}

/** Options for reads that touch Git. */
export interface DescribeOptions {
  includeStatus?: boolean
  signal?: AbortSignal
  timeoutMs?: number
}

/** One repository worktree inside a workspace directory. */
export interface FeatureRepo {
  /** Worktree slot/directory name. */
  name: string
  /** Real repository name inferred from its Git root. */
  repository?: string
  path: string
  branch: string
  dirty?: boolean
}

/** One document write request. */
export interface WriteDocRequest {
  kind: DocKind
  title: string
  content: string
  author?: unknown
  pr?: unknown
  mode?: unknown
}

/** Outcome of one document write. */
export interface WrittenDoc {
  path: string
  relativePath: string
  created: boolean
  appended: boolean
}

/** Convention document placed in every workspace's docs directory. */
const DOCS_GUIDE = `# 文档目录规范

本目录记录一个需求（workspace）的全部文字材料。目录结构由 dsh-feature-workbench 维护，
用 \`workspace_docs_write\` 写入可以自动落到正确位置并刷新 \`../WORKSPACE.md\` 索引。

| 目录 / 文件 | 内容 | 写入方式 |
| --- | --- | --- |
| \`prd.md\` | 需求背景、目标、范围、验收标准 | kind=\`prd\` |
| \`design.md\` | 技术方案、接口与数据变更、风险 | kind=\`design\` |
| \`pr/<pr>/review-<agent>.md\` | 每个评审 Agent 对某个 PR 的提问与结论 | kind=\`pr-review\`, pr, author |
| \`pr/<pr>/qa-<agent>.md\` | 某个 PR 的验证记录、复现步骤、结论 | kind=\`qa\`, pr, author |
| \`bugs/<日期>-<标题>.md\` | Bug 现象、根因、修复、验证 | kind=\`bug\` |
| \`notes/<标题>.md\` | 临时笔记、调研 | kind=\`note\` |

约定：

- 一个评审 Agent 一份文件，不要多人写同一个 \`review-*.md\`。
- 追加内容用默认的 append 模式，保留历史提问；改写整份文档才用 overwrite。
- PR 一旦关闭，\`pr/<pr>/\` 目录保留，作为后续排查的依据。
`

/**
 * Render the PRD scaffold for a workspace.
 * @param workspace - workspace name.
 * @returns Markdown template.
 */
function prdTemplate(workspace: string): string {
  return `# ${workspace} 需求说明（PRD）

> 需求来源与原始链接（Gitee issue / PRD 文档）写在下面，验收标准必须可验证。

## 背景

## 目标

## 范围

- 涉及仓库：
- 涉及接口 / 页面：

## 验收标准

- [ ] 
`
}

/**
 * Heading that owns the repository table in the generated index.
 *
 * The badge derivation reads the table back, so both sides take the heading and
 * the columns from here: a change made on one side alone would otherwise leave
 * the reader silently wrong.
 */
export const REPOSITORY_TABLE_HEADING = '## 仓库工作树'

/** Column labels of the repository table, in order. */
export const REPOSITORY_TABLE_COLUMNS = ['Worktree', '真实仓库', '分支', '目录'] as const

/** One repository table row, as both the renderer and the parser see it. */
export interface RepoTableRow {
  /** Worktree slot / directory name. */
  slot: string
  /** Real repository name the slot checks out. */
  repository: string
  /** Branch the worktree is on; empty for a detached (contract) worktree. */
  branch: string
}

/** A repository row's first cell: the worktree slot, in backticks. */
const REPOSITORY_ROW = /^\|\s*`([^`]+)`\s*\|/u

/**
 * Render the repository table.
 * @param rows - one row per worktree.
 * @returns the table, header included; an empty placeholder row when there is none.
 */
export function renderRepositoryTable(rows: readonly RepoTableRow[]): string {
  const header = [
    `| ${REPOSITORY_TABLE_COLUMNS.join(' | ')} |`,
    `| ${REPOSITORY_TABLE_COLUMNS.map(() => '---').join(' | ')} |`,
  ].join('\n')
  const body = rows.length === 0
    ? '| — | — | — | — |'
    : rows
      .map(row => `| \`${row.slot}\` | \`${row.repository}\` | \`${row.branch === '' ? '(detached)' : row.branch}\` | \`${row.slot}\` |`)
      .join('\n')
  return `${header}\n${body}`
}

/** What the repository table of one index looks like. */
export interface RepositoryTable {
  /** Whether the document carries the table at all. */
  present: boolean
  /** Worktree slots listed, in document order. */
  slots: string[]
}

/**
 * Read the repository table back from a generated index.
 *
 * Reading stops at the next heading, which is what keeps the reference
 * repositories — a different, three-column table — out of the result.
 * @param content - whole `WORKSPACE.md`.
 * @returns whether the table is there, and which slots it lists.
 */
export function parseRepoTable(content: string): RepositoryTable {
  const header = `| ${REPOSITORY_TABLE_COLUMNS.join(' | ')} |`
  const slots: string[] = []
  let present = false
  let inSection = false
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.startsWith('## ')) {
      inSection = trimmed === REPOSITORY_TABLE_HEADING
      continue
    }
    if (!inSection) continue
    if (trimmed === header) present = true
    const match = REPOSITORY_ROW.exec(trimmed)
    if (match === null) continue
    slots.push(match[1] as string)
    present = true
  }
  return { present, slots }
}

/**
 * Render the generated workspace index.
 * @param workspace - workspace name.
 * @param repos - repository table rows.
 * @param docs - document paths relative to the workspace directory.
 * @param docsDir - configured docs directory name.
 * @returns Markdown document.
 */
function workspaceIndex(
  workspace: string,
  repos: FeatureRepo[],
  docs: string[],
  docsDir: string,
  references: Array<{ slot: string, branch: string, ref: string, present?: boolean }> = [],
): string {
  const table = renderRepositoryTable(repos.map(repo => ({
    slot: repo.name,
    repository: repo.repository ?? repo.name,
    branch: repo.branch,
  })))
  const docLines = docs.length === 0
    ? '- （尚未写入文档）'
    : docs.map(path => `- [\`${path}\`](${path.split(sep).join('/')})`).join('\n')
  return `# ${workspace}

<!-- 本文件由 dsh-feature-workbench 生成：写入文档或创建/移除工作树时会刷新，手改会被覆盖。 -->

> 一个需求一个目录：\`${workspace}/<worktree-slot>\` 是各仓库的工作树；同一真实仓库可以有多个 slot，分支与仓库名保持不变；
> 文档统一放在 \`${docsDir}/\`，评审与提问、Bug 详情都能从这里查到。

${REPOSITORY_TABLE_HEADING}

${table}
${references.length === 0 ? '' : `
## 参考仓库（只读）

| Slot | 分支 | 说明 |
| --- | --- | --- |
${references.map(reference => `| \`${reference.slot}\` | \`${reference.branch}\` | 只读参考，固定在 \`${reference.ref}\`；不建分支、不参与 PR |`).join('\n')}
`}
## 文档

${docLines}

## 目录约定

- PR 评审与提问：\`${docsDir}/pr/<pr>/review-<agent>.md\`（一个 Agent 一份）
- PR 验证记录：\`${docsDir}/pr/<pr>/qa-<agent>.md\`
- Bug 详情：\`${docsDir}/bugs/<日期>-<标题>.md\`
- 写文档用 \`workspace_docs_write\`，查找已存在的需求用 \`workspace_list\`。
`
}

/**
 * Scaffold the docs tree of a workspace without touching existing files.
 * @param workspaceDir - workspace directory.
 * @param settings - normalized plugin settings.
 * @param workspace - workspace name.
 * @returns relative document paths.
 */
export async function ensureDocsTree(
  workspaceDir: string,
  settings: WorkbenchSettings,
  workspace: string,
): Promise<string[]> {
  const docsDir = join(workspaceDir, settings.docsDir)
  await mkdir(join(docsDir, 'pr'), { recursive: true })
  await mkdir(join(docsDir, 'bugs'), { recursive: true })
  await mkdir(join(docsDir, 'notes'), { recursive: true })
  await writeFileIfMissing(join(docsDir, 'README.md'), DOCS_GUIDE)
  await writeFileIfMissing(join(docsDir, 'prd.md'), prdTemplate(workspace))
  // The workspace entry file lives at the root, not in the docs directory: this
  // is the file DSH injects into a Session opened at the workspace root.
  await ensureAgentsMd(workspaceDir, settings, workspace)
  return listDocs(workspaceDir, settings)
}

/**
 * List every Markdown document inside a workspace, sorted by path.
 * @param workspaceDir - workspace directory.
 * @param settings - normalized plugin settings.
 * @returns paths relative to the workspace directory, using the platform separator.
 */
export async function listDocs(workspaceDir: string, settings: WorkbenchSettings): Promise<string[]> {
  const docsDir = join(workspaceDir, settings.docsDir)
  const found: string[] = []
  const walk = async (directory: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const target = join(directory, entry.name)
      if (entry.isDirectory()) await walk(target)
      else if (entry.isFile() && entry.name.endsWith('.md')) found.push(relative(workspaceDir, target))
    }
  }
  await walk(docsDir)
  const sorted = found.sort((left, right) => left.localeCompare(right))
  // The generated index lives at the workspace root; the panel lists it with
  // the documents so it is reachable without leaving the card.
  if (await pathExists(join(workspaceDir, WORKSPACE_INDEX))) sorted.unshift(WORKSPACE_INDEX)
  return sorted
}

/**
 * Append or replace one document.
 * @param workspaceDir - workspace directory.
 * @param settings - normalized plugin settings.
 * @param request - kind, title, body, author, PR, and write mode.
 * @returns the written path and whether it was created or appended.
 */
export async function writeDoc(
  workspaceDir: string,
  settings: WorkbenchSettings,
  request: WriteDocRequest,
): Promise<WrittenDoc> {
  const relativePath = docRelativePath(settings, request.kind, request)
  const target = join(workspaceDir, relativePath)
  const exists = await pathExists(target)
  const stamp = new Date().toISOString()
  const author = authorLabel(request.author)
  const body = request.content.endsWith('\n') ? request.content : `${request.content}\n`
  const section = `_${stamp} · ${author}_\n\n${body}`
  const mode = request.mode === 'overwrite' ? 'overwrite' : 'append'
  let next: string
  if (!exists || mode === 'overwrite') {
    next = `# ${request.title}\n\n${section}`
  } else {
    const previous = await readFile(target, 'utf8')
    next = `${previous.replace(/\s+$/u, '')}\n\n## ${request.title}\n\n${section}`
  }
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, next, 'utf8')
  return { path: target, relativePath, created: !exists, appended: exists && mode === 'append' }
}

/**
 * Describe the worktrees currently sitting in a workspace directory.
 * @param workspaceDir - workspace directory.
 * @param settings - normalized plugin settings.
 * @param options - cancellation, timeout, and whether to include dirty state.
 * @returns repository rows sorted by name.
 */
export async function describeWorkspaceRepos(
  workspaceDir: string,
  settings: WorkbenchSettings,
  options: DescribeOptions = {},
): Promise<FeatureRepo[]> {
  const { includeStatus = false, signal, timeoutMs } = options
  let entries
  try {
    entries = await readdir(workspaceDir, { withFileTypes: true })
  } catch {
    return []
  }
  const directories = entries
    .filter(entry => entry.isDirectory()
      && !entry.name.startsWith('.')
      && entry.name !== settings.docsDir
      && entry.name !== 'refs')
    .map(entry => entry.name)
  // Describe the worktrees concurrently: each one costs Git calls.
  const limit = 6
  const groups: string[][] = []
  for (let index = 0; index < directories.length; index += limit) groups.push(directories.slice(index, index + limit))
  const rows: FeatureRepo[] = []
  for (const group of groups) {
    const described = await Promise.all(group.map(async (name): Promise<FeatureRepo | undefined> => {
      const directory = join(workspaceDir, name)
      // One `worktree list` answers every question a row asks: whether this
      // directory is a registered worktree at all (so a plain folder inside a
      // checkout is skipped), which checkout it came from, and which branch it
      // has out. Reading the root and the branch with `rev-parse` as well made
      // this three Git processes per worktree, which is what the panel list used
      // to pay for on every open.
      const worktrees = await worktreeEntries(directory, { signal, timeoutMs })
      const self = await worktreeAt(worktrees, directory)
      if (self === undefined) return undefined
      const state = includeStatus
        ? await checkoutState(directory, { signal, timeoutMs })
        : { branch: self.branch, dirty: false }
      const repo: FeatureRepo = {
        name,
        repository: basename(worktrees[0]?.path ?? directory),
        path: directory,
        branch: state.branch,
      }
      if (includeStatus) repo.dirty = state.dirty
      return repo
    }))
    for (const repo of described) if (repo !== undefined) rows.push(repo)
  }
  return rows.sort((left, right) => left.name.localeCompare(right.name))
}

/**
 * Find the `git worktree list` entry describing one directory.
 *
 * A directory belongs to a repository whether or not it is the top of a
 * worktree; only a registered entry means "this directory is the checkout
 * itself". Git reports canonical paths, so both sides are resolved first.
 * @param worktrees - entries from `git worktree list --porcelain`.
 * @param directory - directory to match.
 * @returns the matching entry, or undefined when the directory is not a worktree root.
 */
async function worktreeAt(worktrees: readonly WorktreeEntry[], directory: string): Promise<WorktreeEntry | undefined> {
  const wanted = await canonicalPath(directory)
  for (const entry of worktrees) {
    // A bare repository registers itself but has no working tree to describe.
    if (entry.bare) continue
    if (await canonicalPath(entry.path) === wanted) return entry
  }
  return undefined
}

/**
 * Regenerate `WORKSPACE.md` from the directory's current contents.
 * @param workspaceDir - workspace directory.
 * @param settings - normalized plugin settings.
 * @param workspace - workspace name.
 * @param options - cancellation and timeout.
 * @returns the index path and the documents it links.
 */
export async function syncWorkspaceIndex(
  workspaceDir: string,
  settings: WorkbenchSettings,
  workspace: string,
  options: DescribeOptions = {},
): Promise<{ path: string; docs: string[] }> {
  const repos = await describeWorkspaceRepos(workspaceDir, settings, options)
  const docs = await listDocs(workspaceDir, settings)
  const references = await describeReferences(workspaceDir, { signal: options.signal, timeoutMs: options.timeoutMs ?? 15_000 })
  const target = join(workspaceDir, WORKSPACE_INDEX)
  await writeFile(target, workspaceIndex(workspace, repos, docs, settings.docsDir, references), 'utf8')
  // The old marker is replaced, so one directory has exactly one index.
  if (target !== join(workspaceDir, LEGACY_FEATURE_INDEX)) {
    await rm(join(workspaceDir, LEGACY_FEATURE_INDEX), { force: true })
  }
  return { path: target, docs }
}
