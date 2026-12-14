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
 * - The repository table counts as one item when it is not there: no
 *   `WORKSPACE.md`, or no table in it. That is the one table problem a
 *   regenerate or a re-record fixes. Whether the table agrees with the worktrees
 *   on disk is deliberately not asked — a half-created worktree or a lagging
 *   list would then hold the badge on with nothing the interview can answer,
 *   while an empty table is simply a docs-only Workspace.
 * - `prd` and `design` are documents, not basic information. They never count.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { AGENTS_FILE, SLOT_KEYS, readSlots } from './agents-md.js'
import type { SlotKey } from './agents-md.js'
import { WORKSPACE_INDEX, parseRepoTable } from './docs.js'
import { isDirectory } from './git.js'
import { requireWorkspaceName } from './layout.js'
import type { PanelCompleteness, PanelCompletenessItem } from './panel-types.js'

/** Item key of the repository table in `WORKSPACE.md`. */
export const REPOSITORY_TABLE_KEY = 'workspace.repos'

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
}

/**
 * Whether `WORKSPACE.md` carries the repository table at all.
 * @param content - `WORKSPACE.md` content, when the file exists.
 * @returns false when the file or its table is missing.
 */
function hasRepositoryTable(content: string | undefined): boolean {
  return content !== undefined && parseRepoTable(content).present
}

/**
 * Derive the missing items from the two documents.
 * @param workspace - Workspace directory name.
 * @param source - the two documents.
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
  if (!hasRepositoryTable(source.index)) missing.push(REPOSITORY_ITEM)
  return {
    workspace,
    count: missing.length,
    missing,
    scannedAt: new Date().toISOString(),
  }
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
 * Reads `AGENTS.md` and `WORKSPACE.md`. It runs no Git and writes nothing, so
 * the panel can call it per card.
 * @param root - canonical project root.
 * @param slot - Workspace directory name.
 * @returns the missing items for that Workspace.
 * @throws when the project has no Workspace with that name.
 */
export async function scanCompleteness(
  root: string,
  slot: string,
): Promise<PanelCompleteness> {
  const workspace = requireWorkspaceName(slot)
  const workspaceDir = join(root, workspace)
  if (!(await isDirectory(workspaceDir))) throw new Error(`没有名为 ${workspace} 的 Workspace`)
  const [agents, index] = await Promise.all([
    readText(join(workspaceDir, AGENTS_FILE)),
    readText(join(workspaceDir, WORKSPACE_INDEX)),
  ])
  return deriveCompleteness(workspace, {
    ...(agents === undefined ? {} : { agents }),
    ...(index === undefined ? {} : { index }),
  })
}
