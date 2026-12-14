/**
 * `workspace_interview`: collect the basic-info answers only a human can give.
 *
 * The questions reach a human only through a live Agent turn, because the Host
 * forwards structured questions only for a live Agent scope (ADR 0002). The
 * answers land in the `<!-- wb:key -->` slots of the workspace `AGENTS.md`,
 * where the user also writes by hand, so the write rules — ask only what is
 * still empty, never touch a value, never resurrect a deleted marker — matter
 * more than the ask itself. The file is read again right before the write,
 * because the wait can last ten minutes and the user edits it meanwhile.
 *
 * A timed wait that expires writes nothing. That is the whole of "late answers
 * are not backfilled": the Host delivers a late reply as a new Session message,
 * not as this call's return value, and nothing here listens for it.
 */

import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AskUserQuestionItem, ToolRunContext, UserQuestionsServiceLike, WorkbenchContext } from './dsh.js'
import type { WorkbenchSettings } from './config.js'
import {
  AGENTS_FILE,
  SLOT_KEYS,
  ensureAgentsMd,
  fillSlots,
  isSlotFillable,
  readSlots,
  singleLine,
  type SlotAnswers,
  type SlotKey,
} from './agents-md.js'
import { boundWorkspaceName } from './bound.js'
import { isDirectory, pathExists } from './git.js'
import { requireWorkspaceName, workspacePath } from './layout.js'
import { listRepositoryDirs, resolveRoot } from './workspaces.js'

/** Foreground wait for the whole question batch: ten minutes (design decision 8). */
export const INTERVIEW_TIMEOUT_MS = 10 * 60 * 1000

/** Most start-command candidates offered at once. */
const MAX_START_CANDIDATES = 4

/** What to ask for one slot. The answer is written after its marker. */
interface QuestionSpec {
  question: string
  header?: string
  detail?: string
}

const QUESTIONS: Record<SlotKey, QuestionSpec> = {
  'proto.link': {
    question: '产品原型在哪？',
    header: '产品原型',
    detail: '链接或文件路径都行；没有就跳过。',
  },
  'test.env.front': {
    question: '测试环境的前端地址是什么？',
    header: '测试环境',
    detail: '写可访问的地址；没有就跳过。',
  },
  'test.env.back': {
    question: '测试环境的后端地址是什么？',
    header: '测试环境',
    detail: '写可访问的地址；没有就跳过。',
  },
  'test.env.creds': {
    question: '测试账号从哪里取？',
    header: '测试环境',
    detail: '写账号来源（密码库条目、共用账号说明等），不要贴明文密码。',
  },
  conventions: {
    question: '这个需求有哪些约定和禁忌？',
    header: '约定与禁忌',
    detail: '例如不能直接提交到 main、必须走哪个网关；没有就跳过。',
  },
  'repo.start': {
    question: '用什么命令把服务跑起来？',
    header: '怎么启动',
    detail: '已探测到候选命令，选一个，或另填自己的命令。',
  },
}

/** Result of one interview run. */
export interface InterviewResult {
  root: string
  workspace: string
  workspaceDir: string
  agentsFile: string
  /** How many questions were put to the human. */
  asked: number
  /** True when the timed wait expired; nothing was written. */
  pending: boolean
  /** Slot keys written in this run. */
  filled: SlotKey[]
  /** Asked slots the human skipped or left empty. */
  skipped: SlotKey[]
  /** Slots that already had a value and were therefore not asked. */
  answered: SlotKey[]
  timeoutMs: number
}

/** The part of an interview run a create result carries. */
export interface InterviewSummary {
  asked: number
  pending: boolean
  filled: SlotKey[]
  skipped: SlotKey[]
  answered: SlotKey[]
}

/**
 * Reduce a full run to the counters a create result needs.
 * @param result - one interview run.
 * @returns the summary without paths or the wait length.
 */
export function summarizeInterview(result: InterviewResult): InterviewSummary {
  return {
    asked: result.asked,
    pending: result.pending,
    filled: result.filled,
    skipped: result.skipped,
    answered: result.answered,
  }
}

/** Facts the caller already knows, so a create call need not resolve them twice. */
export interface InterviewOptions {
  workspace?: string
  root?: string
  workspaceDir?: string
}

/**
 * Read the optional question service off the plugin context.
 *
 * A Child plugin receives it as a declared dependency; a plain context can only
 * look it up, and headless profiles have neither.
 * @param ctx - plugin context, scoped or not.
 * @returns the service, or undefined when this profile cannot ask.
 */
export function userQuestionsOf(ctx: WorkbenchContext): UserQuestionsServiceLike | undefined {
  return ctx.userQuestions ?? (ctx.get?.('userQuestions') as UserQuestionsServiceLike | undefined)
}

/**
 * Compose one question per missing slot.
 * @param key - slot to ask about.
 * @param candidates - detected start commands, offered as options.
 * @returns the question to display.
 */
function questionFor(key: SlotKey, candidates: string[]): AskUserQuestionItem {
  const spec = QUESTIONS[key]
  if (key === 'repo.start' && candidates.length > 0) {
    return {
      id: key,
      question: spec.question,
      header: spec.header,
      detail: spec.detail,
      options: candidates.map(label => ({ label })),
    }
  }
  if (key === 'repo.start') {
    return {
      id: key,
      question: spec.question,
      header: spec.header,
      detail: '没有探测到候选；直接写启动命令，或跳过。',
    }
  }
  return {
    id: key,
    question: spec.question,
    ...(spec.header === undefined ? {} : { header: spec.header }),
    ...(spec.detail === undefined ? {} : { detail: spec.detail }),
  }
}

/**
 * Probe repository directories for plausible start commands.
 *
 * Detection is best effort and read-only: a missing or malformed file only
 * removes a candidate. The human always gets to confirm or override.
 * @param workspaceDir - workspace directory.
 * @param settings - normalized plugin settings, for the docs directory to skip.
 * @returns candidate commands, at most {@link MAX_START_CANDIDATES}.
 */
export async function detectStartCommands(
  workspaceDir: string,
  settings: WorkbenchSettings,
): Promise<string[]> {
  const repos = await listRepositoryDirs(workspaceDir, settings)
  const candidates: string[] = []
  for (const repo of repos) {
    if (candidates.length >= MAX_START_CANDIDATES) break
    const directory = join(workspaceDir, repo)
    const prefix = `cd ${repo} && `
    for (const script of await packageScripts(directory)) {
      candidates.push(`${prefix}pnpm run ${script}`)
      if (candidates.length >= MAX_START_CANDIDATES) break
    }
    if (candidates.length >= MAX_START_CANDIDATES) break
    for (const target of await makeTargets(directory)) {
      candidates.push(`${prefix}make ${target}`)
      if (candidates.length >= MAX_START_CANDIDATES) break
    }
    if (candidates.length >= MAX_START_CANDIDATES) break
    if (await hasComposeFile(directory)) candidates.push(`${prefix}docker compose up`)
  }
  return [...new Set(candidates)].slice(0, MAX_START_CANDIDATES)
}

/** Script names that plausibly start a development server, in preference order. */
const START_SCRIPTS = ['dev', 'start', 'serve', 'develop']

/**
 * Start scripts declared by a `package.json`.
 * @param directory - candidate repository directory.
 * @returns matching script names, in preference order.
 */
async function packageScripts(directory: string): Promise<string[]> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  } catch {
    return []
  }
  if (parsed === null || typeof parsed !== 'object') return []
  const scripts = (parsed as { scripts?: unknown }).scripts
  if (scripts === null || typeof scripts !== 'object') return []
  const names = Object.keys(scripts as Record<string, unknown>)
  return START_SCRIPTS.filter(name => names.includes(name))
}

/** Make targets that plausibly start a service, in preference order. */
const START_TARGETS = ['run', 'dev', 'start', 'serve']

/**
 * Start targets declared by a `Makefile`.
 * @param directory - candidate repository directory.
 * @returns matching target names, in preference order.
 */
async function makeTargets(directory: string): Promise<string[]> {
  let content: string
  try {
    content = await readFile(join(directory, 'Makefile'), 'utf8')
  } catch {
    return []
  }
  const declared = new Set<string>()
  for (const line of content.split('\n')) {
    const match = /^([A-Za-z0-9_.-]+)\s*:/u.exec(line)
    if (match !== null) declared.add(match[1] as string)
  }
  return START_TARGETS.filter(name => declared.has(name))
}

/** Compose file names, in the order Docker itself prefers them. */
const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml']

/**
 * Whether a directory carries a Compose file.
 * @param directory - candidate repository directory.
 * @returns true when one of the standard names exists.
 */
async function hasComposeFile(directory: string): Promise<boolean> {
  for (const name of COMPOSE_FILES) {
    if (await pathExists(join(directory, name))) return true
  }
  return false
}

/**
 * Collapse one answer into the single line its slot occupies.
 * @param answer - selected option labels and optional free text.
 * @returns the value to write; empty when the human skipped the question.
 */
function answerValue(answer: { selected: string[], custom?: string }): string {
  const custom = answer.custom?.trim() ?? ''
  const raw = custom !== ''
    ? custom
    : answer.selected.map(label => label.trim()).filter(label => label !== '').join(' / ')
  // A slot lives on one line, and folding happens in exactly one place: the same
  // helper `fillSlots` applies, so the read-back comparison sees what was written.
  return singleLine(raw)
}

/**
 * Ask the missing basic-info questions and write the answers into `AGENTS.md`.
 *
 * Only the slots filling would replace are asked, so a value written by hand is
 * never overwritten and re-answering means deleting it first. A deleted marker
 * is absent from {@link readSlots} and is therefore neither asked nor written.
 * The file is re-read after the wait, so edits made while the questions were on
 * screen survive the write-back.
 * @param ctx - plugin context carrying the question service.
 * @param settings - normalized plugin settings.
 * @param exec - Agent turn asking the questions.
 * @param options - workspace facts a create call already resolved.
 * @returns which slots were filled, skipped, or left alone.
 */
export async function runInterview(
  ctx: WorkbenchContext,
  settings: WorkbenchSettings,
  exec: ToolRunContext,
  options: InterviewOptions = {},
): Promise<InterviewResult> {
  const service = userQuestionsOf(ctx)
  if (service === undefined) {
    throw new Error('当前 Host 没有 userQuestions 服务，无法发起问答；请在 Web 或 Desktop 会话里重试')
  }
  const agent = exec.agent
  if (agent === undefined) throw new Error('workspace_interview 需要 Agent 会话')

  // An explicit name is model-supplied and must be one safe path segment, exactly
  // as every other entry point treats it: `../x` would otherwise scaffold a file
  // outside the project root.
  const explicit = options.workspace === undefined || options.workspace.trim() === ''
    ? undefined
    : requireWorkspaceName(options.workspace)
  const root = options.root ?? await resolveRoot(ctx, settings, exec)
  const workspace = explicit ?? await boundWorkspaceName(ctx, root, agent)
  if (workspace === undefined) {
    throw new Error('无法确定 Workspace：传入 workspace，或先用 working_directory 进入 <Workspace>/<repo> 目录')
  }
  const workspaceDir = options.workspaceDir ?? workspacePath(root, workspace)
  const agentsFile = join(workspaceDir, AGENTS_FILE)

  // Interviewing answers an existing Workspace; it must not create one. A typo in
  // a legal name would otherwise leave a phantom directory holding only a
  // template, which no other entry point would ever have created.
  if (!(await isDirectory(workspaceDir))) throw new Error(`没有名为 ${workspace} 的 Workspace`)

  // An old Workspace may predate the entry file. Scaffold it first, otherwise
  // answered slots would be silently dropped: filling a missing marker is a no-op.
  await ensureAgentsMd(workspaceDir, settings, workspace)
  const content = await readFile(agentsFile, 'utf8')
  const slots = readSlots(content)
  // Ask exactly what filling would replace, so a slot that carries a leftover
  // placeholder is asked about instead of keeping the badge on for ever.
  const askable = slots.filter(slot => isSlotFillable(slot)).map(slot => slot.key)
  const answered = slots.filter(slot => !isSlotFillable(slot)).map(slot => slot.key)

  const candidates = askable.includes('repo.start') ? await detectStartCommands(workspaceDir, settings) : []
  const questions = askable.map(key => questionFor(key, candidates))
  if (questions.length === 0) {
    return {
      root,
      workspace,
      workspaceDir,
      agentsFile,
      asked: 0,
      pending: false,
      filled: [],
      skipped: [],
      answered,
      timeoutMs: INTERVIEW_TIMEOUT_MS,
    }
  }
  if (exec.callId === undefined) {
    throw new Error('workspace_interview 需要工具调用的 callId 才能设置超时（真实 Agent 回合总会提供）')
  }

  const outcome = await service.askTimed(
    { questions, agent, signal: exec.signal },
    exec.callId,
    INTERVIEW_TIMEOUT_MS,
  )
  if ('pending' in outcome) {
    // The wait expired: the human may still answer later, as a new message.
    // Nothing is written, and no listener is installed to backfill it.
    return {
      root,
      workspace,
      workspaceDir,
      agentsFile,
      asked: questions.length,
      pending: true,
      filled: [],
      skipped: [],
      answered,
      timeoutMs: INTERVIEW_TIMEOUT_MS,
    }
  }

  const answers: SlotAnswers = {}
  const skipped: SlotKey[] = []
  for (const key of askable) {
    const answer = outcome.answers.find(item => item.id === key)
    const value = answer === undefined ? '' : answerValue(answer)
    // An empty answer is the human's "skip": leave the TODO placeholder alone.
    if (value === '') skipped.push(key)
    else answers[key] = value
  }
  // The human edits this file by hand, and the wait above can last ten minutes:
  // fill the content that is on disk now, not the snapshot taken before asking.
  // A value written during the wait is then kept, and a marker deleted during it
  // is not resurrected — the write rules apply to the file as the user left it.
  let current: string | undefined
  try {
    current = await readFile(agentsFile, 'utf8')
  } catch {
    // The file vanished while the questions were open: there is nothing to fill,
    // and rewriting it would undo the deletion.
    current = undefined
  }
  const next = current === undefined ? undefined : fillSlots(current, answers)
  const filled: SlotKey[] = []
  if (next !== undefined && next !== current) {
    await writeFile(agentsFile, next, 'utf8')
    // Read back rather than assume: a slot is refused when its marker vanished
    // from the fresh content, so it must not be reported as filled.
    const written = new Map(readSlots(next).map(slot => [slot.key, slot.value]))
    for (const key of askable) {
      const value = answers[key]
      if (value !== undefined && written.get(key) === value) filled.push(key)
    }
  }
  return {
    root,
    workspace,
    workspaceDir,
    agentsFile,
    asked: questions.length,
    pending: false,
    filled,
    skipped,
    answered,
    timeoutMs: INTERVIEW_TIMEOUT_MS,
  }
}
