/**
 * Workspace-level `AGENTS.md`: the one file a Session opened at the workspace
 * root receives for free, so it carries only what nothing else knows.
 *
 * The repository table and the document list are authoritative in
 * `WORKSPACE.md`, which the plugin regenerates. Copying them here would create a
 * second definition that drifts, and this file is injected into every related
 * Session, so duplicate content costs context on every turn.
 *
 * The questions only a human can answer are inline slots: a `<!-- wb:key -->`
 * marker with the value written after it. Filling rewrites a file the user also
 * edits by hand, so the refusal rules matter more than the write rules — a slot
 * that already has a value is never touched, and a deleted marker means the user
 * has taken that section over.
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { WorkbenchSettings } from './config.js'
import { pathExists } from './git.js'

/** The workspace entry file. */
export const AGENTS_FILE = 'AGENTS.md'

/** Glossary file scaffolded alongside it. */
export const GLOSSARY_FILE = 'GLOSSARY.md'

/** Every answerable slot, in the order the template lists them. */
export const SLOT_KEYS = [
  'proto.link',
  'test.env.front',
  'test.env.back',
  'test.env.creds',
  'repo.start',
  'conventions',
] as const

/** One answerable slot key. */
export type SlotKey = typeof SLOT_KEYS[number]

/** Answers to write, keyed by slot. */
export type SlotAnswers = Partial<Record<SlotKey, string>>

/** Current state of one slot found in a file. */
export interface SlotState {
  key: SlotKey
  /** Value written after the marker; empty when nothing has been filled. */
  value: string
  /** Whether the placeholder is still present, meaning "safe to fill". */
  todo: boolean
}

/** Placeholder that keeps a slot visibly unanswered. */
const TODO = '<!-- TODO -->'

/** A `<!-- wb:key -->` marker on one line. */
const MARKER = /<!--\s*wb:([a-z0-9.-]+)\s*-->/u

/** Glossary scaffold: the convention, not the content. */
const GLOSSARY_TEMPLATE = `# 词汇表

> 项目里容易被说岔的词，只在这里定义。加词条的时机：一个词有两种叫法，或同一个词在做两件事。
`

/**
 * Render the workspace entry file.
 * @param workspace - workspace name, used as the document title.
 * @param docsDir - configured docs directory name.
 * @returns Markdown template with six empty slots.
 */
export function agentsTemplate(workspace: string, docsDir: string): string {
  return `# ${workspace}

> 仓库表见 \`WORKSPACE.md\`，文档见 \`${docsDir}/\`（prd、design、adr、pr/、bugs/）。

<!-- 这份文件只写"只有它才知道的事"。仓库表与文档清单不在这里，见上面一行指针。 -->

## 它是什么

<!-- 一到三句：谁在什么场景下用它，解决什么问题。可参考 \`${docsDir}/prd.md\`。 -->

## 产品原型

- 原型：<!-- wb:proto.link --> ${TODO}

## 测试环境

- 前端：<!-- wb:test.env.front --> ${TODO}
- 后端：<!-- wb:test.env.back --> ${TODO}
- 账号：<!-- wb:test.env.creds --> ${TODO}

## 怎么启动

<!-- wb:repo.start --> ${TODO}

## 约定与禁忌

<!-- wb:conventions --> ${TODO}
`
}

/**
 * The slot key a line carries, if any.
 * @param line - one line of the document.
 * @returns the known key, or undefined for an unknown or absent marker.
 */
function markerKey(line: string): SlotKey | undefined {
  const match = MARKER.exec(line)
  if (match === null) return undefined
  return SLOT_KEYS.find(key => key === match[1])
}

/**
 * Collapse an answer onto the single line that holds its slot.
 *
 * This is the only folding rule: the interview normalizes what it asks back the
 * same way, so "the value read from the file equals the value that was written"
 * stays true instead of silently reporting `filled: []`.
 * @param value - raw answer, possibly multi-line.
 * @returns one trimmed line; empty when nothing was answered.
 */
export function singleLine(value: string | undefined): string {
  if (value === undefined) return ''
  return value
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
    .join(' ')
}

/**
 * State of a slot from the text that follows its marker.
 * @param key - slot the marker names.
 * @param rest - the rest of that line, marker included in what came before.
 * @returns the slot's value and whether it still carries the placeholder.
 */
function slotStateOf(key: SlotKey, rest: string): SlotState {
  return {
    key,
    value: rest.replace(TODO, '').trim(),
    todo: rest.includes(TODO),
  }
}

/**
 * Whether a slot still wants an answer, which is also whether filling may replace it.
 *
 * A hand-written value is the user's; an empty slot and one still carrying the
 * placeholder are open. Asking and filling must agree on this, or a slot the
 * filler would overwrite is never asked about and its badge never clears.
 * @param slot - current state of one slot.
 * @returns whether the slot is open.
 */
export function isSlotFillable(slot: SlotState): boolean {
  return slot.value === '' || slot.todo
}

/**
 * Read every slot the document currently carries.
 *
 * A key with no marker is absent rather than empty: the user deleted it.
 * @param content - whole document.
 * @returns slots in template order.
 */
export function readSlots(content: string): SlotState[] {
  const found = new Map<SlotKey, SlotState>()
  for (const line of content.split('\n')) {
    const key = markerKey(line)
    if (key === undefined) continue
    const match = MARKER.exec(line)
    const end = match === null ? 0 : (match.index ?? 0) + match[0].length
    found.set(key, slotStateOf(key, line.slice(end)))
  }
  return SLOT_KEYS
    .filter(key => found.has(key))
    .map(key => found.get(key) as SlotState)
}

/**
 * Write one answer into its slot.
 * @param content - whole document.
 * @param key - slot to write.
 * @param answer - already collapsed to one line.
 * @returns the document, unchanged when the slot is missing or already answered.
 */
function fillOne(content: string, key: SlotKey, answer: string): string {
  const escaped = key.replace(/\./gu, '\\.')
  const match = new RegExp(`<!--\\s*wb:${escaped}\\s*-->`, 'u').exec(content)
  if (match === null) return content
  const markerEnd = (match.index ?? 0) + match[0].length
  const lineEnd = content.indexOf('\n', markerEnd)
  const rest = content.slice(markerEnd, lineEnd === -1 ? content.length : lineEnd)
  // Anything already written by hand wins; a leftover placeholder may be replaced.
  if (!isSlotFillable(slotStateOf(key, rest))) return content
  const tail = lineEnd === -1 ? '' : content.slice(lineEnd)
  return `${content.slice(0, markerEnd)} ${answer}${tail}`
}

/**
 * Fill the slots the given answers cover.
 *
 * Idempotent: filling the same answers twice changes nothing the second time.
 * @param content - whole document.
 * @param answers - values keyed by slot; empty values are skipped.
 * @returns the updated document.
 */
export function fillSlots(content: string, answers: SlotAnswers): string {
  let next = content
  for (const key of SLOT_KEYS) {
    const answer = singleLine(answers[key])
    if (answer === '') continue
    next = fillOne(next, key, answer)
  }
  return next
}

/**
 * Create a file only when it is missing.
 * @param target - absolute path.
 * @param content - file content.
 * @returns whether the file was created.
 */
export async function writeFileIfMissing(target: string, content: string): Promise<boolean> {
  if (await pathExists(target)) return false
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, content, 'utf8')
  return true
}

/**
 * Scaffold the workspace entry file and glossary without touching what exists.
 * @param workspaceDir - absolute workspace directory.
 * @param settings - normalized plugin settings.
 * @param workspace - workspace name.
 */
export async function ensureAgentsMd(
  workspaceDir: string,
  settings: WorkbenchSettings,
  workspace: string,
): Promise<void> {
  await writeFileIfMissing(join(workspaceDir, AGENTS_FILE), agentsTemplate(workspace, settings.docsDir))
  await writeFileIfMissing(join(workspaceDir, GLOSSARY_FILE), GLOSSARY_TEMPLATE)
}
