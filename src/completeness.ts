/**
 * How complete a Workspace's basic information is.
 *
 * Derived from the two files that own the facts, on every request: the answer
 * slots in `AGENTS.md` and the repository table in `WORKSPACE.md`. There is no
 * state to keep in sync and no write path — the panel only ever reads this.
 *
 * What counts, and what deliberately does not:
 *
 * - A slot counts only while it still carries the `<!-- TODO -->` placeholder.
 *   A marker the user deleted means they took that section over, and a badge
 *   that kept counting it could never be cleared. A missing `AGENTS.md` owes all
 *   of them: none of the answers exists.
 * - The repository table counts as one item when it disagrees with the worktree
 *   directories that are really there. Comparing against the filesystem (a
 *   directory holding a `.git` entry is a registered worktree) keeps this read
 *   free of Git processes, which is what lets the badge be a separate cheap
 *   request instead of a field on the list.
 * - `prd` and `design` are documents, not basic information. They never count.
 */

import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { AGENTS_FILE, SLOT_KEYS, readSlots } from './agents-md.js'
import type { SlotKey } from './agents-md.js'
import type { WorkbenchSettings } from './config.js'
import { WORKSPACE_INDEX } from './docs.js'
import { isDirectory, pathExists } from './git.js'
import { requireWorkspaceName } from './layout.js'
import type { PanelCompleteness, PanelCompletenessItem } from './panel-types.js'

/** Item key of the repository table in `WORKSPACE.md`. */
export const REPOSITORY_TABLE_KEY = 'workspace.repos'

/** Heading that owns the repository table. */
const REPOSITORY_HEADING = '## 仓库工作树'

/** A repository row's first cell: the worktree slot, in backticks. */
const REPOSITORY_ROW = /^\|\s*`([^`]+)`\s*\|/u

/** Human labels of the answer slots, matching the template's sections. */
const SLOT_LABELS: Readonly<Record<SlotKey, string>> = {
  'proto.link': '产品原型',
  'test.env.front': '测试环境 · 前端地址',
  'test.env.back': '测试环境 · 后端地址',
  'test.env.creds': '测试环境 · 账号',
  'repo.start': '启动命令',
  conventions: '约定与禁忌',
}

/** The repository table, described the way the panel lists it. */
const REPOSITORY_ITEM: PanelCompletenessItem = {
  key: REPOSITORY_TABLE_KEY,
  label: '仓库表（WORKSPACE.md 的「仓库工作树」）',
}

/** What a scan found on disk. */
export interface CompletenessSource {
  /** `AGENTS.md` content, or undefined when the file is missing. */
  agents?: string
  /** `WORKSPACE.md` content, or undefined when the file is missing. */
  index?: string
  /** Worktree directory names the Workspace actually holds. */
  worktrees: string[]
}

/**
 * Worktree slots the generated index lists.
 *
 * The reference-repository table is a different section with three columns, so
 * reading stops at the next heading and leaves it out.
 * @param content - whole `WORKSPACE.md`.
 * @returns slots in document order.
 */
export function readRepositorySlots(content: string): string[] {
  const slots: string[] = []
  let inSection = false
  for (const line of content.split('\n')) {
    if (line.startsWith('## ')) {
      inSection = line.trim() === REPOSITORY_HEADING
      continue
    }
    if (!inSection) continue
    const match = REPOSITORY_ROW.exec(line.trim())
    if (match === null) continue
    slots.push(match[1] as string)
  }
  return slots
}

/**
 * Whether the repository table agrees with the worktrees on disk.
 * @param content - `WORKSPACE.md` content, when the file exists.
 * @param worktrees - worktree directory names actually present.
 * @returns whether every worktree is listed and no listed row is stale.
 */
function repositoryTableMatches(content: string | undefined, worktrees: string[]): boolean {
  if (content === undefined) return false
  const listed = readRepositorySlots(content).sort()
  const present = [...worktrees].sort()
  if (listed.length !== present.length) return false
  return listed.every((slot, index) => slot === present[index])
}

/**
 * Derive the missing items from file contents and the worktrees on disk.
 * @param workspace - Workspace directory name.
 * @param source - the two documents and the worktree slots.
 * @returns the missing items, slots first in template order, then the table.
 */
export function deriveCompleteness(workspace: string, source: CompletenessSource): PanelCompleteness {
  const missing: PanelCompletenessItem[] = []
  if (source.agents === undefined) {
    // An old Workspace has no entry file at all: every answer is still owed.
    for (const key of SLOT_KEYS) missing.push({ key, label: SLOT_LABELS[key] })
  } else {
    for (const slot of readSlots(source.agents)) {
      if (!slot.todo) continue
      missing.push({ key: slot.key, label: SLOT_LABELS[slot.key] })
    }
  }
  if (!repositoryTableMatches(source.index, source.worktrees)) missing.push(REPOSITORY_ITEM)
  return {
    workspace,
    count: missing.length,
    missing,
    scannedAt: new Date().toISOString(),
  }
}

/**
 * Worktree slots present in a Workspace directory.
 *
 * A worktree carries a `.git` entry whether it is a linked worktree (a file) or
 * a full checkout (a directory), so this says "registered worktree" without
 * starting a Git process. The docs directory, the reference repositories, and
 * dot directories are not development worktrees.
 * @param workspaceDir - absolute Workspace directory.
 * @param settings - normalized plugin settings.
 * @returns the worktree slot names, sorted.
 */
export async function scanWorktreeSlots(
  workspaceDir: string,
  settings: WorkbenchSettings,
): Promise<string[]> {
  let entries
  try {
    entries = await readdir(workspaceDir, { withFileTypes: true })
  } catch {
    return []
  }
  const slots: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith('.') || entry.name === settings.docsDir || entry.name === 'refs') continue
    if (await pathExists(join(workspaceDir, entry.name, '.git'))) slots.push(entry.name)
  }
  return slots.sort()
}

/**
 * Read one text file, treating "not there" as "no content".
 * @param path - absolute file path.
 * @returns the text, or undefined when it cannot be read.
 */
async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * Scan one Workspace and derive what is still missing.
 *
 * Reads `AGENTS.md`, `WORKSPACE.md`, and the Workspace's directory entries. It
 * runs no Git and writes nothing, so the panel can call it per card.
 * @param root - canonical project root.
 * @param settings - normalized plugin settings.
 * @param slot - Workspace directory name.
 * @returns the missing items for that Workspace.
 * @throws when the project has no Workspace with that name.
 */
export async function scanCompleteness(
  root: string,
  settings: WorkbenchSettings,
  slot: string,
): Promise<PanelCompleteness> {
  const workspace = requireWorkspaceName(slot)
  const workspaceDir = join(root, workspace)
  if (!(await isDirectory(workspaceDir))) throw new Error(`没有名为 ${workspace} 的 Workspace`)
  const [agents, index, worktrees] = await Promise.all([
    readText(join(workspaceDir, AGENTS_FILE)),
    readText(join(workspaceDir, WORKSPACE_INDEX)),
    scanWorktreeSlots(workspaceDir, settings),
  ])
  return deriveCompleteness(workspace, {
    ...(agents === undefined ? {} : { agents }),
    ...(index === undefined ? {} : { index }),
    worktrees,
  })
}
