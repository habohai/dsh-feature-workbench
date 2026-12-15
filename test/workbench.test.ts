/**
 * Unit and integration coverage for the workspace workbench.
 *
 * The integration cases build real Git repositories in a temporary project, so
 * the layout, branch, docs, adopt, and remove behaviours are exercised exactly
 * as the installed plugin runs them.
 */

import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { execFile } from 'node:child_process'
import { promises as fsPromises } from 'node:fs'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, test } from 'node:test'
import { promisify } from 'node:util'
import { normalizeConfig } from '../src/config.js'
import type {
  AgentLike,
  AskUserQuestionItem,
  TimedUserQuestionResult,
  ToolDefinitionLike,
  ToolRunContext,
  UserQuestionsServiceLike,
  WorkbenchContext,
} from '../src/dsh.js'
import type { ConfigEditorServiceLike, CredentialsServiceLike } from '../src/dsh.js'
import { giteeApiBase, listBranchPulls, parseGiteeRemote, pullMatchesBranch, summarizePull, tokenRefForHost } from '../src/gitee.js'
import { githubApiBase, githubTokenRef, listGithubPulls, summarizeGithubPull } from '../src/github.js'
import { collectPulls } from '../src/pulls.js'
import { readConfigSnapshot, storeToken } from '../src/settings-store.js'
import { titleFromSessionLog } from '../src/session-titles.js'
import { zstdCompressSync } from 'node:zlib'
import { listPrFiles, prFilePatch } from '../src/pr-diff.js'
import { commitFiles, commitPatch, listHistory, worktreePatch } from '../src/history.js'
import { apply } from '../src/index.js'
import { inferFeature } from '../src/migrate.js'
import { handlePanelRequest, resolveRouteRoot, resolveSessionTitles } from '../src/panel-routes.js'
import { onWorkbenchChange, publishWorkbenchChange } from '../src/events.js'
import { invalidateSessionProjections } from '../src/session-state.js'
import { bindInLedger, bindingsOf, ledgerFile, releaseInLedger } from '../src/ledger.js'
import { setIntegrationBranchAll } from '../src/workspace-manifest.js'
import { isRemoteSource, nameFromRemote } from '../src/workspaces.js'
import { classifyDoc, listLocalRepositories, readPanelDocument } from '../src/panel-data.js'
import { listDocs } from '../src/docs.js'
import { AGENTS_FILE, SLOT_KEYS, agentsTemplate, fillSlots, readSlots } from '../src/agents-md.js'
import { pluginHomeDir } from '../src/plugin-home.js'
import { perfFile } from '../src/perf.js'
import { legacyScanFile } from '../src/legacy-scan.js'
import type { PanelRoute } from '../src/panel-routes.js'
import { handleSettingsRequest } from '../src/settings-routes.js'
import { canonicalPath, configureGitConcurrency, currentBranch, git, gitCallStats, gitConcurrencyLimit, gitConcurrencyState, isDirty, resetGitCallStats, resetGitConcurrencyPeak } from '../src/git.js'
import type { GitCallStats } from '../src/git.js'
import { bindingsFile, forgetWorktree, listRemembered, MAX_REMEMBERED, migrateBindings, rememberWorktree } from '../src/bindings.js'
import { branchForFeature, docRelativePath, requireWorkspaceName, slugify } from '../src/layout.js'
import { createPerfTimer } from '../src/perf.js'

const run = promisify(execFile)

/** Cache directory used by every test unless a test overrides it. */
const SUITE_CACHE = join(tmpdir(), `feature-workbench-suite-${process.pid}`)
process.env.DSH_WORKBENCH_HOME = SUITE_CACHE
// Session projections are read from DSH_HOME; keep the suite off the real home.
const SUITE_DSH_HOME = join(tmpdir(), `feature-workbench-dshhome-suite-${process.pid}`)
process.env.DSH_HOME = SUITE_DSH_HOME

/** Temporary project directories to delete after the run. */
const temporary: string[] = []

/**
 * Remove a disposable cache directory, retrying a non-empty tree.
 *
 * The root cause of the old flake is gone: the plugin's startup reconciliation
 * used to run detached from `apply()`, so its last atomic write (a staging file
 * plus a rename) could land between the recursive walk and the final `rmdir`.
 * Every write that path makes is now awaited before `apply` resolves.
 *
 * The retry stays as a backstop for a genuine IO race — a temporary project
 * directory can still be written by a tool that the test did not await — and it
 * says so out loud when it fires, so the next occurrence is not an archaeology
 * exercise.
 * @param directory - directory to delete.
 */
async function removeTree(directory: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rm(directory, { recursive: true, force: true })
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOTEMPTY' || attempt >= 4) throw error
      console.warn(`[workbench] rm ${directory} raced a write (ENOTEMPTY), retry ${attempt + 1}`)
      await new Promise(resolveNext => setTimeout(resolveNext, 50))
    }
  }
}

after(async () => {
  await Promise.all(temporary.map(directory => removeTree(directory)))
  await removeTree(SUITE_CACHE)
  await removeTree(SUITE_DSH_HOME)
})

/**
 * Create one temporary project root.
 * @returns the absolute directory.
 */
async function tempProject(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'feature-workbench-'))
  temporary.push(directory)
  return directory
}

/**
 * Initialize a Git repository with one commit.
 * @param path - repository directory.
 * @returns the repository path.
 */
async function initRepo(path: string): Promise<string> {
  await mkdir(path, { recursive: true })
  await run('git', ['init', '-q'], { cwd: path })
  await run('git', ['config', 'user.email', 'test@example.com'], { cwd: path })
  await run('git', ['config', 'user.name', 'test'], { cwd: path })
  await writeFile(join(path, 'README.md'), '# repo\n', 'utf8')
  await run('git', ['add', '.'], { cwd: path })
  await run('git', ['commit', '-qm', 'init'], { cwd: path })
  return path
}

/** Test double of the Host services the bundle injects. */
interface Harness {
  ctx: WorkbenchContext
  tools: Map<string, ToolDefinitionLike>
  sections: string[]
  routes: PanelRoute[]
  storedConfig: () => Record<string, unknown>
  token: (ref: string) => string | undefined
  cwd: () => string
  setCwd: (path: string) => void
  sessionCwd: (id: string) => string | undefined
  addSession: (id: string, cwd: string, parentSession?: string) => void
  addClosedSession: (id: string) => void
  /** Projects the Host registry was asked for, in creation order. */
  projects: () => Array<{ id: string, path: string, title: string, sessionIds: string[] }>
  /** Events a Session appended through `session.append`. */
  appended: (id: string) => Array<{ type: string, data: unknown }>
  /** Store-only Session: listed by the query service, never live. */
  addPersistedSession: (id: string, cwd: string, parentSession?: string) => void
  /** Session whose model-selection projection is empty. */
  addUnselectedSession: (id: string) => void
  /** Mount the Host session controller, the platform's own creation path. */
  enableSessionController: () => void
  /** Mount the Host title service, which owns the `session/title` event shape. */
  enableSessionTitle: () => void
  /** Titles accepted through the title service. */
  renamedTitles: () => Array<{ sessionId: string, title: string }>
  /** Move a Session's working directory without touching its creation header. */
  setLiveCwd: (id: string, path: string) => void
  /** Requests the session controller received. */
  controllerCalls: () => Array<{ workspaceId?: string, cwd?: string, sessionId?: string }>
}

/**
 * In-memory configuration editor double that records the written config.
 * @returns the service plus a reader for the stored values.
 */
function fakeEditor(): { service: ConfigEditorServiceLike; read: () => Record<string, unknown> } {
  let stored: Record<string, unknown> = {}
  const entry = { options: { id: 'feature-workbench' } }
  const service: ConfigEditorServiceLike = {
    entries: () => [entry],
    configuration: () => [{ entry, inherited: {}, override: { ...stored } }],
    async edit(_entry, change) {
      stored = change({ ...stored }, {})
    },
  }
  return { service, read: () => ({ ...stored }) }
}

/**
 * In-memory credential double.
 * @returns the service plus a reader for the stored token.
 */
function fakeCredentials(): { service: CredentialsServiceLike; read: (ref: string) => string | undefined } {
  const values = new Map<string, string>()
  const service: CredentialsServiceLike = {
    async resolve(ref) {
      const value = values.get(ref)
      return value === undefined ? undefined : { value, source: 'memory' }
    },
    async describe(ref) {
      const status: { configured: boolean; writable: boolean; source?: string } = {
        configured: values.has(ref),
        writable: true,
      }
      if (values.has(ref)) status.source = 'memory'
      return status
    },
    async set(ref, next) {
      values.set(ref, next)
    },
    async unset(ref) {
      values.delete(ref)
    },
  }
  return { service, read: (ref: string) => values.get(ref) }
}

/**
 * Build a context double backed by one project directory.
 * @param root - project directory reported as the Session's original cwd.
 * @param extraSessions - Sessions already known to the fake Host.
 * @param userQuestions - optional structured-question service the plugin may use.
 * @returns the harness with captured tools and prompt sections.
 */
function harness(
  root: string,
  extraSessions: Array<{ id: string, cwd: string }> = [],
  userQuestions?: UserQuestionsServiceLike,
): Harness {
  const tools = new Map<string, ToolDefinitionLike>()
  const sections: string[] = []
  const routes: PanelRoute[] = []
  const agent: AgentLike = { session: { header: { cwd: root } } }
  const editor = fakeEditor()
  const credentials = fakeCredentials()
  const sessions = new Map<string, string>([['session-under-test', root]])
  for (const extra of extraSessions) sessions.set(extra.id, extra.cwd)
  const parents = new Map<string, string>()
  const persisted = new Map<string, { cwd: string, parentSession: string }>()
  /** Working directory per Session, which a bind moves without a new header. */
  const liveCwd = new Map<string, string>()
  /** Sessions created without a model selection, like an older migration left them. */
  const noModelSelection = new Set<string>()
  /** Selections recorded through `session.append('model/selection')`. */
  const selected = new Map<string, { lastUsed: { provider: string, model: string }, pending: null }>()
  let controllerMounted = false
  let titleServiceMounted = false
  const renamedTitles: Array<{ sessionId: string, title: string }> = []
  const controllerCalls: Array<{ workspaceId?: string, cwd?: string, sessionId?: string }> = []
  let controllerMinted = 0
  /** The Host controller: creates a Session already inside the named project. */
  const sessionController = {
    async create(request: { workspaceId?: string, cwd?: string, sessionId?: string }) {
      controllerCalls.push({ workspaceId: request.workspaceId, cwd: request.cwd, sessionId: request.sessionId })
      const project = [...projects.values()].find(row => row.id === request.workspaceId)
      if (project === undefined) throw new Error(`workspace ${request.workspaceId ?? ''} not found`)
      const id = request.sessionId ?? `session-controller-${++controllerMinted}`
      sessions.set(id, project.path)
      if (!project.sessionIds.includes(id)) project.sessionIds.push(id)
      return { sessionId: id }
    },
  }
  type FakeProject = {
    id: string
    path: string
    title: string
    sessionIds: string[]
    attachSession: (sessionId: string) => Promise<void>
  }
  const projects = new Map<string, FakeProject>()
  const projectOf = (directory: string, title: string): FakeProject => {
    const existing = [...projects.values()].find(row => row.path === directory)
    if (existing !== undefined) return existing
    const row: FakeProject = {
      id: `project-${projects.size + 1}`,
      path: directory,
      title,
      sessionIds: [],
      async attachSession(sessionId: string) {
        if (!row.sessionIds.includes(sessionId)) row.sessionIds.push(sessionId)
      },
    }
    projects.set(row.id, row)
    return row
  }
  const liveOf = (id: string): AgentLike => ({
    session: {
      id,
      header: {
        cwd: sessions.get(id) ?? root,
        ...(parents.has(id) ? { parentSession: parents.get(id) } : {}),
      },
    },
  })
  const closed = new Set<string>()
  const appended = new Map<string, Array<{ type: string, data: unknown }>>()
  let current = root
  const ctx: WorkbenchContext = {
    get(name: string) {
      if (name === 'userQuestions') return userQuestions
      if (name === 'sessionQuery') {
        return {
          async listSessions() {
            return [
              ...[...sessions.entries()].map(([id, cwd]) => ({
                header: { id, cwd, ...(parents.has(id) ? { parentSession: parents.get(id) } : {}) },
              })),
              ...[...persisted.entries()].map(([id, row]) => ({
                header: { id, cwd: row.cwd, ...(row.parentSession === '' ? {} : { parentSession: row.parentSession }) },
              })),
            ]
          },
          async readTitleSnapshots(ids: readonly string[]) {
            return new Map(ids.map(id => [id, { title: '会话标题：dcu-mlu 监控' }]))
          },
        }
      }
      if (name === 'sessionProjections') {
        return {
          snapshot: (session: unknown) => {
            const id = (session as { id?: string } | undefined)?.id ?? ''
            return {
              values: {
                turnBoundary: { openTurnStartSeq: null },
                sandboxMode: 'danger-full-access',
                approvalState: { policy: 'never' },
                // An appended selection folds into the projection, as the Host does.
                modelSelection: selected.get(id) ?? (noModelSelection.has(id)
                  ? { lastUsed: null, pending: null }
                  : { lastUsed: { provider: 'deepseek', model: 'deepseek-chat' }, pending: null }),
              },
            }
          },
        }
      }
      if (name === 'sessionTitle') {
        return {
          get: () => '备用标题',
          ...(titleServiceMounted
            ? {
                rename: (session: { id?: string }, title: string) => {
                  renamedTitles.push({ sessionId: session.id ?? '', title })
                  return { title }
                },
              }
            : {}),
        }
      }
      if (name === 'sessionController') return controllerMounted ? sessionController : undefined
      if (name === 'workspaceRegistry') {
        return {
          list: () => [...projects.values()],
          create: async (directory: string, title?: string) => projectOf(directory, title ?? directory),
          delete: async (id: string) => projects.delete(id),
        }
      }
      return undefined
    },
    configEditor: editor.service,
    credentials: credentials.service,
    agents: {
      list: () => [...sessions.keys()].map(liveOf),
      get: (id: string) => {
      if (closed.has(id)) return undefined
      return sessions.has(id) ? liveOf(id) : liveOf('session-under-test')
    },
    },
    sessions: {
      // A store-only Session is not loaded in this process: `get` must miss it,
      // exactly like the Host does after a restart.
      get: (id: string) => (persisted.has(id) ? undefined : ({
        id,
        header: {
          cwd: sessions.get(id) ?? root,
          ...(parents.has(id) ? { parentSession: parents.get(id) } : {}),
        },
        append: (type: string, data: unknown) => {
          const rows = appended.get(id) ?? []
          rows.push({ type, data })
          appended.set(id, rows)
          if (type === 'model/selection') {
            const next = data as { provider?: string, model?: string }
            if (typeof next.provider === 'string' && typeof next.model === 'string') {
              selected.set(id, { lastUsed: { provider: next.provider, model: next.model }, pending: null })
            }
          }
        },
      })),
    },
    webServer: {
      register(route) {
        routes.push(route as PanelRoute)
        return () => {}
      },
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    workingDirectory: {
      get(session: { id?: string, header?: { cwd?: string } }) {
        const id = session?.id
        if (id !== undefined) {
          if (liveCwd.has(id)) return liveCwd.get(id) ?? current
          if (sessions.has(id)) return sessions.get(id) ?? current
          // Tests address the primary Session by an arbitrary id.
          return sessions.get('session-under-test') ?? current
        }
        return session?.header?.cwd ?? current
      },
      async ensure() {
        return current
      },
      async set(target: { session: { id?: string } }, path: string) {
        const id = target.session.id
        if (id !== undefined) liveCwd.set(id, path)
        if (id !== undefined) sessions.set(id, path)
        else current = path
        if (id === 'session-under-test') current = path
        return path
      },
    },
    systemPrompt: {
      section(section) {
        sections.push(section.name)
        return undefined
      },
    },
  }
  return {
    ctx,
    tools,
    sections,
    routes,
    storedConfig: editor.read,
    token: credentials.read,
    cwd: () => sessions.get('session-under-test') ?? current,
    setCwd: path => { sessions.set('session-under-test', path); current = path },
    sessionCwd: (id: string) => sessions.get(id),
    addSession: (id: string, cwd: string, parentSession?: string) => {
      sessions.set(id, cwd)
      if (parentSession !== undefined) parents.set(id, parentSession)
    },
    addClosedSession: (id: string) => { closed.add(id) },
    projects: () => [...projects.values()].map(row => ({ ...row, sessionIds: [...row.sessionIds] })),
    appended: (id: string) => [...(appended.get(id) ?? [])],
    addPersistedSession: (id: string, cwd: string, parentSession = '') => { persisted.set(id, { cwd, parentSession }) },
    addUnselectedSession: (id: string) => { noModelSelection.add(id) },
    enableSessionController: () => { controllerMounted = true },
    enableSessionTitle: () => { titleServiceMounted = true },
    renamedTitles: () => [...renamedTitles],
    setLiveCwd: (id: string, path: string) => { liveCwd.set(id, path) },
    controllerCalls: () => [...controllerCalls],
  }
}

/**
 * Execution identity for one tool call.
 * @param root - project directory.
 * @param callId - tool call identity, required by the timed question service.
 * @returns the tool run context.
 */
function execution(root: string, callId?: string): ToolRunContext {
  return {
    signal: new AbortController().signal,
    agent: { session: { id: 'session-under-test', header: { cwd: root } } },
    ...(callId === undefined ? {} : { callId }),
  }
}

/**
 * Install the plugin into the harness and return its tools.
 *
 * The install is awaited: `apply` finishes the startup reconciliation (and its
 * writes to the plugin home) before it resolves, so a test that installs the
 * plugin last cannot leave a write behind for the teardown to trip over.
 * @param root - project directory.
 * @param config - loader row configuration.
 * @param extraSessions - Sessions already known to the fake Host.
 * @param options - Host services the profile may or may not provide.
 * @returns captured tools and sections.
 */
async function install(
  root: string,
  config: Record<string, unknown> = {},
  extraSessions: Array<{ id: string, cwd: string }> = [],
  options: { userQuestions?: UserQuestionsServiceLike } = {},
): Promise<Harness> {
  const built = harness(root, extraSessions, options.userQuestions)
  await apply(built.ctx, config)
  return built
}

/** One timed request a fake question service observed. */
interface RecordedQuestionCall {
  /** Question ids, in asked order. */
  ids: string[]
  /** The questions themselves, for option assertions. */
  questions: AskUserQuestionItem[]
  /** Tool call the wait was keyed by. */
  callId: string
  /** Foreground wait the caller requested. */
  timeoutMs: number
}

/**
 * Question service double that records each timed request.
 * @param answer - the batch the human would submit for the asked questions.
 * @returns the fake service and the calls it recorded.
 */
function fakeUserQuestions(
  answer: (questions: readonly AskUserQuestionItem[]) => TimedUserQuestionResult | Promise<TimedUserQuestionResult>,
): { service: UserQuestionsServiceLike, calls: RecordedQuestionCall[] } {
  const calls: RecordedQuestionCall[] = []
  const service: UserQuestionsServiceLike = {
    async askTimed(request, callId, timeoutMs) {
      calls.push({ ids: request.questions.map(item => item.id), questions: [...request.questions], callId, timeoutMs })
      return await answer(request.questions)
    },
  }
  return { service, calls }
}

/** Answer batch in which the human skipped every question. */
function skippedAll(questions: readonly AskUserQuestionItem[]): TimedUserQuestionResult {
  return { answers: questions.map(item => ({ id: item.id, selected: [] })) }
}

/** Answer batch that fills every question with distinct free text. */
function answerEverything(prefix = '答案'): (questions: readonly AskUserQuestionItem[]) => TimedUserQuestionResult {
  return questions => ({ answers: questions.map(item => ({ id: item.id, selected: [], custom: `${prefix}-${item.id}` })) })
}

/**
 * Call one tool through its definition.
 * @param built - harness holding the tools.
 * @param name - tool name.
 * @param args - tool arguments.
 * @param root - project directory.
 * @param callId - tool call identity, required by timed tools.
 * @returns the canonical tool value.
 */
async function call(built: Harness, name: string, args: unknown, root: string, callId?: string): Promise<any> {
  const definition = built.tools.get(name)
  assert.ok(definition !== undefined, `tool ${name} should be registered`)
  return definition.execute(args, execution(root, callId))
}

describe('startup reconciliation', () => {
  test('apply resolves only after the startup ledger write has landed', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    // A binding whose Workspace no longer exists makes pruneLedger rewrite the
    // ledger during startup, so there is one write apply must wait for.
    await bindInLedger(root, 'vanished', 'session-ghost')
    const target = ledgerFile()
    let release = (): void => {}
    const blocked = new Promise<void>((resolve) => { release = resolve })
    let blockedWrite = false
    const original = fsPromises.writeFile
    fsPromises.writeFile = (async (file, data, options) => {
      if (typeof file === 'string' && file.startsWith(`${target}.`) && file.endsWith('.tmp')) {
        blockedWrite = true
        await blocked
      }
      return await original(file, data, options)
    }) as typeof original
    // The source imports `writeFile` from `node:fs/promises`; updating the
    // builtin exports is what makes that named binding see the barrier.
    syncBuiltinESMExports()
    let finished = false
    let applying: Promise<void> = Promise.resolve()
    try {
      applying = apply(harness(root).ctx, {}).then(() => { finished = true })
      // Let startup reach its ledger write. Poll with a real timer: a busy
      // `setImmediate` loop can finish before the first filesystem read does,
      // which made this test fail on a slower CI runner.
      const deadline = Date.now() + 10_000
      while (!blockedWrite && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      assert.equal(blockedWrite, true, 'startup reconciliation should rewrite the pruned ledger')
      // While that write is held open, an awaited startup cannot let apply finish.
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(finished, false, 'apply resolved while its startup ledger write was still in flight')
      release()
      await applying
      assert.equal(finished, true)
      assert.equal((await bindingsOf(root)).vanished, undefined, 'the pruned binding is gone once apply resolves')
    } finally {
      release()
      await applying.catch(() => undefined)
      fsPromises.writeFile = original
      syncBuiltinESMExports()
    }
  })
})

describe('conventions', () => {
  test('derives the development branch from the workspace name', () => {
    assert.equal(branchForFeature('feat-dcu-mlu', 'feat'), 'feat/dcu-mlu')
    assert.equal(branchForFeature('fix-login', 'feat'), 'fix/login')
    assert.equal(branchForFeature('dcu-mlu', 'feat'), 'feat/dcu-mlu')
  })

  test('maps document kinds to fixed destinations', () => {
    const settings = normalizeConfig({})
    assert.equal(docRelativePath(settings, 'prd', { title: 'x' }), 'docs/prd.md')
    assert.equal(
      docRelativePath(settings, 'pr-review', { title: 'x', pr: '128', author: 'code review' }),
      'docs/pr/128/review-code-review.md',
    )
    assert.equal(
      docRelativePath(settings, 'qa', { title: 'x', pr: 12, author: 'qa' }),
      'docs/pr/12/qa-qa.md',
    )
    assert.match(docRelativePath(settings, 'bug', { title: 'Pool leak', now: new Date(2026, 0, 2) }), /docs\/bugs\/20260102-pool-leak\.md$/u)
  })

  test('rejects a workspace name that escapes the project', () => {
    assert.throws(() => requireWorkspaceName('../escape'), /without separators|one directory name/u)
    assert.equal(slugify('Review Finding #3'), 'review-finding-3')
  })
})

describe('repository picker and trunk base', () => {
  test('lists trunk, current branch, and dirty state for each checkout', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const repo = await initRepo(join(root, 'taichu-info'))
    await run('git', ['branch', '-M', 'main'], { cwd: repo })
    await run('git', ['checkout', '-qb', 'feat/wip'], { cwd: repo })
    const clean = await listLocalRepositories(root, normalizeConfig({}))
    const row = clean.find(item => item.name === 'taichu-info')
    assert.ok(row)
    assert.equal(row.defaultBranch, 'main')
    assert.equal(row.currentBranch, 'feat/wip')
    assert.equal(row.dirty, false)
    assert.equal(row.behind, undefined)
    assert.ok(row.branches.includes('main'))
    assert.ok(row.branches.includes('feat/wip'))

    await writeFile(join(repo, 'dirty.txt'), 'x', 'utf8')
    const dirty = await listLocalRepositories(root, normalizeConfig({}))
    assert.equal(dirty.find(item => item.name === 'taichu-info')?.dirty, true)
  })

  test('new worktrees start from the trunk, not from the checked-out branch', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const repo = await initRepo(join(root, 'taichu-info'))
    await run('git', ['branch', '-M', 'main'], { cwd: repo })
    await run('git', ['checkout', '-qb', 'feat/wip'], { cwd: repo })
    await writeFile(join(repo, 'wip.txt'), 'wip', 'utf8')
    await run('git', ['add', '.'], { cwd: repo })
    await run('git', ['commit', '-qm', 'wip'], { cwd: repo })
    const built = await install(root, {})

    const created = await call(built, 'workspace_create', {
      workspace: 'feat-trunk',
      repos: [{ name: 'taichu-info' }],
    }, root)
    assert.equal(created.ok, true)
    const worktree = join(root, 'feat-trunk', 'taichu-info')
    const log = await run('git', ['-C', worktree, 'log', '--oneline'], {})
    assert.equal(log.stdout.trim().split('\n').length, 1, 'only the trunk commit is present')

    const explicit = await call(built, 'workspace_create', {
      workspace: 'feat-explicit',
      repos: [{ name: 'taichu-info', base: 'feat/wip' }],
    }, root)
    assert.equal(explicit.ok, true)
    const explicitLog = await run('git', ['-C', join(root, 'feat-explicit', 'taichu-info'), 'log', '--oneline'], {})
    assert.equal(explicitLog.stdout.trim().split('\n').length, 2, 'explicit base still wins')

    // The picker defaults to the checkout's current branch, so its commits travel along.
    const fromCurrent = await call(built, 'workspace_create', {
      workspace: 'feat-current',
      repos: [{ name: 'taichu-info', base: 'feat/wip' }],
    }, root)
    assert.equal(fromCurrent.ok, true)
    const currentLog = await run('git', ['-C', join(root, 'feat-current', 'taichu-info'), 'log', '--oneline'], {})
    assert.equal(currentLog.stdout.trim().split('\n').length, 2)
  })
})

describe('workspace workspace', () => {
  test('creates one directory per workspace with a worktree per repository', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    await initRepo(join(root, 'taichu-info-api'))
    const built = await install(root, {})
    assert.deepEqual([...built.tools.keys()].sort(), [
      'workspace_adopt',
      'workspace_configure',
      'workspace_create',
      'workspace_docs_write',
      'workspace_list',
      'workspace_migrate',
      'workspace_remove',
      'workspace_worktree_remove',
    ])
    assert.deepEqual(built.sections, ['workspace:conventions'])
    assert.deepEqual(built.routes.map(route => route.path), [
      '/workspace/api',
      '/workspace/settings-api',
    ])

    const created = await call(built, 'workspace_create', {
      workspace: 'feat-dcu-mlu',
      repos: [{ name: 'taichu-info' }, { name: 'taichu-info-api' }],
    }, root)

    assert.equal(created.ok, true)
    assert.equal(created.workspaceDir, await canonicalPath(join(root, 'feat-dcu-mlu')))
    assert.deepEqual(created.repos.map((repo: any) => repo.status), ['created', 'created'])
    assert.deepEqual(created.repos.map((repo: any) => repo.branch), ['feat/dcu-mlu', 'feat/dcu-mlu'])
    assert.equal((await stat(join(root, 'feat-dcu-mlu', 'taichu-info'))).isDirectory(), true)
    assert.equal((await stat(join(root, 'feat-dcu-mlu', 'docs', 'prd.md'))).isFile(), true)
    const index = await readFile(join(root, 'feat-dcu-mlu', 'WORKSPACE.md'), 'utf8')
    assert.match(index, /feat\/dcu-mlu/u)
    assert.match(index, /docs\/prd\.md/u)

    const again = await call(built, 'workspace_create', {
      workspace: 'feat-dcu-mlu',
      repos: [{ name: 'taichu-info' }],
    }, root)
    assert.equal(again.repos[0].status, 'exists')
    assert.equal(again.repos[0].branch, 'feat/dcu-mlu')
  })

  test('never writes into an existing unmanaged directory', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    await mkdir(join(root, 'feat-taken'), { recursive: true })
    await writeFile(join(root, 'feat-taken', 'keep.txt'), 'do not touch', 'utf8')
    const built = await install(root, {})

    await assert.rejects(
      call(built, 'workspace_create', { workspace: 'feat-taken', repos: [{ name: 'taichu-info' }] }, root),
      /已存在且不是本插件管理/u,
    )
    assert.equal(await readFile(join(root, 'feat-taken', 'keep.txt'), 'utf8'), 'do not touch')
    await assert.rejects(stat(join(root, 'feat-taken', 'WORKSPACE.md')))
  })

  test('adds a repository to a managed worktrees directory without rewriting docs', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    await initRepo(join(root, 'taichu-info-api'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-x', repos: [{ name: 'taichu-info' }] }, root)

    const prd = join(root, 'feat-x', 'docs', 'prd.md')
    await writeFile(prd, '# 手写 PRD\n', 'utf8')
    const again = await call(built, 'workspace_create', {
      workspace: 'feat-x',
      repos: [{ name: 'taichu-info-api' }],
    }, root)
    assert.equal(again.ok, true)
    assert.equal(again.repos[0].status, 'created')
    assert.equal(await readFile(prd, 'utf8'), '# 手写 PRD\n')
    assert.equal((await stat(join(root, 'feat-x', 'taichu-info-api'))).isDirectory(), true)
  })

  test('explains a branch that another worktree already holds', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const repo = await initRepo(join(root, 'taichu-info'))
    await run('git', ['worktree', 'add', '-b', 'feat/taken', join(root, 'taichu-info-taken'), 'HEAD'], { cwd: repo })
    const built = await install(root, {})

    const created = await call(built, 'workspace_create', {
      workspace: 'feat-other',
      repos: [{ name: 'taichu-info', branch: 'feat/taken' }],
    }, root)
    assert.equal(created.ok, false)
    assert.equal(created.repos[0].status, 'failed')
    assert.match(created.repos[0].error, /占用/u)
    assert.match(created.repos[0].error, /taichu-info-taken/u)
    assert.match(created.repos[0].occupied, /taichu-info-taken$/u)
    assert.equal((await stat(join(root, 'feat-other', 'WORKSPACE.md'))).isFile(), true)
  })

  test('creates multiple slots from the same repository', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-contract'))
    const built = await install(root, {})
    const created = await call(built, 'workspace_create', {
      workspace: 'feat-api',
      repos: [
        { name: 'taichu-contract', slot: 'contract-user', branch: 'feat/contract-user' },
        { name: 'taichu-contract', slot: 'contract-order', branch: 'feat/contract-order' },
      ],
    }, root)
    assert.equal(created.ok, true)
    assert.deepEqual(created.repos.map((repo: { slot: string; name: string }) => [repo.slot, repo.name]), [
      ['contract-user', 'taichu-contract'],
      ['contract-order', 'taichu-contract'],
    ])
    assert.equal((await stat(join(root, 'feat-api', 'contract-user'))).isDirectory(), true)
    assert.equal((await stat(join(root, 'feat-api', 'contract-order'))).isDirectory(), true)
    const listed = await call(built, 'workspace_list', { workspace: 'feat-api' }, root)
    assert.deepEqual(listed.workspaces[0].repos.map((repo: { name: string; repository?: string }) => [repo.name, repo.repository]), [
      ['contract-order', 'taichu-contract'],
      ['contract-user', 'taichu-contract'],
    ])
    const conflict = await call(built, 'workspace_create', {
      workspace: 'feat-api',
      repos: [{ name: 'taichu-contract', slot: 'contract-user', branch: 'feat/another' }],
    }, root)
    assert.equal(conflict.ok, false)
    assert.match(conflict.repos[0].error, /不能当作/u)
    await call(built, 'workspace_worktree_remove', { workspace: 'feat-api', repo: 'contract-user' }, root)
    await assert.rejects(stat(join(root, 'feat-api', 'contract-user')))
    assert.equal((await stat(join(root, 'feat-api', 'contract-order'))).isDirectory(), true)
  })

  test('puts several repositories on different branches into one directory', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    await initRepo(join(root, 'taichu-info-api'))
    await run('git', ['branch', 'feat/monitor-old'], { cwd: join(root, 'taichu-info') })
    const built = await install(root, {})

    const created = await call(built, 'workspace_create', {
      workspace: 'feat-mix',
      repos: [
        { name: 'taichu-info', branch: 'feat/monitor-old' },
        { name: 'taichu-info-api' },
      ],
    }, root)
    assert.equal(created.ok, true)
    assert.deepEqual(created.repos.map((repo: { status: string }) => repo.status), ['attached', 'created'])
    assert.deepEqual(created.repos.map((repo: { branch: string }) => repo.branch), ['feat/monitor-old', 'feat/mix'])
    assert.equal((await stat(join(root, 'feat-mix', 'taichu-info'))).isDirectory(), true)
    assert.equal((await stat(join(root, 'feat-mix', 'taichu-info-api'))).isDirectory(), true)
  })

  test('writes per-PR review documents and appends to them', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-dcu-mlu', repos: [{ name: 'taichu-info' }] }, root)

    const first = await call(built, 'workspace_docs_write', {
      workspace: 'feat-dcu-mlu',
      kind: 'pr-review',
      pr: '128',
      author: 'code-review',
      title: 'Standards',
      content: 'Handler swallows the error returned by `repo.Save`.',
    }, root)
    assert.equal(first.relativePath, 'docs/pr/128/review-code-review.md')
    assert.equal(first.created, true)

    const second = await call(built, 'workspace_docs_write', {
      workspace: 'feat-dcu-mlu',
      kind: 'pr-review',
      pr: '128',
      author: 'code-review',
      title: 'Follow-up',
      content: 'Still missing a test for the conflict path.',
    }, root)
    assert.equal(second.appended, true)
    const body = await readFile(second.path, 'utf8')
    assert.match(body, /## Follow-up/u)
    assert.match(body, /repo\.Save/u)
  })

  test('reports legacy worktrees and adopts them into a workspace', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const repo = await initRepo(join(root, 'taichu-info'))
    const legacy = join(root, 'taichu-info-dcu-mlu')
    await run('git', ['worktree', 'add', '-b', 'feat/dcu-mlu', legacy, 'HEAD'], { cwd: repo })
    const built = await install(root, {})

    const listed = await call(built, 'workspace_list', {}, root)
    assert.deepEqual(listed.legacy.map((item: any) => item.path), [await canonicalPath(legacy)])

    const adopted = await call(built, 'workspace_adopt', {
      workspace: 'feat-dcu-mlu',
      path: legacy,
    }, root)
    assert.equal(adopted.to, await canonicalPath(join(root, 'feat-dcu-mlu', 'taichu-info-dcu-mlu')))
    assert.equal(adopted.branch, 'feat/dcu-mlu')

    const after = await call(built, 'workspace_list', {}, root)
    assert.deepEqual(after.legacy, [])
    assert.equal(after.workspaces.some((workspace: any) => workspace.name === 'feat-dcu-mlu'), true)
  })

  test('removes a worktree but keeps the branch by default', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-dcu-mlu', repos: [{ name: 'taichu-info' }] }, root)

    await writeFile(join(root, 'feat-dcu-mlu', 'taichu-info', 'dirty.txt'), 'x', 'utf8')
    const refused = await call(built, 'workspace_worktree_remove', { workspace: 'feat-dcu-mlu', repo: 'taichu-info' }, root)
    assert.equal(refused.removed, false)

    const removed = await call(built, 'workspace_worktree_remove', {
      workspace: 'feat-dcu-mlu',
      repo: 'taichu-info',
      force: true,
    }, root)
    assert.equal(removed.removed, true)
    assert.equal(removed.branchDeleted, false)
    await assert.rejects(stat(join(root, 'feat-dcu-mlu', 'taichu-info')))
    const branches = await run('git', ['branch', '--list', 'feat/dcu-mlu'], { cwd: join(root, 'taichu-info') })
    assert.match(branches.stdout, /feat\/dcu-mlu/u)
  })
})

describe('panel data', () => {
  test('classifies documents by their path', () => {
    const settings = normalizeConfig({})
    assert.equal(classifyDoc(settings, 'docs/prd.md')?.kind, 'prd')
    assert.equal(classifyDoc(settings, 'docs/design.md')?.kind, 'design')
    assert.equal(classifyDoc(settings, 'docs/pr/128/review-code-review.md')?.kind, 'review')
    assert.equal(classifyDoc(settings, 'docs/pr/128/review-code-review.md')?.pr, '128')
    assert.equal(classifyDoc(settings, 'docs/pr/128/qa-agent.md')?.kind, 'qa')
    assert.equal(classifyDoc(settings, 'docs/bugs/20261124-pool-leak.md')?.kind, 'bug')
    assert.equal(classifyDoc(settings, 'docs/notes/idea.md')?.kind, 'note')
    assert.equal(classifyDoc(settings, 'docs/README.md'), undefined)
    // The generated index sits at the workspace root and is listed as its own kind.
    assert.equal(classifyDoc(settings, 'WORKSPACE.md')?.kind, 'index')
  })

  test('reads only Markdown documents under the workspace docs directory', async () => {
    const root = await tempProject()
    await mkdir(join(root, 'feat-dcu-mlu', 'docs'), { recursive: true })
    await writeFile(join(root, 'feat-dcu-mlu', 'docs', 'prd.md'), '# 需求\n正文\n', 'utf8')
    await writeFile(join(root, 'feat-dcu-mlu', 'secret.md'), 'nope', 'utf8')
    await writeFile(join(root, 'feat-dcu-mlu', 'WORKSPACE.md'), '# 索引\n工作树列表\n', 'utf8')
    const settings = normalizeConfig({})

    // The generated index is the one document outside docs/, and the listing
    // puts it first so the card can pin it.
    assert.deepEqual(
      (await listDocs(join(root, 'feat-dcu-mlu'), settings)).slice(0, 2),
      ['WORKSPACE.md', 'docs/prd.md'],
    )
    const index = await readPanelDocument(root, settings, 'feat-dcu-mlu', 'WORKSPACE.md')
    assert.match(index.text, /工作树列表/u)

    const doc = await readPanelDocument(root, settings, 'feat-dcu-mlu', 'docs/prd.md')
    assert.match(doc.text, /正文/u)
    assert.equal(doc.truncated, false)

    await assert.rejects(readPanelDocument(root, settings, 'feat-dcu-mlu', 'secret.md'), /docs/u)
    await assert.rejects(readPanelDocument(root, settings, 'feat-dcu-mlu', 'docs/../secret.md'), /文档路径/u)
    await assert.rejects(readPanelDocument(root, settings, 'feat-dcu-mlu', 'docs/prd.txt'), /md/u)
  })

  test('serves the panel routes for a Session project', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', {
      workspace: 'feat-dcu-mlu',
      repos: [{ name: 'taichu-info' }],
    }, root)
    await call(built, 'workspace_docs_write', {
      workspace: 'feat-dcu-mlu',
      kind: 'prd',
      title: 'PRD',
      content: '## 背景\n内容',
      mode: 'overwrite',
    }, root)

    const route = built.routes.find(candidate => candidate.path === '/workspace/api')
    assert.ok(route !== undefined)
    let body = ''
    const res = {
      setHeader() {},
      end(chunk?: string | Buffer) {
        body = String(chunk ?? '')
      },
    } as unknown as ServerResponse
    await route.handler(
      { method: 'GET', url: '/workspace/api/workspaces?sessionId=s1' } as IncomingMessage,
      res,
    )
    const snapshot = JSON.parse(body) as {
      ok: boolean
      value: { workspaces: Array<{ name: string; repoCount: number; branches: string[] }> }
    }
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.value.workspaces.length, 1)
    assert.equal(snapshot.value.workspaces[0].name, 'feat-dcu-mlu')
    // The list carries a card header only; the repository table is a detail read.
    assert.equal(snapshot.value.workspaces[0].repoCount, 1)
    assert.deepEqual(snapshot.value.workspaces[0].branches, ['feat/dcu-mlu'])

    body = ''
    await route.handler(
      { method: 'GET', url: '/workspace/api/workspaces/feat-dcu-mlu?sessionId=s1' } as IncomingMessage,
      res,
    )
    const detail = JSON.parse(body) as {
      ok: boolean
      value: { workspace: { repos: unknown[]; docs: Array<{ path: string }> } }
    }
    assert.equal(detail.ok, true)
    assert.equal(detail.value.workspace.repos.length, 1)
    assert.equal(detail.value.workspace.docs.some(doc => doc.path === 'docs/prd.md'), true)

    body = ''
    await route.handler(
      { method: 'GET', url: '/workspace/api/doc?sessionId=s1&workspace=feat-dcu-mlu&path=docs%2Fprd.md' } as IncomingMessage,
      res,
    )
    const document = JSON.parse(body) as { ok: boolean; value: { text: string } }
    assert.equal(document.ok, true)
    assert.match(document.value.text, /PRD/u)
  })
})

/** Build a minimal HTTP request double for route handlers. */
function fakeRequest(method: string, url: string, body?: unknown): IncomingMessage {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
  return {
    method,
    url,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  } as unknown as IncomingMessage
}

/** Build a response double that records the JSON body. */
function fakeResponse(): { res: ServerResponse; read: () => string } {
  let body = ''
  return {
    res: {
      setHeader() {},
      end(chunk?: string | Buffer) {
        body = String(chunk ?? '')
      },
    } as unknown as ServerResponse,
    read: () => body,
  }
}

describe('git call counter', () => {
  test('counts calls by command and can be reset', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const repo = await initRepo(join(root, 'taichu-info'))

    resetGitCallStats()
    assert.deepEqual(gitCallStats(), { total: 0, byCommand: {} })
    await currentBranch(repo)
    await isDirty(repo)

    const stats = gitCallStats()
    assert.equal(stats.total, 2)
    assert.equal(stats.byCommand['rev-parse'], 1)
    assert.equal(stats.byCommand['status'], 1)
    // The reader hands out a copy: a later call must not mutate a snapshot.
    await currentBranch(repo)
    assert.equal(stats.total, 2)
    resetGitCallStats()
    assert.deepEqual(gitCallStats(), { total: 0, byCommand: {} })
  })

  test('git calls never exceed the configured concurrency limit', { timeout: 60_000 }, async () => {
    const previous = gitConcurrencyLimit()
    try {
      configureGitConcurrency(2)
      resetGitConcurrencyPeak()
      resetGitCallStats()
      // Every Git process starts through `git()`, so eight concurrent readers
      // are eight candidates for the limiter's two slots.
      const results = await Promise.all(Array.from({ length: 8 }, () => git(['--version'])))
      assert.equal(results.every(result => result.ok), true, 'every limiter slot drains')
      const stats = gitCallStats()
      assert.ok(stats.total > 0, 'the limiter still runs the calls it bounds')
      assert.equal(stats.total, 8)
      const state = gitConcurrencyState()
      assert.ok(state.peak >= 1, `a call actually ran: ${JSON.stringify(state)}`)
      assert.ok(state.peak <= 2, `peak ${state.peak} must stay inside the configured limit: ${JSON.stringify(state)}`)
    } finally {
      configureGitConcurrency(previous)
    }
  })

  test('the concurrency limit is a setting, bounded when it is unusable', async () => {
    assert.equal(normalizeConfig({}).gitConcurrency, 4, 'four Git processes by default')
    assert.equal(normalizeConfig({ gitConcurrency: 2 }).gitConcurrency, 2)
    assert.equal(normalizeConfig({ gitConcurrency: 0 }).gitConcurrency, 4, 'zero is not a usable cap')
    assert.equal(normalizeConfig({ gitConcurrency: 'many' }).gitConcurrency, 4)
    assert.equal(normalizeConfig({ gitConcurrency: 64 }).gitConcurrency, 4, 'an absurd cap falls back to the default')

    const root = await tempProject()
    const previous = gitConcurrencyLimit()
    try {
      await install(root, { gitConcurrency: 3 })
      assert.equal(gitConcurrencyLimit(), 3, 'installing the plugin applies its configured cap')
    } finally {
      configureGitConcurrency(previous)
    }
  })
})

/** The panel route a harness registered, asserted to exist. */
function panelRouteOf(built: Harness): PanelRoute {
  const route = built.routes.find(candidate => candidate.path === '/workspace/api')
  assert.ok(route !== undefined, 'panel route registered')
  return route
}

/**
 * Serve one panel GET through the exported handler and parse the envelope.
 * @param route - registered panel route.
 * @param url - request URL below `/workspace/api`.
 * @returns the parsed JSON envelope.
 */
async function panelEnvelope(route: PanelRoute, url: string): Promise<{ ok: boolean, value: any, error?: string }> {
  const response = fakeResponse()
  await route.handler(fakeRequest('GET', url), response.res)
  return JSON.parse(response.read()) as { ok: boolean, value: any, error?: string }
}

/** A Git budget: a fixed part plus a part that grows with the project. */
interface GitBudget {
  /** Git calls allowed per worktree the request describes. */
  perWorktree: number
  /** Git calls allowed no matter how many worktrees there are. */
  constant: number
}

/**
 * What one panel request may spend in Git processes.
 *
 * The cost of a request is "a fixed part plus a part per worktree", never an
 * absolute number: opening a project with one more repository must cost one more
 * repository's worth of Git, not trip a magic constant. Each subcommand carries
 * its own budget, so a regression is reported by the command that caused it
 * instead of as a bare total.
 */
interface GitBudgetPlan {
  total: GitBudget
  byCommand: Record<string, GitBudget>
}

/**
 * Allowed Git calls for one budget at a given project size.
 * @param budget - the budget.
 * @param worktrees - worktrees the request describes.
 * @returns the allowed call count.
 */
function allowance(budget: GitBudget, worktrees: number): number {
  return budget.perWorktree * worktrees + budget.constant
}

/**
 * Assert one panel request's Git cost against its budget.
 *
 * A failure names every subcommand that overran, so the report says
 * `worktree list: 6 > 4` instead of "20 is too many".
 * @param label - the request being measured.
 * @param stats - counters taken around the request.
 * @param worktrees - worktrees the request describes.
 * @param plan - the total budget and every allowed subcommand's budget.
 */
function assertGitBudget(label: string, stats: GitCallStats, worktrees: number, plan: GitBudgetPlan): void {
  const calls = Object.entries(stats.byCommand)
    .sort((left, right) => right[1] - left[1])
    .map(([command, count]) => `${command}×${count}`)
    .join(', ')
  const totalLimit = allowance(plan.total, worktrees)
  const problems: string[] = []
  if (stats.total > totalLimit) {
    problems.push(`total ${stats.total} > ${totalLimit} = ${plan.total.perWorktree}/worktree × ${worktrees} + ${plan.total.constant}`)
  }
  for (const [command, count] of Object.entries(stats.byCommand)) {
    const budget = plan.byCommand[command]
    const limit = budget === undefined ? 0 : allowance(budget, worktrees)
    if (count <= limit) continue
    problems.push(budget === undefined
      ? `${command}: ${count} calls, a command this request never runs`
      : `${command}: ${count} > ${limit} = ${budget.perWorktree}/worktree × ${worktrees} + ${budget.constant}`)
  }
  if (problems.length === 0) return
  assert.fail(`${label} over its Git budget — ${problems.join('; ')} [calls: ${calls}]`)
}

/**
 * A list read describes its worktrees and nothing else: no status, no documents,
 * no legacy walk. One `git worktree list` answers all three questions a card
 * header asks (is this directory a worktree, which checkout owns it, which
 * branch is out), so that is the whole per-worktree cost.
 */
const LIST_BUDGET: GitBudgetPlan = {
  total: { perWorktree: 1, constant: 1 },
  byCommand: {
    'worktree list': { perWorktree: 1, constant: 0 },
  },
}

/** A detail read is a list read that also asks the open card's worktrees for status. */
const DETAIL_BUDGET: GitBudgetPlan = {
  total: { perWorktree: 2, constant: 1 },
  byCommand: {
    'worktree list': { perWorktree: 1, constant: 0 },
    status: { perWorktree: 1, constant: 0 },
  },
}

describe('panel read path', () => {
  test('reopening the panel shows a Workspace created after the first render', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-one', repos: [{ name: 'taichu-info' }] }, root)
    const route = panelRouteOf(built)

    const first = await panelEnvelope(route, '/workspace/api/workspaces?sessionId=s1')
    assert.equal(first.ok, true)
    assert.deepEqual(first.value.workspaces.map((workspace: { name: string }) => workspace.name), ['feat-one'])

    await call(built, 'workspace_create', { workspace: 'feat-two', repos: [] }, root)
    const second = await panelEnvelope(route, '/workspace/api/workspaces?sessionId=s1')
    assert.deepEqual(
      second.value.workspaces.map((workspace: { name: string }) => workspace.name).sort(),
      ['feat-one', 'feat-two'],
    )
  })

  test('reconciles once, then reads leave the ledger untouched and silent', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-one', repos: [{ name: 'taichu-info' }] }, root)
    built.addSession('session-worker', join(root, 'feat-one'))
    const route = panelRouteOf(built)

    const changes: unknown[] = []
    const unsubscribe = onWorkbenchChange(change => changes.push(change))
    try {
      // The ledger has no owner for the directory yet, so this read heals it.
      const cold = await panelEnvelope(route, '/workspace/api/workspaces?sessionId=s1')
      assert.equal(cold.ok, true)
      assert.equal((await bindingsOf(root))['feat-one']?.owner, 'session-worker')
      assert.deepEqual(changes, [], 'a read-path reconciliation must not broadcast an SSE echo')

      const bytes = await readFile(ledgerFile(), 'utf8')
      const info = await stat(ledgerFile())
      resetGitCallStats()
      const sessionTab = await panelEnvelope(route, '/workspace/api/workspaces?sessionId=s1')
      const adminTab = await panelEnvelope(route, '/workspace/api/workspaces?sessionId=s1')
      assert.equal(sessionTab.ok, true)
      assert.equal(adminTab.ok, true)

      assert.equal(await readFile(ledgerFile(), 'utf8'), bytes, 'switching tabs must not rewrite bindings.json')
      assert.equal((await stat(ledgerFile())).ino, info.ino, 'no atomic rewrite happened')
      assert.deepEqual(changes, [])

      // A repeat open is the cheap case: the two tabs share one lightweight scan,
      // so switching between them costs no Git calls and neither ever runs
      // `git status` — that belongs to the detail query.
      const stats = gitCallStats()
      assert.equal(stats.byCommand['status'] ?? 0, 0, 'the list path never runs git status')
      assert.equal(stats.total, 0, `a warm list open costs no Git calls: ${JSON.stringify(stats.byCommand)}`)
      assert.equal(
        Object.values(stats.byCommand).reduce((sum, count) => sum + count, 0),
        stats.total,
        'every counted call belongs to a command',
      )
    } finally {
      unsubscribe()
    }
  })

  test('releases a binding whose Workspace vanished, without broadcasting', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const built = await install(root, {})
    const route = panelRouteOf(built)
    await bindInLedger(root, 'ghost', 'session-ghost')
    assert.equal((await bindingsOf(root)).ghost?.owner, 'session-ghost')

    const changes: unknown[] = []
    const unsubscribe = onWorkbenchChange(change => changes.push(change))
    try {
      const body = await panelEnvelope(route, '/workspace/api/workspaces?sessionId=s1')
      assert.equal(body.ok, true)
      assert.deepEqual(changes, [], 'self-heal writes must not trigger an SSE refresh')
    } finally {
      unsubscribe()
    }
    const healed = (await bindingsOf(root)).ghost
    assert.equal(healed?.owner, '', 'the vanished Workspace is released')
    assert.equal(healed?.releasedFrom, 'session-ghost')
  })

  test('keeps the title probe off the production request path', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-one', repos: [{ name: 'taichu-info' }] }, root)
    const route = panelRouteOf(built)

    const plain = await panelEnvelope(route, '/workspace/api/workspaces?sessionId=s1')
    assert.equal(plain.ok, true)
    assert.equal('titleDebug' in plain.value, false, 'no diagnostic payload on a normal open')

    const debug = await panelEnvelope(route, '/workspace/api/workspaces?sessionId=s1&debug=1')
    assert.equal(debug.ok, true)
    assert.equal(typeof debug.value.titleDebug, 'object', 'the probe is available when asked for')
  })
})

describe('panel list and detail', () => {
  test('the list is a lightweight summary: no repository table, no documents, no git status', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    await initRepo(join(root, 'taichu-api'))
    const built = await install(root, {})
    await call(built, 'workspace_create', {
      workspace: 'feat-one',
      repos: [{ name: 'taichu-info' }, { name: 'taichu-api' }],
    }, root)
    await call(built, 'workspace_docs_write', {
      workspace: 'feat-one',
      kind: 'prd',
      title: 'PRD',
      content: '## 背景',
      mode: 'overwrite',
    }, root)
    // A dirty worktree must stay invisible to the list: status is a detail concern,
    // and reading it is what made opening the panel wait for every repository.
    await writeFile(join(root, 'feat-one', 'taichu-info', 'wip.txt'), 'wip\n', 'utf8')
    built.addSession('session-worker', join(root, 'feat-one'))
    const route = panelRouteOf(built)

    resetGitCallStats()
    const body = await panelEnvelope(route, '/workspace/api/workspaces?sessionId=s1')
    assert.equal(body.ok, true, body.error ?? '')
    const row = body.value.workspaces.find((workspace: { name: string }) => workspace.name === 'feat-one')
    assert.equal(row.name, 'feat-one')
    assert.equal(row.dir, await canonicalPath(join(root, 'feat-one')))
    // Name, branch, repository count, binding, and Session attribution: the
    // fields a card header can paint without any detail request.
    assert.equal(row.repoCount, 2)
    assert.deepEqual(row.branches, ['feat/one'])
    assert.equal(row.owner, 'session-worker')
    assert.deepEqual(row.sessions, ['session-worker'])
    // Nothing that belongs to a detail response may ride along.
    assert.equal('repos' in row, false, 'no repository table in the list')
    assert.equal('docs' in row, false, 'no document list in the list')
    assert.equal('references' in row, false, 'no reference repositories in the list')
    assert.equal('dirty' in row, false, 'no dirty flag in the list')
    assert.equal('release' in row, false, 'no integration/release state in the list')
    assert.equal('integrationBranch' in row, false, 'no integration branch in the list')
    // A miss really did the work: with a cache hit the budget below would pass
    // by doing nothing, which is the tautology this assertion rules out.
    const stats = gitCallStats()
    assert.ok(stats.total > 0, `a cold list reads Git: ${JSON.stringify(stats.byCommand)}`)
    assert.equal(stats.byCommand['status'] ?? 0, 0, 'the list path must not run git status')
    assertGitBudget('list of one Workspace with two worktrees', stats, 2, LIST_BUDGET)
  })

  test('the detail request describes one workspace, with its repositories, documents and dirty state', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    await initRepo(join(root, 'taichu-api'))
    const built = await install(root, {})
    await call(built, 'workspace_create', {
      workspace: 'feat-one',
      repos: [{ name: 'taichu-info' }, { name: 'taichu-api' }],
    }, root)
    await call(built, 'workspace_create', { workspace: 'feat-two', repos: [] }, root)
    await call(built, 'workspace_docs_write', {
      workspace: 'feat-one',
      kind: 'prd',
      title: 'PRD',
      content: '## 背景',
      mode: 'overwrite',
    }, root)
    await writeFile(join(root, 'feat-one', 'taichu-info', 'wip.txt'), 'wip\n', 'utf8')
    const route = panelRouteOf(built)

    resetGitCallStats()
    const body = await panelEnvelope(route, '/workspace/api/workspaces/feat-one?sessionId=s1')
    assert.equal(body.ok, true, body.error ?? '')
    const workspace = body.value.workspace
    assert.equal(workspace.name, 'feat-one')
    assert.deepEqual(
      workspace.repos.map((repo: { name: string }) => repo.name).sort(),
      ['taichu-api', 'taichu-info'],
    )
    assert.equal(workspace.repos.find((repo: { name: string }) => repo.name === 'taichu-info').dirty, true)
    assert.equal(workspace.repos.find((repo: { name: string }) => repo.name === 'taichu-api').dirty, false)
    assert.equal(workspace.docs.some((doc: { path: string }) => doc.path === 'docs/prd.md'), true)
    // The detail is where Git state belongs, so this is the one path that reads it.
    assert.ok((gitCallStats().byCommand['status'] ?? 0) >= 1, 'the detail request is what runs git status')
    // One workspace per detail request: no other card's data rides along.
    assert.equal('workspaces' in body.value, false)

    const missing = await panelEnvelope(route, '/workspace/api/workspaces/nope?sessionId=s1')
    assert.equal(missing.ok, false)
    assert.match(missing.error ?? '', /nope/u)
  })

  test('a detail request reads only the workspace its card asked about', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    await initRepo(join(root, 'taichu-api'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-one', repos: [{ name: 'taichu-info' }] }, root)
    // A second Workspace with more worktrees: a project-wide scan would read
    // every one of them, so their absence from the counters is the assertion.
    await call(built, 'workspace_create', {
      workspace: 'feat-other',
      repos: [{ name: 'taichu-api' }, { name: 'taichu-info', slot: 'info-two' }],
    }, root)
    const route = panelRouteOf(built)

    resetGitCallStats()
    const body = await panelEnvelope(route, '/workspace/api/workspaces/feat-one?sessionId=s1')
    assert.equal(body.ok, true, body.error ?? '')
    assert.deepEqual(
      body.value.workspace.repos.map((repo: { name: string }) => repo.name),
      ['taichu-info'],
    )
    const stats = gitCallStats()
    // feat-one holds exactly one worktree; feat-other holds two. Reading the
    // detail of feat-one must cost one workspace, not the project.
    assert.equal(stats.byCommand['status'] ?? 0, 1, `only feat-one's repository is asked for status: ${JSON.stringify(stats.byCommand)}`)
    assert.equal(stats.byCommand['worktree list'] ?? 0, 1, `only feat-one's worktree is described: ${JSON.stringify(stats.byCommand)}`)
    assertGitBudget('detail of one Workspace', stats, 1, DETAIL_BUDGET)
  })

  test('a repeated detail read is cached, and a change invalidates it', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-one', repos: [{ name: 'taichu-info' }] }, root)
    await call(built, 'workspace_docs_write', {
      workspace: 'feat-one',
      kind: 'prd',
      title: 'PRD',
      content: '# PRD',
      mode: 'overwrite',
    }, root)
    const route = panelRouteOf(built)

    const first = await panelEnvelope(route, '/workspace/api/workspaces/feat-one?sessionId=s1')
    assert.equal(first.ok, true, first.error ?? '')
    const docCount = first.value.workspace.docs.length

    // Re-expanding a card within the freshness window is the cheap case: the
    // answer is already on hand, so it costs nothing.
    resetGitCallStats()
    const again = await panelEnvelope(route, '/workspace/api/workspaces/feat-one?sessionId=s1')
    assert.equal(again.ok, true, again.error ?? '')
    assert.deepEqual(gitCallStats(), { total: 0, byCommand: {} }, 'a warm detail read costs no Git calls')
    assert.deepEqual(again.value.workspace.docs, first.value.workspace.docs)

    // An explicit refresh always reads Git again.
    resetGitCallStats()
    const refreshed = await panelEnvelope(route, '/workspace/api/workspaces/feat-one?sessionId=s1&refresh=1')
    assert.equal(refreshed.ok, true, refreshed.error ?? '')
    assert.ok(gitCallStats().total > 0, 'refresh bypasses the cache')

    // A write invalidates the entry, so the next read shows the new document
    // instead of the cached list.
    await call(built, 'workspace_docs_write', {
      workspace: 'feat-one',
      kind: 'note',
      title: '笔记',
      content: '排查记录',
    }, root)
    const after = await panelEnvelope(route, '/workspace/api/workspaces/feat-one?sessionId=s1')
    assert.equal(after.ok, true, after.error ?? '')
    assert.equal(after.value.workspace.docs.length, docCount + 1, 'the detail cache is dropped when the workspace changes')
  })

  test('the management list never walks the project root\'s non-workspace directories', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const main = await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-one', repos: [{ name: 'taichu-info' }] }, root)
    // A stray worktree parked directly in the root, plus the main checkout it
    // came from: an unconditional legacy walk would spend two Git calls on each
    // of them before the list could answer.
    await run('git', ['worktree', 'add', '-b', 'feat/parked', join(root, 'taichu-info-parked'), 'HEAD'], { cwd: main })
    const route = panelRouteOf(built)

    resetGitCallStats()
    // Opening the management tab is a plain list read: the legacy walk is its
    // own explicit action, so nothing here scans the root.
    const body = await panelEnvelope(route, '/workspace/api/workspaces?sessionId=s1')
    assert.equal(body.ok, true, body.error ?? '')
    assert.equal('legacy' in body.value, false, 'the list no longer carries a legacy walk')
    assert.deepEqual(body.value.workspaces.map((workspace: { name: string }) => workspace.name), ['feat-one'])
    const stats = gitCallStats()
    assert.ok(stats.total > 0, `a cold list reads Git: ${JSON.stringify(stats.byCommand)}`)
    assert.equal(
      stats.byCommand['worktree list'] ?? 0,
      1,
      `only the Workspace's own worktree is listed: ${JSON.stringify(stats.byCommand)}`,
    )
    assertGitBudget('management list over one Workspace', stats, 1, LIST_BUDGET)
    assert.equal(stats.byCommand['status'] ?? 0, 0, 'the list path never runs git status')
  })

  test('scanning legacy worktrees is an explicit action whose result is cached on disk for 24 hours', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const main = await initRepo(join(root, 'taichu-info'))
    const parked = join(root, 'taichu-info-parked')
    await run('git', ['worktree', 'add', '-b', 'feat/parked', parked, 'HEAD'], { cwd: main })
    const built = await install(root, {})
    const route = panelRouteOf(built)

    // Nothing is parked in the list response any more: the walk is its own call.
    const list = await panelEnvelope(route, '/workspace/api/workspaces?sessionId=s1')
    assert.equal(list.ok, true, list.error ?? '')
    assert.equal('legacy' in list.value, false)

    resetGitCallStats()
    const first = await panelEnvelope(route, '/workspace/api/legacy-worktrees?sessionId=s1')
    assert.equal(first.ok, true, first.error ?? '')
    assert.deepEqual(first.value.legacy.map((item: { path: string }) => item.path), [await canonicalPath(parked)])
    assert.equal(first.value.cached, false, 'the first explicit scan really walks the root')
    assert.ok(gitCallStats().total > 0, 'the first explicit scan reads Git')

    // The answer lives in the plugin's own data directory, not in the project.
    const cachePath = legacyScanFile()
    const stored = JSON.parse(await readFile(cachePath, 'utf8')) as {
      roots: Record<string, { at: string, legacy: Array<{ path: string }> }>
    }
    assert.equal(typeof stored.roots[await canonicalPath(root)]?.at, 'string', 'the result is written to disk')
    await assert.rejects(stat(join(root, 'legacy-scan.json')), 'nothing is written into the project')

    // Within the day the cached result answers the action without touching Git.
    resetGitCallStats()
    const second = await panelEnvelope(route, '/workspace/api/legacy-worktrees?sessionId=s1')
    assert.equal(second.ok, true, second.error ?? '')
    assert.equal(second.value.cached, true)
    assert.deepEqual(second.value.legacy, first.value.legacy)
    assert.deepEqual(gitCallStats(), { total: 0, byCommand: {} }, 'a cached scan runs no Git at all')

    // A day later the answer is stale, so the action scans again.
    stored.roots[await canonicalPath(root)].at = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
    await writeFile(cachePath, `${JSON.stringify(stored)}\n`, 'utf8')
    resetGitCallStats()
    const third = await panelEnvelope(route, '/workspace/api/legacy-worktrees?sessionId=s1')
    assert.equal(third.ok, true, third.error ?? '')
    assert.equal(third.value.cached, false, 'an expired cache is not served')
    assert.ok(gitCallStats().total > 0, 'an expired cache scans the root again')
  })

  test('the Session tab costs a per-worktree part plus a constant, and no list path runs git status', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const main = await initRepo(join(root, 'taichu-info'))
    await initRepo(join(root, 'taichu-api'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-one', repos: [{ name: 'taichu-info' }] }, root)
    await call(built, 'workspace_create', { workspace: 'feat-two', repos: [{ name: 'taichu-api' }] }, root)
    await writeFile(join(root, 'feat-one', 'taichu-info', 'wip.txt'), 'wip\n', 'utf8')
    // The root also holds a plain checkout and a stray worktree. They are what an
    // unconditional walk used to read; opening either tab must now cost nothing
    // for them, which is why the per-worktree budget can be this small.
    await run('git', ['worktree', 'add', '-b', 'feat/parked', join(root, 'taichu-info-parked'), 'HEAD'], { cwd: main })
    const route = panelRouteOf(built)

    // Opening the Session tab: the lightweight list, then the bound card's detail.
    resetGitCallStats()
    const list = await panelEnvelope(route, '/workspace/api/workspaces?sessionId=s1')
    assert.equal(list.ok, true, list.error ?? '')
    const listStats = gitCallStats()
    assert.equal(listStats.byCommand['status'] ?? 0, 0, 'the list path never runs git status')
    // Two Workspaces with one repository each: two worktrees described.
    assertGitBudget('management list', listStats, 2, LIST_BUDGET)

    resetGitCallStats()
    const detail = await panelEnvelope(route, '/workspace/api/workspaces/feat-one?sessionId=s1')
    assert.equal(detail.ok, true, detail.error ?? '')
    const detailStats = gitCallStats()
    assertGitBudget('Session tab detail', detailStats, 1, DETAIL_BUDGET)
    // Status belongs to the open card alone: one repository, one status read.
    assert.equal(
      detailStats.byCommand['status'] ?? 0,
      1,
      `only the bound Workspace is asked for status: ${JSON.stringify(detailStats.byCommand)}`,
    )
    // The tab as a whole is those two reads; the spec's absolute "≤ 15 Git calls"
    // is their sum at fixture scale, which is what the two budgets above encode.
  })

  test('one more worktree costs one more worktree\'s worth of Git', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-one', repos: [{ name: 'taichu-info' }] }, root)
    const route = panelRouteOf(built)

    resetGitCallStats()
    const small = await panelEnvelope(route, '/workspace/api/workspaces?sessionId=s1')
    assert.equal(small.ok, true, small.error ?? '')
    const smallStats = gitCallStats()
    assertGitBudget('list with one worktree', smallStats, 1, LIST_BUDGET)

    // Three more Workspaces. Opening the list afterwards must cost their
    // worktrees' worth of Git and nothing more: a project-wide walk, a legacy
    // scan, or a status read would each show up as a cost that does not scale.
    for (const [workspace, repo] of [['feat-two', 'taichu-api'], ['feat-three', 'taichu-web'], ['feat-four', 'taichu-ml']] as const) {
      await initRepo(join(root, repo))
      await call(built, 'workspace_create', { workspace, repos: [{ name: repo }] }, root)
    }
    resetGitCallStats()
    const large = await panelEnvelope(route, '/workspace/api/workspaces?sessionId=s1&refresh=1')
    assert.equal(large.ok, true, large.error ?? '')
    assert.equal(large.value.workspaces.length, 4)
    const largeStats = gitCallStats()
    assertGitBudget('list with four worktrees', largeStats, 4, LIST_BUDGET)
    assert.equal(largeStats.byCommand['status'] ?? 0, 0, 'the list path never runs git status')

    // The marginal cost of the three added worktrees is the real guard: it is
    // what would grow if a per-project scan came back.
    const marginal = (largeStats.total - smallStats.total) / 3
    assert.ok(
      marginal <= LIST_BUDGET.total.perWorktree,
      `three more worktrees added ${largeStats.total - smallStats.total} Git calls, `
      + `${marginal} per worktree against a budget of ${LIST_BUDGET.total.perWorktree} `
      + `[calls: ${JSON.stringify(largeStats.byCommand)}]`,
    )
  })

  test('the fixed nine-Workspace fixture stays inside the spec\'s absolute Git caps', { timeout: 180_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    // The spec's absolute numbers are defined on 9 Workspaces / 18 worktrees, so
    // build exactly that: two slots of one repository in each Workspace.
    for (let index = 1; index <= 9; index += 1) {
      const name = `feat-${String(index).padStart(2, '0')}`
      const created = await call(built, 'workspace_create', {
        workspace: name,
        repos: [
          { name: 'taichu-info' },
          { name: 'taichu-info', slot: 'info-two', branch: `feat/${name}-two` },
        ],
      }, root)
      assert.equal(created.ok, true, `${name}: ${created.error ?? ''}`)
    }
    const route = panelRouteOf(built)
    // The Session sits in one Workspace, as it would on the Session tab.
    built.setCwd(join(root, 'feat-01'))
    const sessionId = 'session-under-test'

    resetGitCallStats()
    const list = await panelEnvelope(route, `/workspace/api/workspaces?sessionId=${sessionId}`)
    assert.equal(list.ok, true, list.error ?? '')
    assert.equal(list.value.workspaces.length, 9)
    assert.equal(list.value.boundWorkspace, 'feat-01')
    const listStats = gitCallStats()
    assert.equal(listStats.byCommand['status'] ?? 0, 0, 'the list path never runs git status')
    // Both guards are asserted: the formula, and the absolute cap it reduces to
    // on this fixture.
    assertGitBudget('management list on the fixed fixture', listStats, 18, LIST_BUDGET)
    assert.ok(
      listStats.total <= 20,
      `management list spent ${listStats.total} Git calls, cap 20 [calls: ${JSON.stringify(listStats.byCommand)}]`,
    )

    resetGitCallStats()
    const detail = await panelEnvelope(route, `/workspace/api/workspaces/feat-01?sessionId=${sessionId}`)
    assert.equal(detail.ok, true, detail.error ?? '')
    const detailStats = gitCallStats()
    assert.ok(detailStats.total > 0, 'a cold detail reads Git')
    assertGitBudget('detail on the fixed fixture', detailStats, 2, DETAIL_BUDGET)
    // The Session page is the list plus the one open card's detail.
    const page = listStats.total + detailStats.total
    assert.ok(
      page <= 26,
      `Session page spent ${page} Git calls, cap 26 [list ${listStats.total} + detail ${detailStats.total}]`,
    )
  })

  test('?perf=1 adds stage timings, and a normal open carries no timing fields', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-one', repos: [{ name: 'taichu-info' }] }, root)
    const route = panelRouteOf(built)

    // The shape a client paints on every open. Timing fields must not ride along:
    // the diagnostic is opt-in, so the normal response stays exactly what it was.
    const plain = await panelEnvelope(route, '/workspace/api/workspaces?sessionId=s1')
    assert.equal(plain.ok, true, plain.error ?? '')
    assert.equal('perf' in plain.value, false, 'a normal list open carries no timing payload')
    const plainKeys = Object.keys(plain.value).sort()

    const list = await panelEnvelope(route, '/workspace/api/workspaces?sessionId=s1&perf=1')
    assert.equal(list.ok, true, list.error ?? '')
    const listPerf = list.value.perf as { totalMs: number, stagesMs: Record<string, number> }
    assert.equal(typeof listPerf, 'object', 'perf=1 asks for the stage timings')
    assert.deepEqual(Object.keys(listPerf.stagesMs).sort(), ['projection', 'scan', 'serialize', 'titles'])
    for (const [stage, ms] of Object.entries(listPerf.stagesMs)) {
      assert.equal(typeof ms, 'number', `${stage} is a duration`)
      assert.ok(Number.isFinite(ms) && ms >= 0, `${stage}: ${ms}`)
    }
    // The total is wall clock, so it can never be smaller than a stage it covers.
    assert.ok(
      listPerf.totalMs >= Math.max(...Object.values(listPerf.stagesMs)),
      `total ${listPerf.totalMs} covers ${JSON.stringify(listPerf.stagesMs)}`,
    )
    // Asking for timings adds fields and nothing else: it is the same contract.
    assert.deepEqual(Object.keys(list.value).sort(), [...plainKeys, 'perf'].sort())

    const detail = await panelEnvelope(route, '/workspace/api/workspaces/feat-one?sessionId=s1&perf=1')
    assert.equal(detail.ok, true, detail.error ?? '')
    assert.deepEqual(Object.keys(detail.value.perf.stagesMs).sort(), ['projection', 'scan', 'serialize', 'titles'])
    assert.ok(detail.value.perf.totalMs >= 0)

    // Timings observe the request, they do not change it: a warm timed open still
    // reads no Git at all.
    resetGitCallStats()
    const again = await panelEnvelope(route, '/workspace/api/workspaces?sessionId=s1&perf=1')
    assert.equal(again.ok, true, again.error ?? '')
    assert.deepEqual(
      gitCallStats(),
      { total: 0, byCommand: {} },
      'timings must not make a warm open read Git',
    )
  })
})

describe('perf timer', () => {
  test('a disabled timer reads no clock and reports zeros', async () => {
    const realNow = performance.now
    let reads = 0
    performance.now = () => {
      reads += 1
      return realNow.call(performance)
    }
    try {
      const timer = createPerfTimer(false)
      assert.equal(timer.enabled, false)
      assert.equal(await timer.time('scan', async () => 'value'), 'value')
      const report = timer.report({ ok: true, value: { text: 'x'.repeat(1024) } })
      assert.deepEqual(report, {
        totalMs: 0,
        stagesMs: { scan: 0, titles: 0, projection: 0, serialize: 0 },
      })
      // The comment on the module promises this: a request without `?perf=1`
      // pays no clock reads, so the implementation and the contract agree.
      assert.equal(reads, 0, 'a normal open never reads the clock')
    } finally {
      performance.now = realNow
    }
  })

  test('an enabled timer measures the stages it ran and the serialization', async () => {
    const timer = createPerfTimer(true)
    assert.equal(timer.enabled, true)
    assert.equal(await timer.time('scan', async () => 42), 42)
    const report = timer.report({ ok: true, value: { text: 'x'.repeat(1024) } })
    assert.deepEqual(Object.keys(report.stagesMs).sort(), ['projection', 'scan', 'serialize', 'titles'])
    for (const [stage, ms] of Object.entries(report.stagesMs)) {
      assert.ok(Number.isFinite(ms) && ms >= 0, `${stage}: ${ms}`)
    }
    assert.ok(Number.isFinite(report.totalMs) && report.totalMs >= 0, `total: ${report.totalMs}`)
  })
})

describe('gitee and settings', () => {
  test('parses Gitee remotes and matches pulls by branch', () => {
    assert.deepEqual(parseGiteeRemote('https://gitee.com/acme/taichu-info.git'), { host: 'gitee.com', owner: 'acme', repo: 'taichu-info' })
    assert.deepEqual(parseGiteeRemote('git@gitee.com:acme/taichu-info.git'), { host: 'gitee.com', owner: 'acme', repo: 'taichu-info' })
    assert.deepEqual(parseGiteeRemote('https://user@gitee.com/acme/taichu-info'), { host: 'gitee.com', owner: 'acme', repo: 'taichu-info' })
    assert.deepEqual(parseGiteeRemote('https://git.corp.example/team/repo.git'), { host: 'git.corp.example', owner: 'team', repo: 'repo' })
    assert.deepEqual(parseGiteeRemote('ssh://git@git.corp.example:2222/team/repo.git'), { host: 'git.corp.example:2222', owner: 'team', repo: 'repo' })
    assert.equal(giteeApiBase('git.corp.example'), 'https://git.corp.example/api/v5')
    assert.equal(tokenRefForHost('gitee.com'), 'GITEE_TOKEN')
    assert.equal(tokenRefForHost('git.corp.example'), 'GITEE_TOKEN_GIT_CORP_EXAMPLE')
    const pull = summarizePull({ number: 12, title: 'x', state: 'open', head: { ref: 'feat/dcu-mlu' }, html_url: 'u', updated_at: 't' })
    assert.ok(pull !== undefined)
    assert.equal(pullMatchesBranch(pull, 'feat/dcu-mlu'), true)
    assert.equal(pullMatchesBranch(pull, 'dev'), false)
  })

  test('serves the settings page and persists configuration', async () => {
    const root = await tempProject()
    const built = await install(root, {})
    const settings = normalizeConfig({})

    const first = fakeResponse()
    await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('GET', '/workspace/settings-api/settings'), first.res)
    const snapshot = JSON.parse(first.read()) as { ok: boolean; value: { config: { branchPrefix: string; giteeHosts: string[] }, tokens: Array<{ host: string; configured: boolean }> } }
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.value.config.branchPrefix, 'feat')
    assert.deepEqual(snapshot.value.config.giteeHosts, ['gitee.com'])
    assert.deepEqual(snapshot.value.tokens.map(token => [token.host, token.configured]), [['gitee.com', false], ['github.com', false]])

    const second = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      settings,
      {},
      fakeRequest('POST', '/workspace/settings-api/settings', { branchPrefix: 'workspace', autoEnter: true, gitConcurrency: 2 }),
      second.res,
    )
    const saved = JSON.parse(second.read()) as { ok: boolean; value: { config: { branchPrefix: string; autoEnter: boolean; gitConcurrency: number; overridden: boolean }, overridden: boolean } }
    assert.equal(saved.ok, true)
    assert.equal(saved.value.config.branchPrefix, 'workspace')
    assert.equal(saved.value.config.autoEnter, true)
    assert.equal(saved.value.config.gitConcurrency, 2, 'the Git concurrency cap is editable')
    assert.equal(saved.value.overridden, true)
    assert.deepEqual(built.storedConfig().branchPrefix, 'workspace')
    assert.equal(built.storedConfig().gitConcurrency, 2)

    const invalid = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      settings,
      {},
      fakeRequest('POST', '/workspace/settings-api/settings', { gitTimeoutMs: 'soon' }),
      invalid.res,
    )
    const error = JSON.parse(invalid.read()) as { ok: boolean; error: string }
    assert.equal(error.ok, false)
    assert.match(error.error, /gitTimeoutMs/u)

    const invalidConcurrency = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      settings,
      {},
      fakeRequest('POST', '/workspace/settings-api/settings', { gitConcurrency: 2.5 }),
      invalidConcurrency.res,
    )
    const concurrencyError = JSON.parse(invalidConcurrency.read()) as { ok: boolean; error: string }
    assert.equal(concurrencyError.ok, false)
    assert.match(concurrencyError.error, /gitConcurrency/u)
  })

  test('stores and clears the Gitee token through the credential seam', async () => {
    const root = await tempProject()
    const built = await install(root, {})
    const settings = normalizeConfig({})

    const save = fakeResponse()
    await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/token', { host: 'gitee.com', token: '  abc123  ' }), save.res)
    const saved = JSON.parse(save.read()) as { ok: boolean; value: { host: string; configured: boolean } }
    assert.equal(saved.ok, true)
    assert.equal(saved.value.host, 'gitee.com')
    assert.equal(saved.value.configured, true)
    assert.equal(built.token('GITEE_TOKEN'), 'abc123')

    const unknownHost = fakeResponse()
    await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/token', { host: 'git.corp.example', token: 'x' }), unknownHost.res)
    assert.equal((JSON.parse(unknownHost.read()) as { ok: boolean }).ok, false)

    const clear = fakeResponse()
    await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('DELETE', '/workspace/settings-api/token?host=gitee.com'), clear.res)
    const cleared = JSON.parse(clear.read()) as { ok: boolean; value: { configured: boolean } }
    assert.equal(cleared.ok, true)
    assert.equal(cleared.value.configured, false)
    assert.equal(built.token('GITEE_TOKEN'), undefined)
  })

  test('lists pull requests of the workspace branch through Gitee', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    await run('git', ['remote', 'add', 'origin', 'https://gitee.com/acme/taichu-info.git'], { cwd: join(root, 'taichu-info') })
    const built = await install(root, {})
    const settings = normalizeConfig({})
    await call(built, 'workspace_create', { workspace: 'feat-dcu-mlu', repos: [{ name: 'taichu-info' }], fetch: false }, root)

    const token = fakeResponse()
    await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/token', { host: 'gitee.com', token: 'secret' }), token.res)

    const seen: string[] = []
    const fetchImpl = async (url: string) => {
      seen.push(url)
      return {
        ok: true,
        status: 200,
        async json() {
          return [
            { number: 7, title: 'DCU MLU 监控', state: 'open', head: { ref: 'feat/dcu-mlu' }, html_url: 'https://gitee.com/acme/taichu-info/pulls/7', updated_at: '2026-11-20T00:00:00Z' },
            { number: 8, title: '另一个分支', state: 'merged', head: { ref: 'dev' }, html_url: '', updated_at: '' },
          ]
        },
      }
    }
    const pulls = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      settings,
      { fetchImpl },
      fakeRequest('GET', '/workspace/settings-api/pulls?sessionId=s1'),
      pulls.res,
    )
    const payload = JSON.parse(pulls.read()) as {
      ok: boolean
      value: {
        tokenConfigured: boolean
        workspaces: Array<{ workspace: string; repos: Array<{ host: string; ownerRepo: string; pulls: Array<{ number: number; state: string }> }> }>
      }
    }
    assert.equal(payload.ok, true)
    assert.equal(payload.value.tokenConfigured, true)
    assert.equal(seen.length, 1)
    assert.match(seen[0], /access_token=secret/u)
    assert.match(seen[0], /repos\/acme\/taichu-info\/pulls/u)
    assert.equal(payload.value.workspaces[0].repos[0].host, 'gitee.com')
    assert.equal(payload.value.workspaces[0].repos[0].ownerRepo, 'acme/taichu-info')
    assert.deepEqual(payload.value.workspaces[0].repos[0].pulls.map(pull => pull.number), [7])
  })

  test('queries a self-hosted Gitee instance with its own token', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    await run('git', ['remote', 'add', 'origin', 'https://git.corp.example/team/taichu-info.git'], { cwd: join(root, 'taichu-info') })
    const built = await install(root, {})
    const settings = normalizeConfig({})

    const hosts = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      settings,
      {},
      fakeRequest('POST', '/workspace/settings-api/settings', { giteeHosts: ['git.corp.example'] }),
      hosts.res,
    )
    assert.equal(JSON.parse(hosts.read()).ok, true)
    // Saving the host list reloads the plugin in the product; the test passes the
    // reloaded settings explicitly because it calls the handlers directly.
    const corp = normalizeConfig({ giteeHosts: ['git.corp.example'] })
    const token = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      corp,
      {},
      fakeRequest('POST', '/workspace/settings-api/token', { host: 'git.corp.example', token: 'corp-token' }),
      token.res,
    )
    assert.equal(JSON.parse(token.read()).ok, true)
    assert.equal(built.token('GITEE_TOKEN_GIT_CORP_EXAMPLE'), 'corp-token')

    await call(built, 'workspace_create', { workspace: 'feat-dcu-mlu', repos: [{ name: 'taichu-info' }], fetch: false }, root)

    const seen: string[] = []
    const fetchImpl = async (url: string) => {
      seen.push(url)
      return {
        ok: true,
        status: 200,
        async json() {
          return [{ number: 3, title: '私有化实例 PR', state: 'open', head: { ref: 'feat/dcu-mlu' }, html_url: 'u', updated_at: 't' }]
        },
      }
    }
    const pulls = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      corp,
      { fetchImpl },
      fakeRequest('GET', '/workspace/settings-api/pulls?sessionId=s1'),
      pulls.res,
    )
    const payload = JSON.parse(pulls.read()) as {
      ok: boolean
      value: { workspaces: Array<{ repos: Array<{ host: string; pulls: Array<{ number: number }> }> }> }
    }
    assert.equal(payload.ok, true)
    assert.equal(seen.length, 1)
    assert.match(seen[0], /^https:\/\/git\.corp\.example\/api\/v5\/repos\/team\/taichu-info\/pulls/u)
    assert.match(seen[0], /access_token=corp-token/u)
    assert.equal(payload.value.workspaces[0].repos[0].host, 'git.corp.example')
    assert.deepEqual(payload.value.workspaces[0].repos[0].pulls.map(pull => pull.number), [3])
  })
})


describe('legacy migration', () => {
  test('infers workspace names from the branch, then the directory', () => {
    assert.deepEqual(inferFeature('feat/dcu-mlu', 'taichu-infra', 'taichu-infra-dcu-mlu'), { workspace: 'feat-dcu-mlu', inferred: 'branch' })
    assert.deepEqual(inferFeature('wt/monitor', 'taichu-infra', 'taichu-infra-monitor'), { workspace: 'feat-monitor', inferred: 'directory' })
    assert.deepEqual(inferFeature('dev', 'taichu-studio', 'taichu-studio_test-quant-adapt'), { workspace: 'feat-test-quant-adapt', inferred: 'directory' })
    assert.deepEqual(inferFeature('dev', 'taichu-studio', 'elsewhere'), { inferred: 'unknown' })
  })

  test('returns a dry-run plan before touching anything', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const repo = await initRepo(join(root, 'taichu-infra'))
    const legacy = join(root, 'taichu-infra-monitor')
    await run('git', ['worktree', 'add', '-b', 'feat/monitor', legacy, 'HEAD'], { cwd: repo })
    const built = await install(root, {})
    built.setCwd(legacy)

    const plan = await call(built, 'workspace_migrate', {}, root)
    assert.equal(plan.dryRun, true)
    assert.equal(plan.rows.length, 1)
    assert.equal(plan.rows[0].workspace, 'feat-monitor')
    assert.equal(plan.rows[0].to, join(await canonicalPath(root), 'feat-monitor', 'taichu-infra'))
    assert.equal(plan.rows[0].sessions.length, 1)
    await assert.doesNotReject(stat(legacy))
    assert.equal(built.cwd(), legacy)
  })

  test('moves the worktree and re-points the live Session', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const repo = await initRepo(join(root, 'taichu-infra'))
    const legacy = join(root, 'taichu-infra-monitor')
    await run('git', ['worktree', 'add', '-b', 'feat/monitor', legacy, 'HEAD'], { cwd: repo })
    const built = await install(root, {})
    built.setCwd(legacy)

    const result = await call(built, 'workspace_migrate', { dryRun: false }, root)
    assert.equal(result.ok, true)
    assert.equal(result.rows[0].skip, false)
    const target = await canonicalPath(join(root, 'feat-monitor', 'taichu-infra'))
    await assert.rejects(stat(legacy))
    assert.equal((await stat(target)).isDirectory(), true)
    assert.equal(built.cwd(), target)
    assert.equal((await stat(join(root, 'feat-monitor', 'docs', 'prd.md'))).isFile(), true)
    assert.match(await readFile(join(root, 'feat-monitor', 'WORKSPACE.md'), 'utf8'), /taichu-infra/u)
  })

  test('honours manual groups and skips an existing target', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const repo = await initRepo(join(root, 'taichu-infra'))
    const legacy = join(root, 'taichu-infra-wt-monitor')
    await run('git', ['worktree', 'add', '-b', 'wt/monitor', legacy, 'HEAD'], { cwd: repo })
    const built = await install(root, {})

    const grouped = await call(built, 'workspace_migrate', {
      dryRun: true,
      groups: [{ workspace: 'feat-monitor', paths: ['taichu-infra-wt-monitor'] }],
    }, root)
    assert.equal(grouped.rows[0].workspace, 'feat-monitor')
    assert.equal(grouped.rows[0].inferred, 'group')

    await mkdir(join(root, 'feat-monitor', 'taichu-infra'), { recursive: true })
    const blocked = await call(built, 'workspace_migrate', {
      dryRun: true,
      groups: [{ workspace: 'feat-monitor', paths: ['taichu-infra-wt-monitor'] }],
    }, root)
    assert.equal(blocked.rows[0].skip, true)
    assert.match(blocked.rows[0].reason, /已存在/u)
  })

  test('gathers different-branch worktrees into one workspace', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const repoA = await initRepo(join(root, 'taichu-infra'))
    const repoB = await initRepo(join(root, 'taichu-infra-api'))
    await run('git', ['worktree', 'add', '-b', 'feat/monitor', join(root, 'taichu-infra-monitor'), 'HEAD'], { cwd: repoA })
    await run('git', ['worktree', 'add', '-b', 'feat/card-status', join(root, 'taichu-infra-api-card'), 'HEAD'], { cwd: repoB })
    const built = await install(root, {})

    const plan = await call(built, 'workspace_migrate', {
      dryRun: true,
      workspace: 'feat-monitor',
      paths: ['taichu-infra-monitor', 'taichu-infra-api-card'],
    }, root)
    assert.equal(plan.rows.length, 2)
    assert.deepEqual(plan.rows.map((row: { workspace: string }) => row.workspace), ['feat-monitor', 'feat-monitor'])
    assert.deepEqual(plan.rows.map((row: { branch: string }) => row.branch), ['feat/monitor', 'feat/card-status'])
    assert.deepEqual(plan.rows.map((row: { inferred: string }) => row.inferred), ['argument', 'argument'])
  })

  test('paths narrows the migration to the named worktrees', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const repoA = await initRepo(join(root, 'taichu-infra'))
    const repoB = await initRepo(join(root, 'taichu-studio'))
    await run('git', ['worktree', 'add', '-b', 'feat/monitor', join(root, 'taichu-infra-monitor'), 'HEAD'], { cwd: repoA })
    await run('git', ['worktree', 'add', '-b', 'feat/product', join(root, 'taichu-studio-product'), 'HEAD'], { cwd: repoB })
    const built = await install(root, {})

    const selected = await call(built, 'workspace_migrate', {
      dryRun: true,
      paths: ['taichu-infra-monitor'],
    }, root)
    assert.equal(selected.dryRun, true)
    assert.equal(selected.rows.length, 1)
    assert.equal(selected.rows[0].repo, 'taichu-infra')
    assert.equal(selected.rows[0].skip, false)
    assert.match(selected.warnings.join('；'), /paths 已生效/u)

    const missing = await call(built, 'workspace_migrate', {
      dryRun: true,
      paths: ['/nope/not-a-worktree'],
    }, root)
    assert.equal(missing.rows.length, 1)
    assert.equal(missing.rows[0].skip, true)
    assert.match(missing.rows[0].reason, /未找到/u)

    const none = await call(built, 'workspace_migrate', { dryRun: true, paths: [] }, root)
    assert.deepEqual(none.rows, [])
  })
})


describe('removing worktrees directories', () => {
  test('mode worktrees removes every worktree but keeps docs', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    await initRepo(join(root, 'taichu-info-api'))
    const built = await install(root, {})
    await call(built, 'workspace_create', {
      workspace: 'feat-drop',
      repos: [{ name: 'taichu-info' }, { name: 'taichu-info-api' }],
    }, root)

    const result = await call(built, 'workspace_remove', { workspace: 'feat-drop' }, root)
    assert.equal(result.ok, true)
    assert.equal(result.keptDocs, true)
    assert.equal(result.deleted, false)
    assert.equal(result.removed.length, 2)
    await assert.rejects(stat(join(root, 'feat-drop', 'taichu-info')))
    await assert.rejects(stat(join(root, 'feat-drop', 'taichu-info-api')))
    assert.equal((await stat(join(root, 'feat-drop', 'docs', 'prd.md'))).isFile(), true)
    assert.equal((await stat(join(root, 'feat-drop', 'WORKSPACE.md'))).isFile(), true)
  })

  test('mode all deletes the directory', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-drop', repos: [{ name: 'taichu-info' }] }, root)

    const result = await call(built, 'workspace_remove', { workspace: 'feat-drop', mode: 'all' }, root)
    assert.equal(result.deleted, true)
    await assert.rejects(stat(join(root, 'feat-drop')))
    const listed = await call(built, 'workspace_list', {}, root)
    assert.deepEqual(listed.workspaces, [])
  })

  test('removes a clean worktree but keeps its branch and warns about unmerged commits', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-keep', repos: [{ name: 'taichu-info' }] }, root)

    const worktree = join(root, 'feat-keep', 'taichu-info')
    await writeFile(join(worktree, 'workspace.txt'), 'done', 'utf8')
    await run('git', ['add', 'workspace.txt'], { cwd: worktree })
    await run('git', ['commit', '-qm', 'feat: work'], { cwd: worktree })

    const result = await call(built, 'workspace_remove', { workspace: 'feat-keep' }, root)
    assert.equal(result.ok, true)
    await assert.rejects(stat(worktree))
    assert.ok(result.warnings.some((warning: string) => warning.includes('未合入')), JSON.stringify(result.warnings))
    const branch = await run('git', ['rev-parse', '--verify', 'refs/heads/feat/keep'], { cwd: join(root, 'taichu-info') })
    assert.match(branch.stdout, /[0-9a-f]{7,}/u)
  })

  test('refuses a dirty worktree unless forced, then removes everything', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-drop', repos: [{ name: 'taichu-info' }] }, root)
    await writeFile(join(root, 'feat-drop', 'taichu-info', 'dirty.txt'), 'x', 'utf8')

    await assert.rejects(
      call(built, 'workspace_remove', { workspace: 'feat-drop', mode: 'all' }, root),
      /未提交改动/u,
    )
    assert.equal((await stat(join(root, 'feat-drop', 'taichu-info'))).isDirectory(), true)

    const forced = await call(built, 'workspace_remove', {
      workspace: 'feat-drop',
      mode: 'all',
      force: true,
    }, root)
    assert.equal(forced.deleted, true)
    await assert.rejects(stat(join(root, 'feat-drop')))
  })
})

describe('adopting an occupied branch into a workspace', () => {
  test('moves the existing worktree under the workspace directory', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const repo = await initRepo(join(root, 'taichu-studio'))
    await run('git', ['branch', '-M', 'main'], { cwd: repo })
    await run('git', ['worktree', 'add', '-b', 'workspace/finetune-v2-master', join(root, 'taichu-studio-finetune'), 'HEAD'], { cwd: repo })
    const built = await install(root, {})
    const settings = normalizeConfig({})

    const created = await call(built, 'workspace_create', {
      workspace: 'feat-finetune',
      repos: [{ name: 'taichu-studio', branch: 'workspace/finetune-v2-master' }],
    }, root)
    assert.equal(created.ok, false)
    assert.equal(created.repos[0].occupied, await canonicalPath(join(root, 'taichu-studio-finetune')))

    const adopted = fakeResponse()
    await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/adopt?sessionId=s1', {
      workspace: 'feat-finetune',
      path: created.repos[0].occupied,
      slot: 'taichu-studio',
    }), adopted.res)
    const payload = JSON.parse(adopted.read()) as { ok: boolean, value: { to: string, branch: string } }
    assert.equal(payload.ok, true, adopted.read().slice(0, 300))
    assert.equal(payload.value.branch, 'workspace/finetune-v2-master')
    const moved = await canonicalPath(join(root, 'feat-finetune', 'taichu-studio'))
    assert.equal(payload.value.to, moved)
    assert.equal((await stat(moved)).isDirectory(), true)
    await assert.rejects(stat(join(root, 'taichu-studio-finetune')))
  })
})

describe('taking over a worktree another Session uses', () => {
  test('reports occupancy, refuses by default, and unbinds the other Session on takeover', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const cache = await mkdtemp(join(tmpdir(), 'feature-workbench-cache-'))
    temporary.push(cache)
    process.env.DSH_WORKBENCH_HOME = cache
    try {
      const built = await install(root, {})
      await call(built, 'workspace_create', { workspace: 'feat-shared', repos: [{ name: 'taichu-info' }] }, root)
      const worktree = await canonicalPath(join(root, 'feat-shared', 'taichu-info'))
      const workspaceDir = await canonicalPath(join(root, 'feat-shared'))
      built.addSession('session-other', worktree)
      const settings = normalizeConfig({})

      const occupancy = fakeResponse()
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest(
        'GET',
        `/workspace/settings-api/occupancy?sessionId=s1&path=${encodeURIComponent(worktree)}`,
      ), occupancy.res)
      const occupied = JSON.parse(occupancy.read()) as { ok: boolean, value: { sessions: Array<{ sessionId: string }> } }
      assert.equal(occupied.ok, true, occupancy.read().slice(0, 200))
      assert.deepEqual(occupied.value.sessions.map(row => row.sessionId), ['session-other'])

      const refused = fakeResponse()
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/bind?sessionId=s1', { path: worktree }), refused.res)
      const refusal = JSON.parse(refused.read()) as { ok: boolean, error: string }
      assert.equal(refusal.ok, false)
      assert.match(refusal.error, /正被 1 个会话绑定/u)
      assert.equal(await canonicalPath(built.sessionCwd('session-under-test') ?? ''), await canonicalPath(root))

      const takeover = fakeResponse()
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/bind?sessionId=s1', {
        path: worktree,
        takeover: true,
      }), takeover.res)
      const payload = JSON.parse(takeover.read()) as { ok: boolean, value: { cwd: string } }
      assert.equal(payload.ok, true, takeover.read().slice(0, 300))
      assert.equal(payload.value.cwd, workspaceDir)
      assert.equal(built.sessionCwd('session-under-test'), workspaceDir)
      assert.equal(built.sessionCwd('session-other'), await canonicalPath(root))

      // The ledger is the authority: the Session that owns it can be taken over,
      // and the previous owner is released.
      const blocked = fakeResponse()
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/bind?sessionId=session-other', { path: workspaceDir }), blocked.res)
      const blockedPayload = JSON.parse(blocked.read()) as { ok: boolean, error: string }
      assert.equal(blockedPayload.ok, false)
      assert.match(blockedPayload.error, /正被 1 个会话绑定/u)
      const transfer = fakeResponse()
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/bind?sessionId=session-other', {
        path: workspaceDir,
        takeover: true,
      }), transfer.res)
      assert.equal((JSON.parse(transfer.read()) as { ok: boolean }).ok, true, transfer.read().slice(0, 300))
    } finally {
      process.env.DSH_WORKBENCH_HOME = SUITE_CACHE
    }
  })
})

describe('assigning a Workspace to a Session', () => {
  test('lists live Sessions with titles and binds on behalf of one', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const cache = await mkdtemp(join(tmpdir(), 'feature-workbench-assign-'))
    temporary.push(cache)
    process.env.DSH_WORKBENCH_HOME = cache
    try {
      const built = await install(root, {}, [{ id: 'session-other', cwd: root }])
      await call(built, 'workspace_create', { workspace: 'feat-assign', repos: [{ name: 'taichu-info' }] }, root)
      const workspaceDir = await canonicalPath(join(root, 'feat-assign'))
      const settings = normalizeConfig({})

      const listed = fakeResponse()
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('GET', '/workspace/settings-api/sessions?sessionId=session-under-test'), listed.res)
      const sessions = (JSON.parse(listed.read()) as { value: { sessions: Array<{ id: string, title?: string }> } }).value.sessions
      assert.ok(sessions.some(row => row.id === 'session-other'))
      assert.equal(sessions.find(row => row.id === 'session-other')?.title, '会话标题：dcu-mlu 监控')

      const assigned = fakeResponse()
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/assign', {
        path: workspaceDir,
        sessionId: 'session-other',
        callerSessionId: 'session-under-test',
      }), assigned.res)
      const payload = JSON.parse(assigned.read()) as { ok: boolean, value: { cwd: string } }
      assert.equal(payload.ok, true, assigned.read().slice(0, 300))
      assert.equal(payload.value.cwd, workspaceDir)
      assert.equal(built.sessionCwd('session-other'), workspaceDir)
      assert.deepEqual((await listRemembered('session-other', root)).map(entry => entry.workspace), ['feat-assign'])

      // Exclusivity applies to assignment too.
      const blocked = fakeResponse()
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/assign', {
        path: workspaceDir,
        sessionId: 'session-under-test',
        callerSessionId: 'session-under-test',
      }), blocked.res)
      assert.equal((JSON.parse(blocked.read()) as { ok: boolean }).ok, false)

      const released = fakeResponse()
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/release', {
        path: workspaceDir,
        callerSessionId: 'session-under-test',
      }), released.res)
      assert.equal((JSON.parse(released.read()) as { ok: boolean }).ok, true, released.read().slice(0, 200))
      assert.equal(built.sessionCwd('session-other'), await canonicalPath(root))
      assert.deepEqual(await listRemembered('session-other', root), [])

      // A live Session whose cwd is inside a Workspace owns it even without a
      // cache entry (for example right after a restart).
      built.addSession('session-cwd', workspaceDir)
      const listedCwd = fakeResponse()
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('GET', '/workspace/settings-api/sessions?sessionId=session-under-test'), listedCwd.res)
      const cwdRows = (JSON.parse(listedCwd.read()) as { value: { sessions: Array<{ id: string, workspaces?: string[] }> } }).value.sessions
      assert.deepEqual(cwdRows.find(row => row.id === 'session-cwd')?.workspaces, [workspaceDir])
    } finally {
      process.env.DSH_WORKBENCH_HOME = SUITE_CACHE
    }
  })
})

describe('plugin-owned binding ledger', () => {
  test('keeps ownership after the legacy cache is deleted', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const cache = await mkdtemp(join(tmpdir(), 'feature-workbench-ledger-'))
    temporary.push(cache)
    process.env.DSH_WORKBENCH_HOME = cache
    try {
      const built = await install(root, {}, [{ id: 'session-other', cwd: root }])
      await call(built, 'workspace_create', { workspace: 'feat-ledger', repos: [{ name: 'taichu-info' }] }, root)
      const workspaceDir = await canonicalPath(join(root, 'feat-ledger'))
      const settings = normalizeConfig({})
      const assigned = fakeResponse()
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/assign', {
        path: workspaceDir,
        sessionId: 'session-other',
        callerSessionId: 'session-under-test',
      }), assigned.res)
      assert.equal((JSON.parse(assigned.read()) as { ok: boolean }).ok, true)
      const ledger = JSON.parse(await readFile(join(cache, 'bindings.json'), 'utf8')) as {
        projects: Record<string, { workspaces: Record<string, { owner: string }> }>
      }
      assert.equal(ledger.projects[await canonicalPath(root)]?.workspaces['feat-ledger']?.owner, 'session-other')

      // The old cache is only a shortcut now: deleting it must not free the owner.
      await rm(bindingsFile(), { force: true })
      const listed = fakeResponse()
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('GET', '/workspace/settings-api/sessions?sessionId=session-under-test'), listed.res)
      const rows = (JSON.parse(listed.read()) as { value: { sessions: Array<{ id: string, workspaces?: string[] }> } }).value.sessions
      assert.deepEqual(rows.find(row => row.id === 'session-other')?.workspaces, [workspaceDir])

      const refused = fakeResponse()
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/bind?sessionId=session-under-test', { path: workspaceDir }), refused.res)
      assert.equal((JSON.parse(refused.read()) as { ok: boolean }).ok, false)
    } finally {
      process.env.DSH_WORKBENCH_HOME = SUITE_CACHE
    }
  })
})

describe('pending assignment to a closed Session', () => {
  test('records the binding while that Session is closed', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const cache = await mkdtemp(join(tmpdir(), 'feature-workbench-pending-'))
    temporary.push(cache)
    process.env.DSH_WORKBENCH_HOME = cache
    try {
      const built = await install(root, {})
      await call(built, 'workspace_create', { workspace: 'feat-pending', repos: [{ name: 'taichu-info' }] }, root)
      const workspaceDir = await canonicalPath(join(root, 'feat-pending'))
      const settings = normalizeConfig({})
      built.addClosedSession('session-closed')
      const assigned = fakeResponse()
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/assign', {
        path: workspaceDir,
        sessionId: 'session-closed',
        callerSessionId: 'session-under-test',
      }), assigned.res)
      const payload = JSON.parse(assigned.read()) as { ok: boolean, value: { pending?: boolean } }
      assert.equal(payload.ok, true, assigned.read().slice(0, 300))
      assert.equal(payload.value.pending, true)
      const ledger = JSON.parse(await readFile(join(cache, 'bindings.json'), 'utf8')) as {
        projects: Record<string, { workspaces: Record<string, { owner: string, pending?: boolean }> }>
      }
      const binding = ledger.projects[await canonicalPath(root)]?.workspaces['feat-pending']
      assert.equal(binding?.owner, 'session-closed')
      assert.equal(binding?.pending, true)
    } finally {
      process.env.DSH_WORKBENCH_HOME = SUITE_CACHE
    }
  })
})

describe('project root resolution', () => {
  test('walks above a Workspace when the Session opened inside it', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'faq-token', repos: [] }, root)
    const workspaceDir = await canonicalPath(join(root, 'faq-token'))
    built.addSession('session-inside', workspaceDir)
    const resolved = await resolveRouteRoot(built.ctx, normalizeConfig({}), 'session-inside')
    assert.equal(resolved, await canonicalPath(root))
  })
})

describe('stale projection ownership', () => {
  test('does not re-claim a released Workspace from a live Session projection', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'faq-token', repos: [] }, root)
    const workspaceDir = await canonicalPath(join(root, 'faq-token'))
    // Explicit release with the Session back at the project root; the projection
    // below then lags behind that release.
    await built.ctx.workingDirectory.set({ session: { id: 'session-under-test', header: { cwd: root } } }, root)
    built.setCwd(root)
    await releaseInLedger(root, 'faq-token')
    // The projection still points at the Workspace right after an explicit
    // release; only closed Sessions may seed ownership from it.
    const dir = join(process.env.DSH_HOME ?? '', 'storages', 'session_projcache', 'sessions')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'session-under-test.json'), JSON.stringify({
      record: { rows: { workingDirectory: { ver: 1, seq: 1, val: workspaceDir }, title: { ver: 1, seq: 1, val: '在线 token 工厂报错排查' } } },
    }), 'utf8')
    invalidateSessionProjections()
    let body = ''
    const res = {
      writeHead() {},
      setHeader() {},
      write(chunk: string) { body += chunk; return true },
      end(chunk?: string) { if (typeof chunk === 'string') body += chunk },
    }
    const req = { method: 'GET', url: '/workspace/api/workspaces?sessionId=session-under-test' }
    await handlePanelRequest(built.ctx, normalizeConfig({ root }), req as never, res as never)
    const value = (JSON.parse(body) as { value: { workspaces: Array<{ name: string, owner?: string }> } }).value
    assert.equal(value.workspaces.find(row => row.name === 'faq-token')?.owner, undefined)
  })
})

describe('request timings', () => {
  test('a panel request leaves one timing line behind', async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-timed', repos: [{ name: 'taichu-info' }] }, root)
    built.addSession('session-timed', join(root, 'feat-timed'))
    await rm(perfFile(), { force: true })
    const res = fakeResponse()
    const route = built.routes.find(candidate => candidate.path === '/workspace/api')
    assert.ok(route !== undefined)
    await route.handler(
      { method: 'GET', url: '/workspace/api/workspaces?sessionId=session-timed' } as IncomingMessage,
      res.res,
    )
    const lines = (await readFile(perfFile(), 'utf8')).split('\n').filter(line => line !== '')
    const entry = JSON.parse(lines[lines.length - 1]!) as {
      what: string
      ms: number
      url: string
      git: number
      stages?: Record<string, number>
    }
    assert.equal(entry.what, 'panel')
    assert.equal(entry.url, '/workspace/api/workspaces')
    assert.ok(entry.ms >= 0, 'a timing must carry a duration')
    assert.ok(entry.git >= 1, 'a list reads Git for its bound Workspace')
    // The stage split is what makes the line useful without a browser.
    assert.ok(entry.stages !== undefined && entry.stages.scan >= 0)
  })

  test('the timing file keeps only recent requests', async () => {
    // Shaped like a real row: url, Git count, and a stage split.
    const filler = Array.from({ length: 300 }, (_, index) => JSON.stringify({
      at: new Date().toISOString(),
      what: 'panel',
      ms: index,
      url: '/workspace/api/workspaces',
      git: index % 5,
      stages: { scan: index, titles: index, projection: index, serialize: 0 },
    })).join('\n')
    await mkdir(pluginHomeDir(), { recursive: true })
    await writeFile(perfFile(), `${filler}\n`, 'utf8')
    const root = await tempProject()
    const built = await install(root, {})
    const route = built.routes.find(candidate => candidate.path === '/workspace/api')
    assert.ok(route !== undefined)
    await route.handler(
      { method: 'GET', url: '/workspace/api/workspaces' } as IncomingMessage,
      fakeResponse().res,
    )
    const lines = (await readFile(perfFile(), 'utf8')).split('\n').filter(line => line !== '')
    // The file is rewritten once it passes its size budget, so a visit always
    // brings it back near the cap.
    assert.ok(lines.length <= 240, `the file kept ${lines.length} lines`)
  })
})

describe('title resolution cost', () => {
  test('a remembered title is served without folding any log', async () => {
    const home = pluginHomeDir()
    await mkdir(home, { recursive: true })
    await writeFile(
      join(home, 'titles.json'),
      JSON.stringify({ 'session-known': { title: '记住的标题', at: Date.now() } }),
      'utf8',
    )
    let queried = false
    const ctx = {
      get(name: string) {
        if (name !== 'sessionQuery') return undefined
        return {
          readTitleSnapshots: () => {
            queried = true
            return new Promise(() => {})
          },
        }
      },
      sessions: { get: () => undefined },
    } as unknown as WorkbenchContext
    const started = performance.now()
    const resolved = await resolveSessionTitles(ctx, ['session-known'], { fast: true })
    const elapsed = performance.now() - started
    assert.equal(resolved.titles['session-known'], '记住的标题')
    assert.equal(queried, false, 'a cached title must not reach the query service')
    assert.ok(elapsed < 300, `a cached title took ${Math.round(elapsed)}ms`)
  })


  test('the fast path never enters the query service', async () => {
    let queried = false
    const ctx = {
      get(name: string) {
        if (name !== 'sessionQuery') return undefined
        // The real service folds session logs synchronously, so a hanging
        // promise is the optimistic case; this probe counts the call at all.
        return {
          readTitleSnapshots: () => {
            queried = true
            return new Promise(() => {})
          },
        }
      },
      sessions: { get: () => undefined },
    } as unknown as WorkbenchContext
    const started = performance.now()
    const resolved = await resolveSessionTitles(ctx, ['session-x'], { fast: true })
    const elapsed = performance.now() - started
    assert.equal(queried, false, 'the fast path must not fold session logs')
    assert.ok(elapsed < 500, `the fast path took ${Math.round(elapsed)}ms`)
    assert.deepEqual(resolved.titles, {})
  })
})

describe('first paint cost', () => {
  test('opening the Session tab reads Git only for its bound Workspace', { timeout: 90_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'repo-a'))
    const built = await install(root, {})
    for (const name of ['ws-one', 'ws-two', 'ws-three']) {
      await call(built, 'workspace_create', { workspace: name, repos: [{ name: 'repo-a' }] }, root)
    }
    // The Session works inside ws-one, so only that Workspace can cost a scan.
    built.addSession('session-scoped', join(root, 'ws-one'))
    let body = ''
    const res = {
      writeHead() {},
      setHeader() {},
      write(chunk: string) { body += chunk; return true },
      end(chunk?: string) { if (typeof chunk === 'string') body += chunk },
    }
    const req = { method: 'GET', url: '/workspace/api/workspaces?sessionId=session-scoped' }
    resetGitCallStats()
    await handlePanelRequest(built.ctx, normalizeConfig({ root }), req as never, res as never)
    const stats = gitCallStats()
    // Every other Workspace is only a name in the switcher: reading its tree is
    // what made the first open wait on the whole project.
    assert.ok(
      stats.total <= 2,
      `the list for one bound Workspace ran ${stats.total} Git calls: ${JSON.stringify(stats.byCommand)}`,
    )
  })
})

describe('releasing a closed owner', () => {
  test('a stored owner does not re-claim the Workspace after a release', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    const caller = 'session-caller'
    built.addSession(caller, root)
    await call(built, 'workspace_create', { workspace: 'feat-release', repos: [{ name: 'taichu-info' }] }, root)
    const workspaceDir = await canonicalPath(join(root, 'feat-release'))
    // The owner is only stored, and its projection still names the directory.
    built.addPersistedSession('session-blank', workspaceDir)
    await bindInLedger(root, 'feat-release', 'session-blank', { source: 'create' })
    const cache = join(process.env.DSH_HOME ?? '', 'storages', 'session_projcache', 'sessions')
    await mkdir(cache, { recursive: true })
    await writeFile(join(cache, 'session-blank.json'), JSON.stringify({
      record: { rows: { workingDirectory: { ver: 1, seq: 1, val: workspaceDir } } },
    }), 'utf8')
    invalidateSessionProjections()

    const released = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      normalizeConfig({}),
      {},
      fakeRequest('POST', `/workspace/settings-api/release?sessionId=${caller}`, { path: workspaceDir }),
      released.res,
    )
    assert.equal((JSON.parse(released.read()) as { ok: boolean }).ok, true)

    // Reload the panel: the projection rebuild must not hand it back.
    const res = fakeResponse()
    await handlePanelRequest(
      built.ctx,
      normalizeConfig({}),
      fakeRequest('GET', `/workspace/api/workspaces?sessionId=${caller}`),
      res.res,
    )
    const body = JSON.parse(res.read()) as {
      ok: boolean
      value: { workspaces: Array<{ name: string, owner?: string }> }
    }
    assert.equal(body.ok, true)
    assert.equal(body.value.workspaces.find(row => row.name === 'feat-release')?.owner, undefined)
  })
})

describe('occupancy source', () => {
  test('a remembered shortcut alone does not occupy a Workspace', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const cache = await mkdtemp(join(tmpdir(), 'feature-workbench-occupancy-'))
    temporary.push(cache)
    process.env.DSH_WORKBENCH_HOME = cache
    try {
      const built = await install(root, {})
      await call(built, 'workspace_create', { workspace: 'faq-token', repos: [] }, root)
      const workspaceDir = await canonicalPath(join(root, 'faq-token'))
      await rememberWorktree('session-ghost', root, { path: workspaceDir, workspace: 'faq-token', slot: '', branch: '' })
      const settings = normalizeConfig({})
      const occupancy = fakeResponse()
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest(
        'GET',
        `/workspace/settings-api/occupancy?sessionId=session-under-test&path=${encodeURIComponent(workspaceDir)}`,
      ), occupancy.res)
      const rows = (JSON.parse(occupancy.read()) as { value: { sessions: Array<{ sessionId: string }> } }).value.sessions
      assert.deepEqual(rows, [])

      const bound = fakeResponse()
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/bind?sessionId=session-under-test', { path: workspaceDir }), bound.res)
      assert.equal((JSON.parse(bound.read()) as { ok: boolean }).ok, true, bound.read().slice(0, 300))
    } finally {
      process.env.DSH_WORKBENCH_HOME = SUITE_CACHE
    }
  })
})

describe('leaving a Workspace directory', () => {
  test('moves the cwd back to the root but keeps ownership', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'faq-leave', repos: [{ name: 'taichu-info' }] }, root)
    const workspaceDir = await canonicalPath(join(root, 'faq-leave'))
    const settings = normalizeConfig({})
    // Ensure it is bound to this Session first.
    const bound = fakeResponse()
    await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/bind?sessionId=s1', { path: workspaceDir }), bound.res)
    assert.equal((JSON.parse(bound.read()) as { ok: boolean }).ok, true)
    const ledgerBefore = JSON.parse(await readFile(join(SUITE_CACHE, 'bindings.json'), 'utf8')) as {
      projects: Record<string, { workspaces: Record<string, { owner: string }> }>
    }
    const ownerBefore = ledgerBefore.projects[await canonicalPath(root)]?.workspaces['faq-leave']?.owner
    assert.equal(ownerBefore, 'session-under-test')

    const left = fakeResponse()
    await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/leave?sessionId=s1', {}), left.res)
    const payload = JSON.parse(left.read()) as { ok: boolean, value: { cwd: string } }
    assert.equal(payload.ok, true, left.read().slice(0, 300))
    assert.equal(await canonicalPath(payload.value.cwd), await canonicalPath(root))
    const ledgerAfter = JSON.parse(await readFile(join(SUITE_CACHE, 'bindings.json'), 'utf8')) as {
      projects: Record<string, { workspaces: Record<string, { owner: string }> }>
    }
    assert.equal(ledgerAfter.projects[await canonicalPath(root)]?.workspaces['faq-leave']?.owner, 'session-under-test')
  })
})

describe('panel change stream', () => {
  test('pushes a change to the connected panel without polling', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const built = await install(root, {})
    const settings = normalizeConfig({ root })
    let body = ''
    let closeHandler: (() => void) | undefined
    const res = {
      writeHead() {},
      setHeader() {},
      write(chunk: string) { body += chunk; return true },
      end() {},
    }
    const req = {
      method: 'GET',
      url: `/workspace/api/events?sessionId=session-under-test`,
      on(name: string, handler: () => void) { if (name === 'close') closeHandler = handler },
    }
    const handled = await handlePanelRequest(built.ctx, settings, req as never, res as never)
    assert.equal(handled, true)
    publishWorkbenchChange({ kind: 'panel', root })
    assert.match(body, /data: \{"kind":"panel"\}/u)
    assert.match(body, /retry: 3000/u)
    closeHandler?.()
  })
})

describe('releasing a branch from the main checkout', () => {
  /**
   * Repository whose main checkout sits on a workspace branch.
   * @param root - project root.
   * @returns the repository path and the workspace branch name.
   */
  async function repoOnFeatureBranch(root: string): Promise<{ repo: string, branch: string }> {
    const repo = await initRepo(join(root, 'taichu-studio'))
    await run('git', ['branch', '-M', 'main'], { cwd: repo })
    await run('git', ['checkout', '-qb', 'workspace/finetune-v2-master'], { cwd: repo })
    await writeFile(join(repo, 'work.txt'), 'x', 'utf8')
    await run('git', ['add', '.'], { cwd: repo })
    await run('git', ['commit', '-qm', 'workspace work'], { cwd: repo })
    return { repo, branch: 'workspace/finetune-v2-master' }
  }

  test('refuses the branch while the main checkout holds it', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const { branch } = await repoOnFeatureBranch(root)
    const built = await install(root, {})
    const created = await call(built, 'workspace_create', {
      workspace: 'feat-reuse',
      repos: [{ name: 'taichu-studio', branch }],
    }, root)
    assert.equal(created.ok, false)
    assert.match(created.repos[0].error, /主检出占用/u)
  })

  test('release moves the branch from the main checkout into the new worktree', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const { repo, branch } = await repoOnFeatureBranch(root)
    const built = await install(root, {})
    const created = await call(built, 'workspace_create', {
      workspace: 'feat-reuse',
      repos: [{ name: 'taichu-studio', branch, release: true }],
    }, root)
    assert.equal(created.ok, true, JSON.stringify(created.repos))
    assert.equal(created.repos[0].status, 'attached')
    assert.equal(created.repos[0].branch, branch)

    const worktree = await canonicalPath(join(root, 'feat-reuse', 'taichu-studio'))
    const worktreeBranch = await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: worktree })
    assert.equal(worktreeBranch.stdout.trim(), branch)

    const mainBranch = await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo })
    assert.equal(mainBranch.stdout.trim(), 'main')
  })

  test('release refuses a dirty main checkout', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const { repo, branch } = await repoOnFeatureBranch(root)
    await writeFile(join(repo, 'dirty.txt'), 'x', 'utf8')
    const built = await install(root, {})
    const created = await call(built, 'workspace_create', {
      workspace: 'feat-reuse',
      repos: [{ name: 'taichu-studio', branch, release: true }],
    }, root)
    assert.equal(created.ok, false)
    assert.match(created.repos[0].error, /未提交改动/u)
  })

  test('release never steals a branch from another workspace worktree', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const repo = await initRepo(join(root, 'taichu-studio'))
    await run('git', ['branch', '-M', 'main'], { cwd: repo })
    await run('git', ['worktree', 'add', '-b', 'workspace/shared', join(root, 'taichu-studio-shared'), 'HEAD'], { cwd: repo })
    const built = await install(root, {})
    const created = await call(built, 'workspace_create', {
      workspace: 'feat-two',
      repos: [{ name: 'taichu-studio', branch: 'workspace/shared', release: true }],
    }, root)
    assert.equal(created.ok, false)
    assert.match(created.repos[0].error, /另一个工作树/u)
  })
})

describe('legacy cache field', () => {
  test('still reads entries that stored the field as feature', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-a', repos: [{ name: 'taichu-info' }] }, root)
    const workspaceDir = await canonicalPath(join(root, 'feat-a'))
    const cache = await mkdtemp(join(tmpdir(), 'feature-workbench-legacy-'))
    temporary.push(cache)
    process.env.DSH_WORKBENCH_HOME = cache
    try {
      await writeFile(bindingsFile(), JSON.stringify({
        version: 1,
        sessions: {
          s1: {
            projectRoot: root,
            updatedAt: '2026-01-01T00:00:00.000Z',
            entries: [{ path: workspaceDir, feature: 'feat-a', slot: '', branch: '', lastUsedAt: '' }],
          },
        },
      }, null, 2), 'utf8')
      assert.deepEqual((await listRemembered('s1', root)).map(entry => entry.workspace), ['feat-a'])
    } finally {
      process.env.DSH_WORKBENCH_HOME = SUITE_CACHE
    }
  })
})

describe('docs-only Workspace', () => {
  test('creates without repositories and accepts them later', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    const created = await call(built, 'workspace_create', { workspace: 'feat-investigate' }, root)
    assert.equal(created.ok, true, JSON.stringify(created).slice(0, 300))
    assert.deepEqual(created.repos, [])
    assert.equal(await stat(join(root, 'feat-investigate', 'WORKSPACE.md')).then(() => true), true)
    assert.equal(await stat(join(root, 'feat-investigate', 'docs', 'prd.md')).then(() => true), true)

    const listed = await call(built, 'workspace_list', {}, root)
    const workspace = listed.workspaces.find((row: { name: string }) => row.name === 'feat-investigate')
    assert.deepEqual(workspace.repos, [])

    // Development starts later: the same Workspace gains its first worktree.
    const added = await call(built, 'workspace_create', {
      workspace: 'feat-investigate',
      repos: [{ name: 'taichu-info' }],
    }, root)
    assert.equal(added.ok, true, JSON.stringify(added).slice(0, 300))
    assert.equal(added.repos.length, 1)
    assert.ok(['created', 'attached', 'exists'].includes(added.repos[0].status), added.repos[0].status)
    assert.equal(await stat(join(root, 'feat-investigate', 'taichu-info', '.git')).then(() => true), true)
  })
})

describe('reference repositories and integration branch', () => {
  test('attaches a detached reference, computes release state, and never creates a branch', { timeout: 90_000 }, async () => {
    const root = await tempProject()
    const repo = await initRepo(join(root, 'taichu-info'))
    await run('git', ['branch', '-M', 'main'], { cwd: repo })
    await run('git', ['checkout', '-qb', 'dev'], { cwd: repo })
    await run('git', ['checkout', '-q', 'main'], { cwd: repo })
    // A local "remote" so fetch/status have real origin branches.
    await run('git', ['remote', 'add', 'origin', repo], { cwd: repo })
    await run('git', ['push', '-q', 'origin', 'main', 'dev'], { cwd: repo })
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-refs', repos: [{ name: 'taichu-info' }] }, root)
    const workspaceDir = join(root, 'feat-refs')
    const featureBranch = 'feat/refs'
    // Give the feature branch real work so it is genuinely ahead of dev.
    await writeFile(join(workspaceDir, 'taichu-info', 'feature.txt'), 'x', 'utf8')
    await run('git', ['add', '.'], { cwd: join(workspaceDir, 'taichu-info') })
    await run('git', ['commit', '-qm', 'feature work'], { cwd: join(workspaceDir, 'taichu-info') })
    const branchesBefore = (await run('git', ['branch', '--format=%(refname:short)'], { cwd: repo })).stdout.trim().split('\n').sort()

    const added = await call(built, 'workspace_configure', {
      action: 'add-reference',
      workspace: 'feat-refs',
      name: 'taichu-info-docs',
      source: repo,
      branch: 'dev',
    }, root)
    assert.equal(added.ok, true, JSON.stringify(added).slice(0, 400))
    assert.equal(added.reference.status, 'added')
    assert.equal(added.reference.ref, 'origin/dev')
    const referenceDir = join(workspaceDir, 'refs', 'taichu-info-docs')
    assert.equal(await stat(referenceDir).then(() => true), true)
    const headBranch = (await run('git', ['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: referenceDir }).catch(() => ({ stdout: '' }))).stdout.trim()
    assert.equal(headBranch, '', 'reference worktree must be detached')
    // No local branch was created by adding the reference.
    const branchesAfter = (await run('git', ['branch', '--format=%(refname:short)'], { cwd: repo })).stdout.trim().split('\n').sort()
    assert.deepEqual(branchesAfter, branchesBefore)

    // dev does not contain the feature yet.
    const listed = await call(built, 'workspace_list', { workspace: 'feat-refs' }, root)
    const workspaceRow = listed.workspaces.find((row: { name: string }) => row.name === 'feat-refs')
    assert.equal(workspaceRow.references.length, 1)
    assert.equal(workspaceRow.references[0].slot, 'taichu-info-docs')

    const pending = await call(built, 'workspace_configure', {
      action: 'set-integration',
      workspace: 'feat-refs',
      slot: 'taichu-info',
      branch: 'dev',
    }, root)
    assert.equal(pending.release.state, 'pending', JSON.stringify(pending))

    // Merge the feature into dev and push, then the status becomes merged.
    await run('git', ['checkout', '-q', 'dev'], { cwd: repo })
    await run('git', ['merge', '-q', '--no-ff', featureBranch, '-m', 'merge feature'], { cwd: repo })
    await run('git', ['push', '-q', 'origin', 'dev'], { cwd: repo })
    const merged = await call(built, 'workspace_configure', {
      action: 'set-integration',
      workspace: 'feat-refs',
      slot: 'taichu-info',
      branch: 'dev',
    }, root)
    assert.equal(merged.release.state, 'merged')

    const same = await call(built, 'workspace_configure', {
      action: 'set-integration',
      workspace: 'feat-refs',
      slot: 'taichu-info',
      branch: featureBranch,
    }, root)
    assert.equal(same.release.state, 'same')

    const missing = await call(built, 'workspace_configure', {
      action: 'set-integration',
      workspace: 'feat-refs',
      slot: 'taichu-info',
      branch: 'does-not-exist',
    }, root)
    assert.equal(missing.release.state, 'missing')

    const direct = await call(built, 'workspace_configure', {
      action: 'clear-integration',
      workspace: 'feat-refs',
      slot: 'taichu-info',
    }, root)
    assert.equal(direct.release.state, 'direct')

    const removed = await call(built, 'workspace_configure', {
      action: 'remove-reference',
      workspace: 'feat-refs',
      slot: 'taichu-info-docs',
    }, root)
    assert.equal(removed.ok, true)
    await assert.rejects(stat(referenceDir))
  })
})

describe('commit reads', () => {
  test('explains a commit this clone does not have', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const repo = await initRepo(join(root, 'taichu-info'))
    await assert.rejects(
      commitPatch(repo, normalizeConfig({}), 'f791f83689bfd9193864dbc655edf21f6b89a0b1', undefined, 'README.md'),
      /本地没有这个提交/u,
    )
  })

  test('reads a commit that is present', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const repo = await initRepo(join(root, 'taichu-info'))
    const head = (await run('git', ['-C', repo, 'rev-parse', 'HEAD'])).stdout.trim()
    const patch = await commitPatch(repo, normalizeConfig({}), head, undefined, 'README.md')
    assert.match(patch.patch, /README/u)
  })

  test('reads a clean merge against its first parent', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const repo = await initRepo(join(root, 'taichu-info'))
    await run('git', ['branch', '-M', 'main'], { cwd: repo })
    await run('git', ['checkout', '-qb', 'feature'], { cwd: repo })
    await writeFile(join(repo, 'feature.txt'), 'hello\n', 'utf8')
    await run('git', ['add', '.'], { cwd: repo })
    await run('git', ['commit', '-qm', 'feature change'], { cwd: repo })
    await run('git', ['checkout', 'main'], { cwd: repo })
    await writeFile(join(repo, 'main.txt'), 'main\n', 'utf8')
    await run('git', ['add', '.'], { cwd: repo })
    await run('git', ['commit', '-qm', 'main change'], { cwd: repo })
    await run('git', ['merge', '--no-ff', 'feature', '-m', 'merge feature'], { cwd: repo })

    const merge = (await run('git', ['-C', repo, 'rev-parse', 'HEAD'])).stdout.trim()
    const settings = normalizeConfig({})
    const files = await commitFiles(repo, settings, merge)
    assert.deepEqual(files.map(file => file.path), ['feature.txt'])
    assert.equal(files[0]?.added, 1)

    const patch = await commitPatch(repo, settings, merge, undefined, 'feature.txt')
    assert.match(patch.patch, /^diff --git/u)
    assert.match(patch.patch, /\+hello/u)
    assert.doesNotMatch(patch.patch, /^diff --cc/mu)
  })
})

describe('contract repositories', () => {
  test('marks a contract repository and keeps it out of the release flow', { timeout: 90_000 }, async () => {
    const root = await tempProject()
    const repo = await initRepo(join(root, 'taichu-contract'))
    await run('git', ['branch', '-M', 'main'], { cwd: repo })
    const built = await install(root, {})
    const created = await call(built, 'workspace_create', {
      workspace: 'feat-contract',
      repos: [{ name: 'taichu-contract', kind: 'contract' }],
    }, root)
    assert.equal(created.ok, true, JSON.stringify(created).slice(0, 400))
    assert.equal(created.repos[0].kind, 'contract')

    const manifest = JSON.parse(await readFile(join(root, 'feat-contract', '.dsh-workspace.json'), 'utf8')) as {
      repos: Record<string, { kind?: string, integrationBranch?: string }>
    }
    assert.equal(manifest.repos['taichu-contract']?.kind, 'contract')
    // A contract worktree starts detached: no branch is created until someone
    // actually changes the contract.
    assert.equal(created.repos[0].branch, '')
    // Detached HEAD: git refuses to name a branch for it.
    await assert.rejects(run('git', ['-C', join(root, 'feat-contract', 'taichu-contract'), 'symbolic-ref', '-q', '--short', 'HEAD']))
    const branches = await run('git', ['-C', repo, 'branch', '--list', 'feat/contract'])
    assert.equal(branches.stdout.trim(), '')

    // The scan carries the kind so the panel can badge it and hide release controls.
    const listed = await call(built, 'workspace_list', { workspace: 'feat-contract' }, root)
    const workspace = listed.workspaces.find((row: { name: string }) => row.name === 'feat-contract')
    assert.equal(workspace.repos[0].kind, 'contract')

    // A shared integration branch never applies to a contract repository.
    await setIntegrationBranchAll(join(root, 'feat-contract'), ['taichu-contract'], 'dev')
    const after = JSON.parse(await readFile(join(root, 'feat-contract', '.dsh-workspace.json'), 'utf8')) as {
      repos: Record<string, { kind?: string, integrationBranch?: string }>
    }
    assert.equal(after.repos['taichu-contract']?.integrationBranch, undefined)
    assert.equal(after.repos['taichu-contract']?.kind, 'contract')
  })
})

describe('creating with references and an integration branch', () => {
  test('records both from the create call', { timeout: 90_000 }, async () => {
    const root = await tempProject()
    const repo = await initRepo(join(root, 'taichu-info'))
    await run('git', ['branch', '-M', 'main'], { cwd: repo })
    await run('git', ['checkout', '-qb', 'dev'], { cwd: repo })
    await run('git', ['checkout', '-q', 'main'], { cwd: repo })
    await run('git', ['remote', 'add', 'origin', repo], { cwd: repo })
    await run('git', ['push', '-q', 'origin', 'main', 'dev'], { cwd: repo })
    const built = await install(root, {})
    const created = await call(built, 'workspace_create', {
      workspace: 'feat-create-refs',
      repos: [{ name: 'taichu-info', integrationBranch: 'dev' }],
      refs: [{ name: 'taichu-info-ref', source: repo, branch: 'dev' }],
    }, root)
    assert.equal(created.ok, true, JSON.stringify(created).slice(0, 500))
    assert.equal(created.references.length, 1)
    assert.equal(created.references[0].slot, 'taichu-info-ref')
    assert.equal(created.references[0].ref, 'origin/dev')
    // Real feature work makes it genuinely ahead of dev.
    const worktree = join(root, 'feat-create-refs', 'taichu-info')
    await writeFile(join(worktree, 'feature.txt'), 'x', 'utf8')
    await run('git', ['add', '.'], { cwd: worktree })
    await run('git', ['commit', '-qm', 'feature work'], { cwd: worktree })
    const listed = await call(built, 'workspace_list', { workspace: 'feat-create-refs' }, root)
    const workspace = listed.workspaces.find((row: { name: string }) => row.name === 'feat-create-refs')
    assert.equal(workspace.references.length, 1)
    assert.equal(workspace.repos[0].integrationBranch, 'dev')
    assert.equal(workspace.repos[0].release.state, 'pending')
  })
})

describe('legacy binding migration', () => {
  test('offers migration only for idle Sessions whose header is the project root', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    const owner = 'session-legacy'
    built.addSession(owner, root)
    const caller = 'session-caller'
    built.addSession(caller, root)
    await call(built, 'workspace_create', { workspace: 'feat-legacy', repos: [{ name: 'taichu-info' }] }, root)
    await handleSettingsRequest(
      built.ctx,
      normalizeConfig({}),
      {},
      fakeRequest('POST', `/workspace/settings-api/bind?sessionId=${owner}`, {
        path: join(root, 'feat-legacy', 'taichu-info'),
      }),
      fakeResponse().res,
    )

    // The Host keeps the creation directory in the header; a legacy binding is a
    // Session whose header still names the project root after the bind.
    built.addSession(owner, root)
    const settings = normalizeConfig({})
    const res = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      settings,
      {},
      fakeRequest('GET', `/workspace/settings-api/legacy-bindings?sessionId=${caller}`),
      res.res,
    )
    const body = JSON.parse(res.read()) as { ok: boolean, value: { bindings: Array<{ workspace: string, owner: string, needsMigration: boolean }> } }
    assert.equal(body.ok, true)
    const row = body.value.bindings.find(entry => entry.workspace === 'feat-legacy')
    assert.ok(row !== undefined)
    assert.equal(row.owner, owner)
    assert.equal(row.needsMigration, true)
  })
})

describe('migration bookkeeping', () => {
  /** Read the legacy report for one caller. */
  async function legacyReport(built: Harness, root: string, caller: string) {
    const res = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      normalizeConfig({}),
      {},
      fakeRequest('GET', `/workspace/settings-api/legacy-bindings?sessionId=${caller}`),
      res.res,
    )
    return JSON.parse(res.read()) as {
      ok: boolean
      value: {
        bindings: Array<{ workspace: string, owner: string, ownerTitle: string, needsMigration: boolean }>
        superseded: Array<{ sessionId: string, supersededBy: string, targetTitle: string, workspace: string }>
      }
    }
  }

  /** Bind a Workspace to a Session through the real bind route. */
  async function bind(built: Harness, root: string, sessionId: string, workspace: string, path: string, takeover = false): Promise<void> {
    const res = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      normalizeConfig({}),
      {},
      fakeRequest('POST', `/workspace/settings-api/bind?sessionId=${sessionId}`, { path, takeover }),
      res.res,
    )
    assert.equal(JSON.parse(res.read()).ok, true, res.read())
    void workspace
  }

  test('a Workspace-created Session registers its project and is not offered again', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    const owner = 'session-root'
    const caller = 'session-caller'
    built.addSession(owner, root)
    built.addSession(caller, root)
    await call(built, 'workspace_create', { workspace: 'feat-moved', repos: [{ name: 'taichu-info' }] }, root)
    const workspaceDir = await canonicalPath(join(root, 'feat-moved'))
    // Legacy state: the ledger owns the Workspace, the header still names the root.
    await bind(built, root, owner, 'feat-moved', join(root, 'feat-moved', 'taichu-info'))
    built.addSession(owner, root)

    const legacy = await legacyReport(built, root, caller)
    const row = legacy.value.bindings.find(entry => entry.workspace === 'feat-moved')
    assert.ok(row !== undefined)
    assert.equal(row.needsMigration, true)
    // An un-migrated owner cannot be attached, so no project is registered for it.
    assert.equal(built.projects().some(project => project.path === workspaceDir), false)

    // The replacement Session lives in the Workspace and names its parent.
    built.addSession('session-moved', workspaceDir, owner)
    await bind(built, root, 'session-moved', 'feat-moved', join(root, 'feat-moved', 'taichu-info'), true)
    const migrated = await legacyReport(built, root, caller)
    const migratedRow = migrated.value.bindings.find(entry => entry.workspace === 'feat-moved')
    assert.equal(migratedRow?.owner, 'session-moved')
    assert.equal(migratedRow?.needsMigration, false)
    assert.equal(migratedRow?.ownerTitle.trim() === '', false)
    const project = built.projects().find(candidate => candidate.path === workspaceDir)
    assert.ok(project !== undefined)
    assert.deepEqual(project.sessionIds, ['session-moved'])
    // The ledger recorded no link for this replacement; the parent header supplies it.
    const offer = migrated.value.superseded.find(entry => entry.sessionId === owner)
    assert.ok(offer !== undefined)
    assert.equal(offer.supersededBy, 'session-moved')
    assert.equal(offer.workspace, 'feat-moved')
    assert.equal(offer.targetTitle.trim() === '', false)
  })

  test('reports the DSH project Sessions behind each Workspace directory', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    const caller = 'session-caller'
    built.addSession(caller, root)
    await call(built, 'workspace_create', { workspace: 'feat-project', repos: [{ name: 'taichu-info' }] }, root)
    const workspaceDir = await canonicalPath(join(root, 'feat-project'))
    // The directory is a DSH project holding exactly one Session of its own.
    built.addPersistedSession('session-native', workspaceDir)
    const created = (built.ctx as unknown as { get: (name: string) => unknown }).get('workspaceRegistry') as
      | { create: (directory: string, title?: string) => Promise<{ id: string, sessionIds: string[], attachSession?: (id: string) => Promise<void> }> }
      | undefined
    assert.ok(created !== undefined)
    const project = await created.create(workspaceDir)
    await project.attachSession?.('session-native')

    const res = fakeResponse()
    await handlePanelRequest(
      built.ctx,
      normalizeConfig({}),
      fakeRequest('GET', `/workspace/api/workspaces?sessionId=${caller}`),
      res.res,
    )
    const body = JSON.parse(res.read()) as {
      ok: boolean
      value?: { workspaces: Array<{ name: string, projectSessions?: string[] }> }
    }
    assert.equal(body.ok, true)
    const row = body.value?.workspaces.find(entry => entry.name === 'feat-project')
    assert.deepEqual(row?.projectSessions, ['session-native'])
  })

  test('offers migration for a stored owner, and replaces it without history', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    const caller = 'session-caller'
    built.addSession(caller, root)
    await call(built, 'workspace_create', { workspace: 'feat-idle', repos: [{ name: 'taichu-info' }] }, root)
    // The owner is only stored: not running, so its history cannot be read.
    built.addPersistedSession('session-idle', root)
    await bindInLedger(root, 'feat-idle', 'session-idle', { source: 'bind' })

    const report = await legacyReport(built, root, caller)
    const row = report.value.bindings.find(entry => entry.workspace === 'feat-idle') as
      | { owner: string, needsMigration: boolean, ownerLive?: boolean, running: boolean }
      | undefined
    assert.ok(row !== undefined)
    assert.equal(row.needsMigration, true)
    assert.equal(row.ownerLive, false)
    assert.equal(row.running, false)

    built.enableSessionController()
    const res = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      normalizeConfig({}),
      {},
      fakeRequest('POST', `/workspace/settings-api/migrate-session?sessionId=${caller}`, { workspace: 'feat-idle', turns: 3 }),
      res.res,
    )
    const body = JSON.parse(res.read()) as { ok: boolean, error?: string, value?: { sessionId: string, turns: number } }
    assert.equal(body.ok, true, body.error ?? '')
    assert.equal(body.value?.turns, 0)
    // The replacement owns the Workspace now, and the old Session is superseded.
    const bindings = await bindingsOf(root)
    assert.equal(bindings['feat-idle']?.owner, body.value?.sessionId)
    const after = await legacyReport(built, root, caller)
    assert.equal(after.value.bindings.find(entry => entry.workspace === 'feat-idle')?.needsMigration, false)
    assert.equal(after.value.superseded.find(entry => entry.sessionId === 'session-idle')?.supersededBy, body.value?.sessionId)
  })

  test('answers the management tab when no Session is on screen', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-mgmt', repos: [{ name: 'taichu-info' }] }, root)

    const res = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      normalizeConfig({}),
      {},
      fakeRequest('GET', '/workspace/settings-api/legacy-bindings'),
      res.res,
    )
    const body = JSON.parse(res.read()) as { ok: boolean, error?: string, value?: { bindings: unknown[] } }
    assert.equal(body.ok, true, body.error ?? '')
    assert.equal(Array.isArray(body.value?.bindings), true)

    // The same request backs the management tab's Workspace list.
    const list = fakeResponse()
    await handlePanelRequest(
      built.ctx,
      normalizeConfig({}),
      fakeRequest('GET', '/workspace/api/workspaces'),
      list.res,
    )
    const listing = JSON.parse(list.read()) as { ok: boolean, error?: string, value?: { root: string } }
    assert.equal(listing.ok, true, listing.error ?? '')
    assert.equal(listing.value?.root, await canonicalPath(root))
  })

  test('hands ownership to the Session that is actually working in the directory', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    const caller = 'session-caller'
    built.addSession(caller, root)
    await call(built, 'workspace_create', { workspace: 'feat-reconcile', repos: [{ name: 'taichu-info' }] }, root)
    const workspaceDir = await canonicalPath(join(root, 'feat-reconcile'))
    // The ledger names an old Session that was bound into the directory; the
    // Workspace also has a Session created there.
    built.addSession('session-old', root)
    built.setLiveCwd('session-old', workspaceDir)
    built.addSession('session-new', workspaceDir)
    await bindInLedger(root, 'feat-reconcile', 'session-old', { source: 'bind' })

    const report = await legacyReport(built, root, caller)
    assert.equal(report.ok, true)
    const bindings = await bindingsOf(root)
    assert.equal(bindings['feat-reconcile']?.owner, 'session-new')
    // The re-bound owner is the one the row reports, and it needs no migration.
    const row = report.value.bindings.find(entry => entry.workspace === 'feat-reconcile')
    assert.equal(row?.owner, 'session-new')
    assert.equal(row?.needsMigration, false)
  })

  test('keeps offering migration while the Workspace Session is only stored', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    const owner = 'session-root'
    const caller = 'session-caller'
    built.addSession(owner, root)
    built.addSession(caller, root)
    await call(built, 'workspace_create', { workspace: 'feat-settled', repos: [{ name: 'taichu-info' }] }, root)
    const workspaceDir = await canonicalPath(join(root, 'feat-settled'))
    await bind(built, root, owner, 'feat-settled', join(root, 'feat-settled', 'taichu-info'))
    built.addSession(owner, root)

    const before = await legacyReport(built, root, caller)
    assert.equal(before.value.bindings.find(row => row.workspace === 'feat-settled')?.needsMigration, true)

    // A Session created there but not running cannot serve the Workspace: the
    // owner keeps it and the offer stays, or nothing would ever fix the grouping.
    built.addPersistedSession('session-native', workspaceDir)
    const after = await legacyReport(built, root, caller)
    const row = after.value.bindings.find(entry => entry.workspace === 'feat-settled')
    assert.equal(row?.needsMigration, true)
    assert.equal(row?.owner, owner)
  })

  test('recovers the link when the replacement is only stored, not live', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    const caller = 'session-caller'
    built.addSession(caller, root)
    await call(built, 'workspace_create', { workspace: 'feat-stored', repos: [{ name: 'taichu-info' }] }, root)
    const workspaceDir = await canonicalPath(join(root, 'feat-stored'))
    // The replacement was created by an older version: it carries the parent in
    // its stored header, the ledger still names it as the owner, and nothing
    // recorded that the old Session was superseded.
    built.addPersistedSession('session-replacement', workspaceDir, caller)
    await bindInLedger(root, 'feat-stored', 'session-replacement', { source: 'create' })

    const report = await legacyReport(built, root, caller)
    // A stored owner still gets a row: it is reported, just without history to lend.
    const stored = report.value.bindings.find(entry => entry.workspace === 'feat-stored') as
      | { owner: string, needsMigration: boolean, ownerLive?: boolean }
      | undefined
    assert.equal(stored?.owner, 'session-replacement')
    assert.equal(stored?.needsMigration, false)
    assert.equal(stored?.ownerLive, false)
    // Its project is what makes it visible in the sidebar.
    const project = built.projects().find(candidate => candidate.path === workspaceDir)
    assert.ok(project !== undefined)
    assert.deepEqual(project.sessionIds, ['session-replacement'])
    const offer = report.value.superseded.find(entry => entry.sessionId === caller)
    assert.ok(offer !== undefined)
    assert.equal(offer.supersededBy, 'session-replacement')
    assert.equal(offer.workspace, 'feat-stored')
  })

  test('records a model selection for an owner a migration left unselected', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    const caller = 'session-caller'
    built.addSession(caller, root)
    await call(built, 'workspace_create', { workspace: 'feat-route', repos: [{ name: 'taichu-info' }] }, root)
    const workspaceDir = await canonicalPath(join(root, 'feat-route'))
    built.addSession('session-unselected', workspaceDir, caller)
    built.addUnselectedSession('session-unselected')
    await bindInLedger(root, 'feat-route', 'session-unselected', { source: 'create' })

    const report = await legacyReport(built, root, caller) as {
      ok: boolean
      value: { repaired?: string[] }
    }
    assert.deepEqual(report.value.repaired, ['session-unselected'])
    const events = built.appended('session-unselected')
    assert.deepEqual(events.map(row => row.type), ['model/selection'])
    assert.deepEqual(events[0]?.data, { provider: 'deepseek', model: 'deepseek-chat' })

    // A second load is a no-op: the recorded selection stands.
    const again = await legacyReport(built, root, caller) as { value: { repaired?: string[] } }
    assert.deepEqual(again.value.repaired, [])
    assert.equal(built.appended('session-unselected').length, 1)
  })

  test('creates the replacement through the Host session controller', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    const owner = 'session-legacy'
    const caller = 'session-caller'
    built.addSession(owner, root)
    built.addSession(caller, root)
    await call(built, 'workspace_create', { workspace: 'feat-native-migrate', repos: [{ name: 'taichu-info' }] }, root)
    await bind(built, root, owner, 'feat-native-migrate', join(root, 'feat-native-migrate', 'taichu-info'))
    built.addSession(owner, root)
    built.enableSessionController()

    const res = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      normalizeConfig({}),
      {},
      fakeRequest('POST', `/workspace/settings-api/migrate-session?sessionId=${caller}`, { workspace: 'feat-native-migrate', turns: 2 }),
      res.res,
    )
    const body = JSON.parse(res.read()) as { ok: boolean, error?: string, value?: { sessionId: string, previous: string } }
    assert.equal(body.ok, true, body.error ?? '')
    assert.match(body.value?.sessionId ?? '', /^session-controller-/u)
    const workspaceDir = await canonicalPath(join(root, 'feat-native-migrate'))
    const project = built.projects().find(row => row.path === workspaceDir)
    assert.ok(project !== undefined)
    assert.deepEqual(project.sessionIds, [body.value?.sessionId])
    const report = await legacyReport(built, root, caller)
    const offer = report.value.superseded.find(entry => entry.sessionId === owner)
    assert.equal(offer?.supersededBy, body.value?.sessionId)
  })

  test('titles the replacement through the Host title service when mounted', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    const owner = 'session-legacy'
    const caller = 'session-caller'
    built.addSession(owner, root)
    built.addSession(caller, root)
    await call(built, 'workspace_create', { workspace: 'feat-titled', repos: [{ name: 'taichu-info' }] }, root)
    await bind(built, root, owner, 'feat-titled', join(root, 'feat-titled', 'taichu-info'))
    built.addSession(owner, root)
    built.enableSessionController()
    built.enableSessionTitle()

    const res = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      normalizeConfig({}),
      {},
      fakeRequest('POST', `/workspace/settings-api/migrate-session?sessionId=${caller}`, { workspace: 'feat-titled', turns: 1 }),
      res.res,
    )
    const body = JSON.parse(res.read()) as { ok: boolean, error?: string, value?: { sessionId: string } }
    assert.equal(body.ok, true, body.error ?? '')
    const accepted = built.renamedTitles()
    assert.equal(accepted.length, 1)
    assert.equal(accepted[0]?.sessionId, body.value?.sessionId)
    assert.match(accepted[0]?.title ?? '', /迁移/u)
    // The service owns the event; the plugin must not append one of its own.
    assert.equal(built.appended(body.value?.sessionId ?? '').some(row => row.type === 'session/title'), false)
  })

  test('migrating records the new title and supersedes the old Session', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    const owner = 'session-legacy'
    const caller = 'session-caller'
    built.addSession(owner, root)
    built.addSession(caller, root)
    await call(built, 'workspace_create', { workspace: 'feat-legacy', repos: [{ name: 'taichu-info' }] }, root)
    await bind(built, root, owner, 'feat-legacy', join(root, 'feat-legacy', 'taichu-info'))
    built.addSession(owner, root)

    const service = (built.ctx as unknown as { agents?: Record<string, unknown> }).agents as
      | { create?: (options: { sessionId: string, meta?: { cwd?: string }, agentOptions?: { provider?: string, model?: string } }) => Promise<unknown> }
      | undefined
    assert.ok(service !== undefined)
    const created: Array<{ sessionId: string, cwd: string, agentOptions?: { provider?: string, model?: string } }> = []
    service.create = async options => {
      created.push({ sessionId: options.sessionId, cwd: options.meta?.cwd ?? root, agentOptions: options.agentOptions })
      built.addSession(options.sessionId, options.meta?.cwd ?? root, owner)
      return { agent: { id: options.sessionId } }
    }

    const res = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      normalizeConfig({}),
      {},
      fakeRequest('POST', `/workspace/settings-api/migrate-session?sessionId=${caller}`, { workspace: 'feat-legacy', turns: 2 }),
      res.res,
    )
    const migrated = JSON.parse(res.read()) as { ok: boolean, value?: { sessionId: string, previous: string } }
    assert.equal(migrated.ok, true, res.read())
    assert.equal(migrated.value?.previous, owner)

    const report = await legacyReport(built, root, caller)
    const row = report.value.bindings.find(entry => entry.workspace === 'feat-legacy')
    assert.equal(row?.owner, migrated.value?.sessionId)
    assert.equal(row?.needsMigration, false)
    const offer = report.value.superseded.find(entry => entry.sessionId === owner)
    assert.ok(offer !== undefined)
    assert.equal(offer.supersededBy, migrated.value?.sessionId)
    assert.equal(offer.targetTitle.trim() === '', false)
    assert.equal(offer.workspace, 'feat-legacy')
    // The replacement keeps the sandbox and approval the user had chosen.
    const events = built.appended(migrated.value?.sessionId ?? '')
    assert.deepEqual(events.map(row => row.type).filter(type => type !== 'session/title' && type !== 'agent/inbox/spliced'), ['sandbox/mode', 'approval/policy'])
    assert.deepEqual(events.find(row => row.type === 'sandbox/mode')?.data, { mode: 'danger-full-access' })
    assert.deepEqual(events.find(row => row.type === 'approval/policy')?.data, { policy: 'never' })
    // A title without `messageSeqs` and a `source` fails the stored-log format
    // check, which locks the whole Session out of the history view.
    const titleEvent = events.find(row => row.type === 'session/title')?.data as
      | { title?: string, messageSeqs?: unknown, source?: unknown }
      | undefined
    assert.deepEqual(titleEvent?.messageSeqs, [])
    assert.deepEqual(titleEvent?.source, { kind: 'user' })
    // The digest must not be a surface message: before the first turn exists it
    // would become surface node 0, and the stored log only admits the system
    // prompt there ("system/message requires a protected first surface head"),
    // so the whole history would stop opening. Pending Inbox input is delivered
    // after the system prompt by the first turn instead.
    assert.equal(events.some(row => row.type === 'user/message'), false)
    const queued = events.find(row => row.type === 'agent/inbox/spliced')?.data as
      | { target?: string, start?: number, inserted?: Array<{ id?: string, role?: string, source?: unknown, content?: unknown }> }
      | undefined
    assert.equal(queued?.target, 'next-step')
    assert.equal(queued?.start, 0)
    const digestMessage = queued?.inserted?.[0]
    assert.equal(typeof digestMessage?.id, 'string')
    assert.notEqual(digestMessage?.id, '')
    assert.equal(digestMessage?.role, 'user')
    assert.deepEqual(digestMessage?.source, { kind: 'user' })
    assert.equal(Array.isArray(digestMessage?.content), true)
    // Without a route the Agent's first turn fails with "has no provider/model".
    assert.deepEqual(created[0]?.agentOptions, { provider: 'deepseek', model: 'deepseek-chat' })
  })
})

describe('new Session in a Workspace', () => {
  test('creates a Session whose directory is the Workspace', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    const caller = 'session-caller'
    built.addSession(caller, root)
    await call(built, 'workspace_create', { workspace: 'feat-newsession', repos: [{ name: 'taichu-info' }] }, root)

    const created: Array<{ sessionId: string, cwd: string }> = []
    const service = (built.ctx as unknown as { agents?: Record<string, unknown> }).agents as
      | { create?: (options: { sessionId: string, meta?: { cwd?: string } }) => Promise<unknown> }
      | undefined
    if (service !== undefined) {
      service.create = async (options) => {
        created.push({ sessionId: options.sessionId, cwd: options.meta?.cwd ?? '' })
        return { agent: { id: options.sessionId } }
      }
    }
    const settings = normalizeConfig({})

    const res = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      settings,
      {},
      fakeRequest('POST', `/workspace/settings-api/new-session?sessionId=${caller}`, { workspace: 'feat-newsession' }),
      res.res,
    )
    const body = JSON.parse(res.read()) as { ok: boolean, value?: { sessionId: string, cwd: string } }
    assert.equal(body.ok, true, res.read())
    const expected = await canonicalPath(join(root, 'feat-newsession'))
    assert.equal(body.value?.cwd, expected)
    assert.match(body.value?.sessionId ?? '', /^session-/u)
    assert.deepEqual(created.map(row => row.cwd), [expected])
  })

  test('reuses the Workspace blank instead of minting another', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    const caller = 'session-caller'
    built.addSession(caller, root)
    await call(built, 'workspace_create', { workspace: 'feat-blank', repos: [{ name: 'taichu-info' }] }, root)
    const workspaceDir = await canonicalPath(join(root, 'feat-blank'))
    built.enableSessionController()
    // A conversation-less Session an earlier click left in the Workspace.
    built.addPersistedSession('session-blank-1', workspaceDir)
    const cache = join(process.env.DSH_HOME ?? '', 'storages', 'session_projcache', 'sessions')
    await mkdir(cache, { recursive: true })
    await writeFile(join(cache, 'session-blank-1.json'), JSON.stringify({
      record: {
        rows: {
          workingDirectory: { ver: 1, seq: 1, val: workspaceDir },
          sessionListMetadata: { ver: 1, seq: 1, val: { blank: true, lastPromptAt: null } },
        },
      },
    }), 'utf8')
    invalidateSessionProjections()

    const res = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      normalizeConfig({}),
      {},
      fakeRequest('POST', `/workspace/settings-api/new-session?sessionId=${caller}`, { workspace: 'feat-blank' }),
      res.res,
    )
    const body = JSON.parse(res.read()) as { ok: boolean, error?: string, value?: { sessionId: string } }
    assert.equal(body.ok, true, body.error ?? '')
    assert.equal(body.value?.sessionId, 'session-blank-1')
    assert.equal(built.controllerCalls()[0]?.sessionId, 'session-blank-1')
  })

  test('creates through the Host session controller when it is mounted', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    const caller = 'session-caller'
    built.addSession(caller, root)
    await call(built, 'workspace_create', { workspace: 'feat-native', repos: [{ name: 'taichu-info' }] }, root)
    built.enableSessionController()
    // The manual path must not run while the Host path works.
    const manual: string[] = []
    const service = (built.ctx as unknown as { agents?: Record<string, unknown> }).agents as
      | { create?: (options: { sessionId: string }) => Promise<unknown> }
      | undefined
    if (service !== undefined) {
      service.create = async options => { manual.push(options.sessionId); return { agent: { id: options.sessionId } } }
    }

    const res = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      normalizeConfig({}),
      {},
      fakeRequest('POST', `/workspace/settings-api/new-session?sessionId=${caller}`, { workspace: 'feat-native' }),
      res.res,
    )
    const body = JSON.parse(res.read()) as { ok: boolean, error?: string, value?: { sessionId: string, cwd: string } }
    assert.equal(body.ok, true, body.error ?? '')
    assert.deepEqual(manual, [])
    const workspaceDir = await canonicalPath(join(root, 'feat-native'))
    assert.equal(body.value?.cwd, workspaceDir)
    const project = built.projects().find(row => row.path === workspaceDir)
    assert.ok(project !== undefined)
    // The controller places the Session itself: no attach call of ours.
    assert.equal(built.controllerCalls().length, 1)
    assert.equal(built.controllerCalls()[0]?.workspaceId, project.id)
    assert.deepEqual(project.sessionIds, [body.value?.sessionId])
  })

  test('refuses to create a Session over another Session binding without takeover', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    const owner = 'session-owner'
    const caller = 'session-caller'
    built.addSession(owner, root)
    built.addSession(caller, root)
    await call(built, 'workspace_create', { workspace: 'feat-owned', repos: [{ name: 'taichu-info' }] }, root)
    // Bind the Workspace to the owner Session.
    await handleSettingsRequest(
      built.ctx,
      normalizeConfig({}),
      {},
      fakeRequest('POST', `/workspace/settings-api/bind?sessionId=${owner}`, {
        path: join(root, 'feat-owned', 'taichu-info'),
      }),
      fakeResponse().res,
    )
    const service = (built.ctx as unknown as { agents?: Record<string, unknown> }).agents as
      | { create?: (options: { sessionId: string }) => Promise<unknown> }
      | undefined
    if (service !== undefined) service.create = async (options) => ({ agent: { id: options.sessionId } })

    const blocked = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      normalizeConfig({}),
      {},
      fakeRequest('POST', `/workspace/settings-api/new-session?sessionId=${caller}`, { workspace: 'feat-owned' }),
      blocked.res,
    )
    const failed = JSON.parse(blocked.read()) as { ok: boolean, error?: string }
    assert.equal(failed.ok, false)
    assert.match(failed.error ?? '', /已绑定/u)
  })
})

describe('working-directory switching guard', () => {
  test('refuses a switch while a turn is open, and allows it with force', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    const sessionId = 'session-guard'
    built.addSession(sessionId, root)
    await call(built, 'workspace_create', { workspace: 'feat-guard', repos: [{ name: 'taichu-info' }] }, root)
    const settings = normalizeConfig({})
    const openTurn = { snapshot: () => ({ values: { turnBoundary: { openTurnStartSeq: 12 } } }) }
    const boundCtx = built.ctx as unknown as { get?: (name: string) => unknown }
    const originalGet = boundCtx.get
    boundCtx.get = (name: string) => (name === 'sessionProjections' ? openTurn : originalGet?.(name))

    const blocked = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      settings,
      {},
      fakeRequest('POST', `/workspace/settings-api/bind?sessionId=${sessionId}`, {
        path: join(root, 'feat-guard', 'taichu-info'),
      }),
      blocked.res,
    )
    assert.match(blocked.read(), /正在执行任务/u)

    const forced = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      settings,
      {},
      fakeRequest('POST', `/workspace/settings-api/bind?sessionId=${sessionId}`, {
        path: join(root, 'feat-guard', 'taichu-info'),
        force: true,
      }),
      forced.res,
    )
    assert.equal((JSON.parse(forced.read()) as { ok: boolean }).ok, true)
  })
})

describe('pull request retry behaviour', () => {
  const repository = { host: 'gitee.com', owner: 'acme', repo: 'taichu-info' }
  const pull = {
    number: 7,
    title: 'fix',
    state: 'open',
    head: { ref: 'feat/x' },
    base: { ref: 'master' },
    html_url: 'https://gitee.com/acme/taichu-info/pulls/7',
    updated_at: '2026-01-01T00:00:00Z',
  }

  test('retries once after a gateway error', { timeout: 20_000 }, async () => {
    let calls = 0
    const result = await listBranchPulls({
      repository: { host: 'gitee.com', owner: 'acme', repo: 'taichu-info' },
      branch: 'feat/x',
      token: 't',
      fetchImpl: async () => {
        calls += 1
        if (calls === 1) return { ok: false, status: 502, json: async () => ({}) }
        return { ok: true, status: 200, json: async () => [pull] }
      },
    })
    assert.equal(calls, 2)
    assert.equal(result.pulls.length, 1)
    assert.equal(result.pulls[0]?.number, 7)
    assert.equal(result.pulls[0]?.base, 'master')
  })

  test('reports rate limiting with a readable message', { timeout: 20_000 }, async () => {
    const result = await listBranchPulls({
      repository: { host: 'gitee.com', owner: 'acme', repo: 'taichu-info' },
      branch: 'feat/x',
      token: 't',
      fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({}) }),
    })
    assert.match(result.error ?? '', /限流/u)
    assert.equal(result.pulls.length, 0)
  })
})

describe('branch history and working-tree changes', () => {
  test('lists commits and the staged, unstaged, and untracked groups', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const repo = await initRepo(join(root, 'taichu-info'))
    await run('git', ['branch', '-M', 'main'], { cwd: repo })
    await writeFile(join(repo, 'base.txt'), 'base\n', 'utf8')
    await run('git', ['add', '.'], { cwd: repo })
    await run('git', ['commit', '-qm', 'base commit'], { cwd: repo })
    const settings = normalizeConfig({})

    await writeFile(join(repo, 'staged.txt'), 'staged\n', 'utf8')
    await run('git', ['add', 'staged.txt'], { cwd: repo })
    await writeFile(join(repo, 'base.txt'), 'changed\n', 'utf8')
    await writeFile(join(repo, 'untracked.txt'), 'hello\nworld\n', 'utf8')

    const page = await listHistory(repo, settings, {})
    assert.equal(page.branch, 'main')
    assert.ok(page.commits.length >= 1)
    assert.equal(page.commits[0]?.subject, 'base commit')
    assert.ok(page.commits[0]?.author !== '')
    const byGroup = (group: string): string[] => page.changes.filter(file => file.group === group).map(file => file.path).sort()
    assert.deepEqual(byGroup('staged'), ['staged.txt'])
    assert.deepEqual(byGroup('unstaged'), ['base.txt'])
    assert.deepEqual(byGroup('untracked'), ['untracked.txt'])

    const files = await commitFiles(repo, settings, page.commits[0]!.sha)
    assert.deepEqual(files.map(file => file.path), ['base.txt'])
    const filePatch = await commitPatch(repo, settings, page.commits[0]!.sha, undefined, 'base.txt')
    assert.match(filePatch.patch, /\+base/u)
    // The patch starts at the file diff, without a commit/author header.
    assert.match(filePatch.patch, /^diff --git/u)
    assert.doesNotMatch(filePatch.patch, /^commit /mu)
    assert.doesNotMatch(filePatch.patch, /^Author: /mu)

    const staged = await worktreePatch(repo, settings, 'staged', 'staged.txt')
    assert.match(staged.patch, /\+staged/u)
    const unstaged = await worktreePatch(repo, settings, 'unstaged', 'base.txt')
    assert.match(unstaged.patch, /-base/u)
    const untracked = await worktreePatch(repo, settings, 'untracked', 'untracked.txt')
    assert.match(untracked.patch, /new file mode/u)
    assert.match(untracked.patch, /\+hello/u)
  })
})

describe('local PR diff', () => {
  test('lists files between the PR target and source branches from local refs', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const repo = await initRepo(join(root, 'taichu-info'))
    await run('git', ['branch', '-M', 'main'], { cwd: repo })
    await writeFile(join(repo, 'app.ts'), 'export const a = 1\n', 'utf8')
    await run('git', ['add', '.'], { cwd: repo })
    await run('git', ['commit', '-qm', 'base'], { cwd: repo })
    await run('git', ['checkout', '-qb', 'feat/pr'], { cwd: repo })
    await writeFile(join(repo, 'app.ts'), 'export const a = 2\n', 'utf8')
    await writeFile(join(repo, 'new.txt'), 'hello\n', 'utf8')
    await run('git', ['add', '.'], { cwd: repo })
    await run('git', ['commit', '-qm', 'feature'], { cwd: repo })
    const settings = normalizeConfig({})

    const summary = await listPrFiles(repo, settings, repo, 'taichu-info', 'main', 'feat/pr')
    assert.equal(summary.baseRef, 'main')
    assert.equal(summary.headRef, 'feat/pr')
    assert.deepEqual(summary.files.map(file => file.path), ['app.ts', 'new.txt'])
    assert.deepEqual(summary.files.map(file => [file.added, file.deleted]), [[1, 1], [1, 0]])

    const patch = await prFilePatch(repo, settings, summary.baseRef, summary.headRef, 'app.ts')
    assert.match(patch.patch, /-export const a = 1/u)
    assert.match(patch.patch, /\+export const a = 2/u)

    // A missing explicit target is an error rather than a silent wrong baseline.
    await assert.rejects(
      listPrFiles(repo, settings, repo, 'taichu-info', 'does-not-exist', 'feat/pr'),
      /本地没有目标分支/u,
    )
    await assert.rejects(
      listPrFiles(repo, settings, repo, 'taichu-info', 'main', 'missing-branch'),
      /本地没有源分支/u,
    )
    // Without any PR metadata the configured integration branch supplies the base.
    const fallback = await listPrFiles(repo, settings, repo, 'taichu-info', '', 'feat/pr')
    assert.equal(fallback.baseRef, 'main')

    // A merged PR loses its three-dot range; the merge commit restores the files.
    await run('git', ['checkout', '-q', 'main'], { cwd: repo })
    await run('git', ['merge', '-q', '--no-ff', 'feat/pr', '-m', 'Merge PR #7'], { cwd: repo })
    const merged = await listPrFiles(repo, settings, repo, 'taichu-info', 'main', 'feat/pr', undefined, { state: 'merged', number: 7 })
    assert.deepEqual(merged.files.map(file => file.path), ['app.ts', 'new.txt'])
    assert.match(merged.note ?? '', /已合入/u)
  })
})

describe('pull query scope', () => {
  test('session scope only queries the bound Workspace', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const repoA = await initRepo(join(root, 'taichu-info'))
    const repoB = await initRepo(join(root, 'taichu-web'))
    await run('git', ['remote', 'add', 'origin', 'git@gitee.com:acme/taichu-info.git'], { cwd: repoA })
    await run('git', ['remote', 'add', 'origin', 'git@gitee.com:acme/taichu-web.git'], { cwd: repoB })
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-a', repos: [{ name: 'taichu-info' }], fetch: false }, root)
    await call(built, 'workspace_create', { workspace: 'feat-b', repos: [{ name: 'taichu-web' }], fetch: false }, root)
    await storeToken(built.ctx, 'gitee.com', 'gitee_test', ['gitee.com'], ['github.com'])

    let calls = 0
    const fetchImpl = async () => {
      calls += 1
      return {
        ok: true,
        status: 200,
        async json() {
          return [{ number: 1, title: 'pr', state: 'open', head: { ref: 'feat/a' }, html_url: '', updated_at: '' }]
        },
      }
    }
    const scoped = await collectPulls(built.ctx, normalizeConfig({}), {
      root,
      refresh: true,
      fetchImpl: fetchImpl as never,
      scope: 'session',
      onlyFeature: 'feat-a',
    })
    assert.deepEqual(scoped.workspaces.map(workspace => workspace.workspace), ['feat-a'])
    assert.equal(calls, 1)

    const project = await collectPulls(built.ctx, normalizeConfig({}), {
      root,
      refresh: true,
      fetchImpl: fetchImpl as never,
      scope: 'project',
    })
    assert.deepEqual(project.workspaces.map(workspace => workspace.workspace).sort(), ['feat-a', 'feat-b'])
    assert.equal(calls, 3)
  })
})

describe('bindings cache migration', () => {
  test('normalizes old entries and drops vanished projects', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-a', repos: [{ name: 'taichu-info' }] }, root)

    const cache = await mkdtemp(join(tmpdir(), 'feature-workbench-migrate-'))
    temporary.push(cache)
    process.env.DSH_WORKBENCH_HOME = cache
    try {
      const workspaceDir = await canonicalPath(join(root, 'feat-a'))
      const legacy = {
        version: 1,
        sessions: {
          'session-live': {
            projectRoot: root,
            updatedAt: '2026-01-01T00:00:00.000Z',
            entries: [
              { path: join(workspaceDir, 'taichu-info'), workspace: 'feat-a', slot: 'taichu-info', branch: 'feat/a', lastUsedAt: '2026-01-02T00:00:00.000Z' },
              { path: workspaceDir, workspace: 'feat-a', slot: '', branch: '', lastUsedAt: '2026-01-01T00:00:00.000Z' },
              { path: join(root, 'feat-gone'), workspace: 'feat-gone', slot: '', branch: '', lastUsedAt: '2025-01-01T00:00:00.000Z' },
            ],
          },
          'session-stale': {
            projectRoot: '/tmp/does-not-exist-feature-workbench',
            updatedAt: '2026-01-01T00:00:00.000Z',
            entries: [{ path: '/tmp/does-not-exist-feature-workbench/feat-x', workspace: 'feat-x', slot: '', branch: '', lastUsedAt: '' }],
          },
        },
      }
      await writeFile(bindingsFile(), JSON.stringify(legacy, null, 2), 'utf8')
      const stats = await migrateBindings()
      assert.equal(stats.sessions, 1)
      assert.equal(stats.entries, 1)
      assert.ok(stats.dropped >= 2)

      const entries = await listRemembered('session-live', root)
      assert.deepEqual(entries.map(entry => [entry.workspace, entry.slot, entry.path]), [['feat-a', '', workspaceDir]])
      assert.deepEqual(await listRemembered('session-stale', root), [])
    } finally {
      process.env.DSH_WORKBENCH_HOME = SUITE_CACHE
    }
  })
})

describe('github pull requests', () => {
  test('summarizes a GitHub pull and marks merged ones', () => {
    const open = summarizeGithubPull({
      number: 12,
      title: 'feat: work',
      state: 'open',
      merged_at: null,
      html_url: 'https://github.com/o/r/pull/12',
      updated_at: '2026-01-02T00:00:00Z',
      head: { ref: 'feat/work' },
    }, 'feat/work')
    assert.equal(open?.state, 'open')
    assert.equal(open?.number, 12)

    const merged = summarizeGithubPull({
      number: 13,
      title: 'feat: merged',
      state: 'closed',
      merged_at: '2026-01-03T00:00:00Z',
      html_url: 'https://github.com/o/r/pull/13',
      updated_at: '2026-01-03T00:00:00Z',
      head: { ref: 'feat/work' },
    }, 'feat/work')
    assert.equal(merged?.state, 'merged')

    assert.equal(summarizeGithubPull({ number: 14, head: { ref: 'other' } }, 'feat/work'), undefined)
  })

  test('queries api.github.com with a bearer token', async () => {
    const calls: Array<{ url: string, headers: Record<string, string> }> = []
    const fetchImpl = async (url: string, init: { headers: Record<string, string> }) => {
      calls.push({ url, headers: init.headers })
      return {
        ok: true,
        status: 200,
        async json() {
          return [{
            number: 7,
            title: 'feat: github',
            state: 'open',
            merged_at: null,
            html_url: 'https://github.com/acme/taichu-web/pull/7',
            updated_at: '2026-01-02T00:00:00Z',
            head: { ref: 'feat/github' },
          }]
        },
      }
    }
    const result = await listGithubPulls({
      repository: { host: 'github.com', owner: 'acme', repo: 'taichu-web' },
      branch: 'feat/github',
      token: 'ghp_test',
      fetchImpl: fetchImpl as never,
    })
    assert.equal(result.error, undefined)
    assert.deepEqual(result.pulls.map(pull => pull.number), [7])
    assert.match(calls[0].url, /^https:\/\/api\.github\.com\/repos\/acme\/taichu-web\/pulls/u)
    assert.equal(calls[0].headers.authorization, 'Bearer ghp_test')
    assert.equal(githubApiBase('github.com'), 'https://api.github.com')
    assert.equal(githubTokenRef('github.com'), 'GITHUB_TOKEN')
  })

  test('collects GitHub pulls when a github token is configured', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const repo = await initRepo(join(root, 'taichu-web'))
    await run('git', ['remote', 'add', 'origin', 'git@github.com:acme/taichu-web.git'], { cwd: repo })
    await run('git', ['branch', '-M', 'main'], { cwd: repo })
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-gh', repos: [{ name: 'taichu-web' }], fetch: false }, root)
    await storeToken(built.ctx, 'github.com', 'ghp_test', ['gitee.com'], ['github.com'])

    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      async json() {
        return [{
          number: 9,
          title: 'feat: github work',
          state: 'open',
          merged_at: null,
          html_url: 'https://github.com/acme/taichu-web/pull/9',
          updated_at: '2026-01-02T00:00:00Z',
          head: { ref: 'feat/gh' },
        }]
      },
    })
    const pulls = await collectPulls(built.ctx, normalizeConfig({}), {
      root,
      refresh: true,
      fetchImpl: fetchImpl as never,
    })
    const row = pulls.workspaces.flatMap(workspace => workspace.repos).find(entry => entry.repo === 'taichu-web')
    assert.ok(row !== undefined)
    assert.equal(row.host, 'github.com')
    assert.deepEqual(row.pulls.map(pull => pull.number), [9])
    assert.equal(pulls.tokenConfigured, true)
  })
})

describe('session log titles', () => {
  test('reads the newest session/title event from the log', { timeout: 60_000 }, async () => {
    const home = await mkdtemp(join(tmpdir(), 'feature-workbench-dshhome-'))
    temporary.push(home)
    const projectDir = join(home, 'sessions', '--project--')
    const sessionId = `session-${Date.now()}`
    const sessionDir = join(projectDir, sessionId)
    await mkdir(sessionDir, { recursive: true })
    const events = [
      { type: 'session/title', seq: 1, data: { title: '旧标题' } },
      { type: 'assistant/message', seq: 2, data: {} },
      { type: 'session/title', seq: 3, data: { title: '最新标题' } },
    ].map(event => JSON.stringify(event)).join('\n')
    await writeFile(join(sessionDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(`${events}\n`, 'utf8')))
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      assert.equal(await titleFromSessionLog(sessionId), '最新标题')
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  })
})

describe('multi-frame session logs', () => {
  test('reads titles appended in a later zstd frame', { timeout: 60_000 }, async () => {
    const home = await mkdtemp(join(tmpdir(), 'feature-workbench-dshhome-'))
    temporary.push(home)
    const sessionId = `session-multi-${Date.now()}`
    const sessionDir = join(home, 'sessions', '--project--', sessionId)
    await mkdir(sessionDir, { recursive: true })
    const first = zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'assistant/message', seq: 1, data: {} })}\n`, 'utf8'))
    const secondEvents = [
      { type: 'session/title', seq: 2, data: { title: '第一帧标题' } },
      { type: 'session/title', seq: 3, data: { title: '第二帧标题' } },
    ].map(event => JSON.stringify(event)).join('\n')
    const second = zstdCompressSync(Buffer.from(`${secondEvents}\n`, 'utf8'))
    await writeFile(join(sessionDir, 'session.v4.jsonl.zstd'), Buffer.concat([first, second]))
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      assert.equal(await titleFromSessionLog(sessionId), '第二帧标题')
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  })
})

describe('pr tokens', () => {
  test('stores a GitHub token under GITHUB_TOKEN and reports it configured', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const built = await install(root, {})
    const status = await storeToken(built.ctx, 'github.com', 'ghp_saved', ['gitee.com'], ['github.com'])
    assert.equal(status.configured, true, JSON.stringify(status))
    assert.equal(built.token('GITHUB_TOKEN'), 'ghp_saved')
    assert.equal(built.token('GITEE_TOKEN_GITHUB_COM'), undefined)

    const listed = await readConfigSnapshot(built.ctx)
    const row = listed.tokens.find(token => token.host === 'github.com')
    assert.equal(row?.configured, true)
  })

  test('stores a Gitee token under its derived reference', async () => {
    const root = await tempProject()
    const built = await install(root, {})
    const status = await storeToken(built.ctx, 'gitee.com', 'gitee_saved', ['gitee.com'], ['github.com'])
    assert.equal(status.configured, true)
    assert.equal(built.token('GITEE_TOKEN'), 'gitee_saved')
  })
})

describe('session bindings cache', () => {
  test('remembers once, lists, forgets, and drops vanished worktrees', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const cache = await mkdtemp(join(tmpdir(), 'feature-workbench-cache-'))
    temporary.push(cache)
    process.env.DSH_WORKBENCH_HOME = cache
    try {
      const built = await install(root, {})
      await call(built, 'workspace_create', { workspace: 'feat-a', repos: [{ name: 'taichu-info' }] }, root)
      const worktree = join(root, 'feat-a', 'taichu-info')
      await rememberWorktree('s1', root, { path: worktree, workspace: 'feat-a', slot: 'taichu-info', branch: 'feat/a' })
      await rememberWorktree('s1', root, { path: worktree, workspace: 'feat-a', slot: 'taichu-info', branch: 'feat/a' })
      const list = await listRemembered('s1', root)
      assert.equal(list.length, 1)
      assert.equal(list[0].valid, true)
      // Binding is workspace-level: the entry points at the Worktrees directory.
      assert.equal(list[0].path, await canonicalPath(join(root, 'feat-a')))
      assert.equal(list[0].slot, '')

      await rm(join(root, 'feat-a'), { recursive: true, force: true })
      assert.deepEqual(await listRemembered('s1', root), [])

      await rememberWorktree('s1', root, { path: worktree, workspace: 'feat-a', slot: 'taichu-info', branch: 'feat/a' })
      await forgetWorktree('s1', await canonicalPath(join(root, 'feat-a')))
      assert.deepEqual(await listRemembered('s1', root), [])
    } finally {
      process.env.DSH_WORKBENCH_HOME = SUITE_CACHE
    }
  })

  test('caps the remembered list', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const cache = await mkdtemp(join(tmpdir(), 'feature-workbench-cache-'))
    temporary.push(cache)
    process.env.DSH_WORKBENCH_HOME = cache
    try {
      const built = await install(root, {})
      for (let index = 0; index < MAX_REMEMBERED + 3; index += 1) {
        await call(built, 'workspace_create', {
          workspace: `feat-${index}`,
          repos: [{ name: 'taichu-info', branch: `feat/x${index}` }],
        }, root)
        await rememberWorktree('s1', root, {
          path: join(root, `feat-${index}`, 'taichu-info'),
          workspace: `feat-${index}`,
          slot: 'taichu-info',
          branch: `feat/x${index}`,
        })
      }
      const list = await listRemembered('s1', root)
      assert.equal(list.length, MAX_REMEMBERED)
      assert.equal(list[0].workspace, `feat-${MAX_REMEMBERED + 2}`)
    } finally {
      process.env.DSH_WORKBENCH_HOME = SUITE_CACHE
    }
  })

  test('switches between remembered worktrees and keeps them through unbind', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const cache = await mkdtemp(join(tmpdir(), 'feature-workbench-cache-'))
    temporary.push(cache)
    process.env.DSH_WORKBENCH_HOME = cache
    try {
      const built = await install(root, {})
      for (const workspace of ['feat-a', 'feat-b']) {
        await call(built, 'workspace_create', {
          workspace,
          repos: [{ name: 'taichu-info', branch: `feat/${workspace.slice(5)}` }],
        }, root)
      }
      const first = await canonicalPath(join(root, 'feat-a', 'taichu-info'))
      const second = await canonicalPath(join(root, 'feat-b', 'taichu-info'))
      const settings = normalizeConfig({})

      const firstFeature = await canonicalPath(join(root, 'feat-a'))
      const secondFeature = await canonicalPath(join(root, 'feat-b'))
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/bind?sessionId=s1', { path: first }), fakeResponse().res)
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/switch?sessionId=s1', { path: second }), fakeResponse().res)
      // Binding a repository worktree normalizes to its Worktrees directory.
      assert.equal(built.cwd(), secondFeature)

      const listed = fakeResponse()
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('GET', '/workspace/settings-api/bindings?sessionId=s1'), listed.res)
      const snapshot = JSON.parse(listed.read()) as { ok: boolean, value: { active?: { path: string }, entries: Array<{ path: string }> } }
      assert.equal(snapshot.ok, true, listed.read().slice(0, 200))
      assert.equal(snapshot.value.active?.path, secondFeature)
      assert.deepEqual(snapshot.value.entries.map(entry => entry.path).sort(), [firstFeature, secondFeature].sort())

      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/unbind?sessionId=s1'), fakeResponse().res)
      const afterUnbind = fakeResponse()
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('GET', '/workspace/settings-api/bindings?sessionId=s1'), afterUnbind.res)
      const kept = JSON.parse(afterUnbind.read()) as { value: { active?: unknown, entries: Array<{ path: string }> } }
      assert.equal(kept.value.active, undefined)
      assert.equal(kept.value.entries.length, 2)

      const forgotten = fakeResponse()
      await handleSettingsRequest(built.ctx, settings, {}, fakeRequest('POST', '/workspace/settings-api/forget?sessionId=s1', { path: first }), forgotten.res)
      const afterForget = JSON.parse(forgotten.read()) as { value: { entries: Array<{ path: string }> } }
      assert.deepEqual(afterForget.value.entries.map(entry => entry.path), [secondFeature])
    } finally {
      process.env.DSH_WORKBENCH_HOME = SUITE_CACHE
    }
  })

  test('refuses to remove a worktree another Session is using', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const cache = await mkdtemp(join(tmpdir(), 'feature-workbench-cache-'))
    temporary.push(cache)
    process.env.DSH_WORKBENCH_HOME = cache
    try {
      const built = await install(root, {})
      await call(built, 'workspace_create', { workspace: 'feat-x', repos: [{ name: 'taichu-info' }] }, root)
      const worktree = await canonicalPath(join(root, 'feat-x', 'taichu-info'))
      built.addSession('session-other', worktree)

      await assert.rejects(
        call(built, 'workspace_worktree_remove', { workspace: 'feat-x', repo: 'taichu-info' }, root),
        /还有 1 个会话/u,
      )
      assert.equal((await stat(worktree)).isDirectory(), true)

      const forced = await call(built, 'workspace_worktree_remove', {
        workspace: 'feat-x',
        repo: 'taichu-info',
        force: true,
      }, root)
      assert.equal(forced.removed, true)
      await assert.rejects(stat(worktree))
      assert.equal(built.sessionCwd('session-other'), await canonicalPath(root))

    } finally {
      process.env.DSH_WORKBENCH_HOME = SUITE_CACHE
    }
  })

  test('rewrites remembered paths when a worktree migrates', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const repo = await initRepo(join(root, 'taichu-infra'))
    await run('git', ['worktree', 'add', '-b', 'feat/monitor', join(root, 'taichu-infra-monitor'), 'HEAD'], { cwd: repo })
    const cache = await mkdtemp(join(tmpdir(), 'feature-workbench-cache-'))
    temporary.push(cache)
    process.env.DSH_WORKBENCH_HOME = cache
    try {
      const built = await install(root, {})
      const legacy = await canonicalPath(join(root, 'taichu-infra-monitor'))
      await rememberWorktree('s1', root, { path: legacy, workspace: 'feat-old', slot: 'taichu-infra', branch: 'feat/monitor' })
      await call(built, 'workspace_migrate', {
        dryRun: false,
        workspace: 'feat-monitor',
        paths: ['taichu-infra-monitor'],
      }, root)
      const list = await listRemembered('s1', root)
      assert.equal(list.length, 1)
      assert.equal(list[0].path, await canonicalPath(join(root, 'feat-monitor')))
      assert.equal(list[0].workspace, 'feat-monitor')
      assert.equal(list[0].slot, '')
    } finally {
      process.env.DSH_WORKBENCH_HOME = SUITE_CACHE
    }
  })
})

describe('session workspace', () => {
  test('binds the session to the workspace its working directory is in', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-demo', repos: [{ name: 'taichu-info' }] }, root)
    built.setCwd(join(root, 'feat-demo', 'taichu-info'))

    const route = built.routes.find(candidate => candidate.path === '/workspace/api')
    assert.ok(route !== undefined)
    const res = fakeResponse()
    await route.handler(
      { method: 'GET', url: '/workspace/api/workspaces?sessionId=s1' } as IncomingMessage,
      res.res,
    )
    const snapshot = JSON.parse(res.read()) as {
      ok: boolean
      value: {
        boundWorkspace: string
        boundRepo: string
        sessionLabel?: string
        sessionTitles?: Record<string, string>
        workspaces: Array<{ name: string, sessions?: string[], repos: Array<{ name: string, sessions?: string[] }> }>
      }
    }
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.value.boundWorkspace, 'feat-demo')
    assert.equal(snapshot.value.boundRepo, 'taichu-info')
    // The label is a display detail and its source varies (query, projections,
    // the record itself); this test is about the binding, so it only requires
    // that the header is labelled at all.
    assert.equal((snapshot.value.sessionLabel ?? '').trim() === '', false)
    assert.equal((snapshot.value.sessionTitles?.['session-under-test'] ?? '').trim() === '', false)
    assert.deepEqual(snapshot.value.workspaces[0]?.sessions, ['session-under-test'])

    // Per-repository Session attribution lives in the detail, not the list.
    const detailResponse = fakeResponse()
    await route.handler(
      { method: 'GET', url: '/workspace/api/workspaces/feat-demo?sessionId=s1' } as IncomingMessage,
      detailResponse.res,
    )
    const detail = JSON.parse(detailResponse.read()) as {
      ok: boolean
      value: { workspace: { repos: Array<{ name: string, sessions?: string[] }> } }
    }
    assert.equal(detail.ok, true)
    assert.deepEqual(detail.value.workspace.repos.find(repo => repo.name === 'taichu-info')?.sessions, ['session-under-test'])

    const scoped = await call(built, 'workspace_list', { scope: 'session' }, root)
    assert.deepEqual(scoped.workspaces.map((workspace: { name: string }) => workspace.name), ['feat-demo'])

    const doc = await call(built, 'workspace_docs_write', {
      kind: 'note',
      title: '会话内默认需求',
      content: '不传 workspace 也能写到本会话工作区。',
    }, root)
    assert.equal(doc.workspace, 'feat-demo')
    assert.match(doc.relativePath, /^docs\/notes\//u)
  })

  test('creates a workspace from a git URL by cloning it first', { timeout: 60_000 }, async () => {
    const originRoot = await tempProject()
    const upstream = await initRepo(join(originRoot, 'taichu-info'))
    const root = await tempProject()
    const built = await install(root, {})

    const created = await call(built, 'workspace_create', {
      workspace: 'feat-cloned',
      repos: [{ source: `file://${upstream}` }],
    }, root)
    assert.equal(created.ok, true)
    assert.equal(created.repos[0].name, 'taichu-info')
    assert.equal(created.repos[0].status, 'created')
    assert.equal((await stat(join(root, 'taichu-info'))).isDirectory(), true)
    const target = await canonicalPath(join(root, 'feat-cloned', 'taichu-info'))
    assert.equal((await stat(target)).isDirectory(), true)
    const branch = await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: target })
    assert.equal(branch.stdout.trim(), 'feat/cloned')
  })

  test('reuses an existing local clone and starts from the fetched remote trunk', { timeout: 60_000 }, async () => {
    const originRoot = await tempProject()
    const upstream = await initRepo(join(originRoot, 'taichu-info'))
    await run('git', ['branch', '-M', 'main'], { cwd: upstream })
    const root = await tempProject()
    const local = join(root, 'taichu-info')
    await run('git', ['clone', '-q', `file://${upstream}`, local])

    await writeFile(join(upstream, 'next.txt'), 'next\n', 'utf8')
    await run('git', ['add', '.'], { cwd: upstream })
    await run('git', ['commit', '-qm', 'remote trunk advanced'], { cwd: upstream })
    const remoteHead = (await run('git', ['rev-parse', 'HEAD'], { cwd: upstream })).stdout.trim()

    const built = await install(root, {})
    const created = await call(built, 'workspace_create', {
      workspace: 'feat-existing',
      repos: [{ source: `file://${upstream}` }],
    }, root)
    assert.equal(created.ok, true, JSON.stringify(created.repos))
    assert.equal(created.repos[0].status, 'created')
    assert.equal(created.repos[0].source, await canonicalPath(local), 'the project-level clone is reused')

    const target = join(root, 'feat-existing', 'taichu-info')
    const branch = await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: target })
    assert.equal(branch.stdout.trim(), 'feat/existing')
    const worktreeHead = (await run('git', ['rev-parse', 'HEAD'], { cwd: target })).stdout.trim()
    assert.equal(worktreeHead, remoteHead, 'the new branch starts from the fetched trunk')
    const localHead = (await run('git', ['rev-parse', 'HEAD'], { cwd: local })).stdout.trim()
    assert.notEqual(localHead, remoteHead, 'the existing local checkout is not moved')
  })

  test('reuses an existing bare repository and starts from the fetched remote trunk', { timeout: 60_000 }, async () => {
    const originRoot = await tempProject()
    const upstream = await initRepo(join(originRoot, 'taichu-info'))
    await run('git', ['branch', '-M', 'main'], { cwd: upstream })
    const root = await tempProject()
    const bare = join(root, 'taichu-info')
    await run('git', ['clone', '-q', '--bare', `file://${upstream}`, bare])

    await writeFile(join(upstream, 'next.txt'), 'next\n', 'utf8')
    await run('git', ['add', '.'], { cwd: upstream })
    await run('git', ['commit', '-qm', 'remote trunk advanced'], { cwd: upstream })
    const remoteHead = (await run('git', ['rev-parse', 'HEAD'], { cwd: upstream })).stdout.trim()

    const built = await install(root, {})
    const created = await call(built, 'workspace_create', {
      workspace: 'feat-bare',
      repos: [{ source: `file://${upstream}` }],
    }, root)
    assert.equal(created.ok, true, JSON.stringify(created.repos))
    assert.equal(created.repos[0].status, 'created')
    assert.equal(created.repos[0].source, await canonicalPath(bare), 'the bare repository itself is reused')
    assert.equal(
      (await run('git', ['-C', bare, 'rev-parse', '--is-bare-repository'], {})).stdout.trim(),
      'true',
      'no second non-bare clone was created at the same path',
    )

    const target = join(root, 'feat-bare', 'taichu-info')
    const branch = await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: target })
    assert.equal(branch.stdout.trim(), 'feat/bare')
    const worktreeHead = (await run('git', ['rev-parse', 'HEAD'], { cwd: target })).stdout.trim()
    assert.equal(worktreeHead, remoteHead, 'the new branch starts from the fetched trunk')
    const originMain = (await run('git', ['-C', bare, 'rev-parse', 'origin/main'], {})).stdout.trim()
    assert.equal(originMain, remoteHead, 'fetch filled the missing remote-tracking ref in the bare clone')
  })

  test('clones a remote into an existing empty same-name directory', { timeout: 60_000 }, async () => {
    const originRoot = await tempProject()
    const upstream = await initRepo(join(originRoot, 'taichu-info'))
    await run('git', ['branch', '-M', 'main'], { cwd: upstream })
    const root = await tempProject()
    const local = join(root, 'taichu-info')
    await mkdir(local)
    const built = await install(root, {})

    const created = await call(built, 'workspace_create', {
      workspace: 'feat-empty',
      repos: [{ source: `file://${upstream}` }],
    }, root)
    assert.equal(created.ok, true, JSON.stringify(created.repos))
    assert.equal(created.repos[0].status, 'created')
    const top = (await run('git', ['-C', local, 'rev-parse', '--show-toplevel'], {})).stdout.trim()
    assert.equal(await canonicalPath(top), await canonicalPath(local))
    assert.equal((await stat(join(root, 'feat-empty', 'taichu-info'))).isDirectory(), true)
  })

  test('refuses to clone over a non-empty directory that is not a Git repository', { timeout: 60_000 }, async () => {
    const originRoot = await tempProject()
    const upstream = await initRepo(join(originRoot, 'taichu-info'))
    const root = await tempProject()
    const local = join(root, 'taichu-info')
    await mkdir(local, { recursive: true })
    await writeFile(join(local, 'keep.txt'), 'keep me\n', 'utf8')
    const built = await install(root, {})

    const created = await call(built, 'workspace_create', {
      workspace: 'feat-taken',
      repos: [{ source: `file://${upstream}` }],
    }, root)
    assert.equal(created.ok, false)
    assert.equal(created.repos[0].status, 'failed')
    assert.match(created.repos[0].error, /不是 Git 仓库/u)
    assert.equal(await readFile(join(local, 'keep.txt'), 'utf8'), 'keep me\n')
    await assert.rejects(stat(join(local, '.git')))
  })

  test('creates and binds a workspace from the panel form', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    await initRepo(join(root, 'taichu-info-api'))
    const built = await install(root, {})
    const settings = normalizeConfig({})

    const repos = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      settings,
      {},
      fakeRequest('GET', '/workspace/settings-api/repos?sessionId=s1'),
      repos.res,
    )
    const list = JSON.parse(repos.read()) as { ok: boolean; value: Array<{ name: string; group: string }> }
    assert.equal(list.ok, true)
    assert.deepEqual(list.value.map(repo => repo.name), ['taichu-info', 'taichu-info-api'])
    assert.deepEqual(list.value.map(repo => repo.group), ['', ''])

    const created = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      settings,
      {},
      fakeRequest('POST', '/workspace/settings-api/create?sessionId=s1', {
        workspace: 'feat-ui',
        repos: [{ name: 'taichu-info', source: join(root, 'taichu-info') }, { name: 'taichu-info-api', source: join(root, 'taichu-info-api') }],
        enter: true,
      }),
      created.res,
    )
    const payload = JSON.parse(created.read()) as {
      ok: boolean
      value: { workspace: string; repos: Array<{ status: string; name: string }>; entered: string }
    }
    assert.equal(payload.ok, true, created.read().slice(0, 200))
    assert.equal(payload.value.workspace, 'feat-ui')
    assert.deepEqual(payload.value.repos.map(repo => repo.status), ['created', 'created'])
    const firstWorktree = await canonicalPath(join(root, 'feat-ui', 'taichu-info'))
    assert.equal(payload.value.entered, firstWorktree)
    assert.equal(built.cwd(), firstWorktree)

    const bound = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      settings,
      {},
      fakeRequest('POST', '/workspace/settings-api/bind?sessionId=s1', { path: join(root, 'feat-ui') }),
      bound.res,
    )
    const boundPayload = JSON.parse(bound.read()) as { ok: boolean; value: { cwd: string; boundWorkspace: string; previousFeature: string } }
    assert.equal(boundPayload.ok, true, bound.read().slice(0, 200))
    assert.equal(boundPayload.value.boundWorkspace, 'feat-ui')
    assert.equal(boundPayload.value.previousFeature, 'feat-ui')
    assert.equal(built.cwd(), await canonicalPath(join(root, 'feat-ui')))

    // A Session has exactly one binding: binding another worktree replaces the
    // current cwd, it never accumulates a second binding.
    await call(built, 'workspace_create', {
      workspace: 'feat-other',
      repos: [{ name: 'taichu-info', branch: 'feat/other' }],
    }, root)
    const rebound = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      settings,
      {},
      fakeRequest('POST', '/workspace/settings-api/bind?sessionId=s1', { path: join(root, 'feat-other', 'taichu-info') }),
      rebound.res,
    )
    const reboundPayload = JSON.parse(rebound.read()) as { ok: boolean; value: { boundWorkspace: string; previousFeature: string; previousRepo: string } }
    assert.equal(reboundPayload.ok, true, rebound.read().slice(0, 200))
    assert.equal(reboundPayload.value.boundWorkspace, 'feat-other')
    assert.equal(reboundPayload.value.previousFeature, 'feat-ui')
    assert.equal(reboundPayload.value.previousRepo, '')
    // Binding a specific worktree still normalizes to the Worktrees directory.
    assert.equal(built.cwd(), await canonicalPath(join(root, 'feat-other')))

    const unbound = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      settings,
      {},
      fakeRequest('POST', '/workspace/settings-api/unbind?sessionId=s1'),
      unbound.res,
    )
    const unboundPayload = JSON.parse(unbound.read()) as { ok: boolean; value: { cwd: string } }
    assert.equal(unboundPayload.ok, true, unbound.read().slice(0, 200))
    assert.equal(built.cwd(), await canonicalPath(root))
    assert.equal(unboundPayload.value.cwd, await canonicalPath(root))

    const removal = fakeResponse()
    await handleSettingsRequest(built.ctx, settings, {},
      fakeRequest('POST', '/workspace/settings-api/remove?sessionId=s1', { workspace: 'feat-ui', repo: 'taichu-info-api' }),
      removal.res)
    assert.equal(JSON.parse(removal.read()).ok, true, removal.read())
    await assert.rejects(stat(join(root, 'feat-ui', 'taichu-info-api')))
    assert.equal((await stat(join(root, 'feat-ui', 'taichu-info'))).isDirectory(), true)
  })

  test('a plain folder of checkouts is not a workspace, but its repositories are offered', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const container = join(root, 'frontend-workspaces')
    await mkdir(container, { recursive: true })
    const web = await initRepo(join(container, 'taichu-web'))
    await run('git', ['worktree', 'add', '-b', 'workspace/v2', join(container, 'taichu-web-v2'), 'HEAD'], { cwd: web })
    const built = await install(root, {})

    const listed = await call(built, 'workspace_list', {}, root)
    assert.equal(listed.workspaces.some((workspace: { name: string }) => workspace.name === 'frontend-workspaces'), false)
    assert.deepEqual(listed.workspaces, [])

    const repos = fakeResponse()
    await handleSettingsRequest(
      built.ctx,
      normalizeConfig({}),
      {},
      fakeRequest('GET', '/workspace/settings-api/repos?sessionId=s1'),
      repos.res,
    )
    const list = JSON.parse(repos.read()) as { ok: boolean; value: Array<{ name: string; group: string }> }
    assert.equal(list.ok, true)
    // The linked worktree resolves to its main checkout, so it is offered once.
    assert.deepEqual(list.value.map(repo => repo.name), ['taichu-info', 'taichu-web'])
    assert.deepEqual(list.value.map(repo => repo.group), ['', 'frontend-workspaces'])
  })

  test('recognizes Gitee and local remotes when deriving names', () => {
    assert.equal(isRemoteSource('https://gitee.com/acme/taichu-info.git'), true)
    assert.equal(isRemoteSource('git@gitee.com:acme/taichu-info.git'), true)
    assert.equal(isRemoteSource('/Users/me/code/ai-platform/taichu-info'), false)
    assert.equal(nameFromRemote('https://gitee.com/acme/taichu-info.git'), 'taichu-info')
    assert.equal(nameFromRemote('git@gitee.com:acme/taichu-info-api.git'), 'taichu-info-api')
  })
})

describe('completeness route', () => {
  test('a fresh Workspace reports its unanswered slots, reading no Git and writing nothing', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-one', repos: [{ name: 'taichu-info' }] }, root)
    const workspaceDir = join(root, 'feat-one')
    const before = (await readdir(workspaceDir)).sort()
    const route = panelRouteOf(built)

    resetGitCallStats()
    const body = await panelEnvelope(route, '/workspace/api/workspaces/feat-one/completeness?sessionId=s1')
    assert.equal(body.ok, true, body.error ?? '')
    assert.equal(body.value.workspace, 'feat-one')
    assert.equal(body.value.count, SLOT_KEYS.length)
    assert.deepEqual(body.value.missing.map((item: { key: string }) => item.key), [...SLOT_KEYS])
    // The badge is a separate cheap request: no Git, and no state of its own.
    assert.deepEqual(gitCallStats(), { total: 0, byCommand: {} }, 'the badge read runs no Git')
    assert.deepEqual((await readdir(workspaceDir)).sort(), before, 'the badge read writes no state file')
  })

  test('every request re-derives, so filling the slots clears the badge without a restart', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-one', repos: [{ name: 'taichu-info' }] }, root)
    const route = panelRouteOf(built)
    const first = await panelEnvelope(route, '/workspace/api/workspaces/feat-one/completeness?sessionId=s1')
    assert.equal(first.ok, true, first.error ?? '')
    assert.equal(first.value.count, SLOT_KEYS.length)

    // Answering happens in a Session, writing the file; the next read must see it.
    const agentsPath = join(root, 'feat-one', 'AGENTS.md')
    const template = await readFile(agentsPath, 'utf8')
    await writeFile(agentsPath, fillSlots(template, {
      'proto.link': 'https://demo.example.com',
      'test.env.front': 'http://127.0.0.1:5173',
      'test.env.back': 'http://127.0.0.1:8080',
      'test.env.creds': '账号在 1Password',
      'repo.start': 'pnpm dev',
      conventions: '不要直接在 main 上提交',
    }), 'utf8')

    const second = await panelEnvelope(route, '/workspace/api/workspaces/feat-one/completeness?sessionId=s1')
    assert.equal(second.ok, true, second.error ?? '')
    assert.equal(second.value.count, 0, `no stored state may answer the second read: ${JSON.stringify(second.value.missing)}`)
    assert.deepEqual(second.value.missing, [])

    // The list still carries card headers only: the badge is not a list field.
    const list = await panelEnvelope(route, '/workspace/api/workspaces?sessionId=s1')
    assert.equal(list.ok, true, list.error ?? '')
    assert.equal('completeness' in list.value.workspaces[0], false, 'the list must not grow a badge field')
  })

  test('a deleted slot marker is not missing, and a missing repository table is', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-one', repos: [{ name: 'taichu-info' }] }, root)
    const agentsPath = join(root, 'feat-one', 'AGENTS.md')
    const template = await readFile(agentsPath, 'utf8')
    // The user took the conventions section over by deleting its marker.
    await writeFile(agentsPath, template.replace('<!-- wb:conventions --> <!-- TODO -->', '我们自己的约定'), 'utf8')
    // The generated index is gone (a hand-made Workspace, or a deleted file):
    // the repository table is then genuinely unknown.
    await rm(join(root, 'feat-one', 'WORKSPACE.md'))

    const body = await panelEnvelope(panelRouteOf(built), '/workspace/api/workspaces/feat-one/completeness?sessionId=s1')
    assert.equal(body.ok, true, body.error ?? '')
    const keys = body.value.missing.map((item: { key: string }) => item.key) as string[]
    assert.equal(keys.includes('conventions'), false, 'a deleted marker is the user taking that section over')
    assert.equal(keys.includes('workspace.repos'), true, 'the repository table is part of the badge')
    assert.equal(body.value.count, SLOT_KEYS.length, 'five slots plus the repository table')
  })

  test('a completeness read for a Workspace that does not exist fails like the detail read', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    const built = await install(root, {})
    // The old parser treated `nope/completeness` as one slot name and rejected it
    // with "must be one directory name"; stripping the suffix first is what makes
    // the error name the Workspace the caller actually asked about.
    const body = await panelEnvelope(panelRouteOf(built), '/workspace/api/workspaces/nope/completeness?sessionId=s1')
    assert.equal(body.ok, false)
    assert.match(body.error ?? '', /没有名为 nope 的 Workspace/u)
  })

  test('the badge read measures its own stage, so it stays observable', { timeout: 60_000 }, async () => {
    const root = await tempProject()
    await initRepo(join(root, 'taichu-info'))
    const built = await install(root, {})
    await call(built, 'workspace_create', { workspace: 'feat-one', repos: [{ name: 'taichu-info' }] }, root)
    const route = panelRouteOf(built)

    // Issue #4's rule: every panel request reports scan/titles/projection
    // timings. The badge is a separate request, so it needs its own numbers
    // rather than riding on the list's.
    const measured = await panelEnvelope(route, '/workspace/api/workspaces/feat-one/completeness?sessionId=s1&perf=1')
    assert.equal(measured.ok, true, measured.error ?? '')
    assert.equal(typeof measured.value.perf?.stagesMs?.scan, 'number', 'the scan stage is measured')

    // A normal open carries no timing fields, exactly like the other routes.
    const plain = await panelEnvelope(route, '/workspace/api/workspaces/feat-one/completeness?sessionId=s1')
    assert.equal(plain.ok, true, plain.error ?? '')
    assert.equal('perf' in plain.value, false)
  })
})

describe('workspace_interview', () => {
  test('asks the five human questions and the detected start command in one timed window', { timeout: 30_000 }, async () => {
    const root = await tempProject()
    const fake = fakeUserQuestions(skippedAll)
    const built = await install(root, {}, [], { userQuestions: fake.service })
    const workspaceDir = join(root, 'feat-demo')
    await mkdir(join(workspaceDir, 'api'), { recursive: true })
    await writeFile(
      join(workspaceDir, 'api', 'package.json'),
      JSON.stringify({ scripts: { dev: 'vite', build: 'tsc' } }),
      'utf8',
    )

    const result = await call(built, 'workspace_interview', { workspace: 'feat-demo' }, root, 'call-interview-1')

    assert.equal(fake.calls.length, 1)
    const recorded = fake.calls[0] as RecordedQuestionCall
    assert.deepEqual(recorded.ids, [...SLOT_KEYS])
    assert.equal(recorded.timeoutMs, 10 * 60 * 1000)
    assert.equal(recorded.callId, 'call-interview-1')
    const start = recorded.questions.find(item => item.id === 'repo.start')
    assert.deepEqual(start?.options?.map(option => option.label), ['cd api && pnpm run dev'])
    for (const key of SLOT_KEYS.filter(item => item !== 'repo.start')) {
      assert.equal(recorded.questions.find(item => item.id === key)?.options, undefined)
    }
    assert.equal(result.pending, false)
  })

  test('writes every answer into the AGENTS.md slot it belongs to', { timeout: 30_000 }, async () => {
    const root = await tempProject()
    const workspaceDir = join(root, 'feat-demo')
    // An old Workspace may predate the entry file: the interview must scaffold it.
    await mkdir(workspaceDir, { recursive: true })
    const values: Record<string, string> = {
      'proto.link': 'https://figma.example.com/proto/1',
      'test.env.front': 'http://127.0.0.1:5173',
      'test.env.back': 'http://127.0.0.1:8080',
      'test.env.creds': '1Password / taichu-test',
      'repo.start': 'pnpm dev',
      conventions: '第一条约定\n第二条约定',
    }
    const fake = fakeUserQuestions(questions => ({
      answers: questions.map(item => ({ id: item.id, selected: [], custom: values[item.id] })),
    }))
    const built = await install(root, {}, [], { userQuestions: fake.service })

    const result = await call(built, 'workspace_interview', { workspace: 'feat-demo' }, root, 'call-interview-2')

    const content = await readFile(join(workspaceDir, AGENTS_FILE), 'utf8')
    const slots = new Map(readSlots(content).map(slot => [slot.key, slot.value]))
    for (const key of SLOT_KEYS) {
      // A slot lives on one line, so a multi-line answer is collapsed.
      const expected = values[key].split('\n').join(' ')
      assert.equal(slots.get(key), expected, `${key} should carry its answer`)
    }
    assert.deepEqual(result.filled, [...SLOT_KEYS])
    assert.deepEqual(result.skipped, [])
    assert.equal(result.pending, false)
    assert.equal(result.ok, true)
  })

  test('cannot be called outside an Agent turn', async () => {
    const root = await tempProject()
    const fake = fakeUserQuestions(skippedAll)
    const built = await install(root, {}, [], { userQuestions: fake.service })
    const definition = built.tools.get('workspace_interview')
    assert.ok(definition !== undefined, 'workspace_interview should be registered when questions are available')

    await assert.rejects(
      definition.execute({ workspace: 'feat-demo' }, { signal: new AbortController().signal }),
      /requires an agent Session/u,
    )
    assert.equal(fake.calls.length, 0)
  })

  test('asks only the slots that are still empty', { timeout: 30_000 }, async () => {
    const root = await tempProject()
    const workspaceDir = join(root, 'feat-demo')
    await mkdir(workspaceDir, { recursive: true })
    const handWritten = fillSlots(
      agentsTemplate('feat-demo', 'docs'),
      { 'test.env.front': 'http://old.example.com' },
    )
    await writeFile(join(workspaceDir, AGENTS_FILE), handWritten, 'utf8')
    const fake = fakeUserQuestions(answerEverything())
    const built = await install(root, {}, [], { userQuestions: fake.service })

    const result = await call(built, 'workspace_interview', { workspace: 'feat-demo' }, root, 'call-interview-3')

    const recorded = fake.calls[0] as RecordedQuestionCall
    assert.equal(recorded.ids.includes('test.env.front'), false)
    assert.deepEqual(result.answered, ['test.env.front'])
    const slots = new Map(readSlots(await readFile(join(workspaceDir, AGENTS_FILE), 'utf8')).map(slot => [slot.key, slot.value]))
    assert.equal(slots.get('test.env.front'), 'http://old.example.com')
    assert.equal(slots.get('proto.link'), '答案-proto.link')
  })

  test('asks a slot the filler may replace, even when it already carries a draft', { timeout: 30_000 }, async () => {
    const root = await tempProject()
    const workspaceDir = join(root, 'feat-demo')
    await mkdir(workspaceDir, { recursive: true })
    // `待确认 <!-- TODO -->` is still an open slot: filling would replace it, so
    // leaving it unasked would keep the badge on with no way to follow its advice.
    const drafted = agentsTemplate('feat-demo', 'docs')
      .replace('<!-- wb:proto.link --> <!-- TODO -->', '<!-- wb:proto.link --> 待确认 <!-- TODO -->')
    await writeFile(join(workspaceDir, AGENTS_FILE), drafted, 'utf8')
    const fake = fakeUserQuestions(answerEverything())
    const built = await install(root, {}, [], { userQuestions: fake.service })

    const result = await call(built, 'workspace_interview', { workspace: 'feat-demo' }, root, 'call-interview-s2')

    const recorded = fake.calls[0] as RecordedQuestionCall
    assert.ok(recorded.ids.includes('proto.link'), 'a slot carrying a placeholder is still open')
    assert.equal(result.asked, SLOT_KEYS.length)
    assert.ok(result.filled.includes('proto.link'))
    const slots = readSlots(await readFile(join(workspaceDir, AGENTS_FILE), 'utf8'))
    assert.equal(slots.find(slot => slot.key === 'proto.link')?.value, '答案-proto.link')
    assert.equal(slots.every(slot => !slot.todo), true, 'no placeholder survives a full answer set')
  })

  test('keeps what the human edits by hand while the questions are on screen', { timeout: 30_000 }, async () => {
    const root = await tempProject()
    const workspaceDir = join(root, 'feat-demo')
    await mkdir(workspaceDir, { recursive: true })
    const template = agentsTemplate('feat-demo', 'docs')
    await writeFile(join(workspaceDir, AGENTS_FILE), template, 'utf8')
    // The wait can last ten minutes, and the file is the user's to edit. Here they
    // fill one slot by hand and delete another marker during it; writing the
    // snapshot taken before the wait back would overwrite the first and
    // resurrect the second.
    const handEdited = fillSlots(template, { 'test.env.front': 'http://hand.example.com' })
      .replace(/- 账号：<!-- wb:test\.env\.creds --> <!-- TODO -->/u, '- 账号：见共享文档')
    const fake = fakeUserQuestions(async (questions) => {
      await writeFile(join(workspaceDir, AGENTS_FILE), handEdited, 'utf8')
      return { answers: questions.map(item => ({ id: item.id, selected: [], custom: `答案-${item.id}` })) }
    })
    const built = await install(root, {}, [], { userQuestions: fake.service })

    const result = await call(built, 'workspace_interview', { workspace: 'feat-demo' }, root, 'call-interview-s1')

    const content = await readFile(join(workspaceDir, AGENTS_FILE), 'utf8')
    const slots = new Map(readSlots(content).map(slot => [slot.key, slot.value]))
    assert.equal(slots.get('test.env.front'), 'http://hand.example.com', 'a hand-written value is never overwritten')
    assert.equal(slots.has('test.env.creds'), false, 'a marker deleted during the wait stays deleted')
    assert.doesNotMatch(content, /答案-test\.env\.front/u)
    assert.doesNotMatch(content, /答案-test\.env\.creds/u)
    assert.equal(slots.get('proto.link'), '答案-proto.link', 'the untouched slots still take their answers')
    assert.equal(result.filled.includes('test.env.front'), false, 'a refused slot is not reported as filled')
  })

  test('refuses a workspace name that could point outside the project root', { timeout: 30_000 }, async () => {
    const root = await tempProject()
    const fake = fakeUserQuestions(answerEverything())
    const built = await install(root, {}, [], { userQuestions: fake.service })
    const parent = dirname(root)
    const before = (await readdir(parent)).sort()

    await assert.rejects(
      call(built, 'workspace_interview', { workspace: '../escape' }, root, 'call-interview-h1'),
      /workspace must be one directory name without separators/u,
    )

    assert.equal(fake.calls.length, 0, 'nothing is asked for a name that cannot be a Workspace')
    assert.deepEqual((await readdir(parent)).sort(), before, 'nothing is written outside the project root')
  })

  test('refuses to scaffold a Workspace that is not there', { timeout: 30_000 }, async () => {
    const root = await tempProject()
    const fake = fakeUserQuestions(answerEverything())
    const built = await install(root, {}, [], { userQuestions: fake.service })

    // A typo is a legal directory name, so name validation alone would create a
    // phantom Workspace holding only a template; the interview answers an
    // existing Workspace, it does not create one.
    await assert.rejects(
      call(built, 'workspace_interview', { workspace: 'feat-typo' }, root, 'call-interview-ghost'),
      /没有名为 feat-typo 的 Workspace/u,
    )
    assert.equal(fake.calls.length, 0)
    await assert.rejects(stat(join(root, 'feat-typo')))
  })

  test('does not ask again until a value is deleted, and re-running changes nothing', { timeout: 30_000 }, async () => {
    const root = await tempProject()
    const workspaceDir = join(root, 'feat-demo')
    await mkdir(workspaceDir, { recursive: true })
    const fake = fakeUserQuestions(answerEverything())
    const built = await install(root, {}, [], { userQuestions: fake.service })

    await call(built, 'workspace_interview', { workspace: 'feat-demo' }, root, 'call-interview-4')
    const filledOnce = await readFile(join(workspaceDir, AGENTS_FILE), 'utf8')
    const second = await call(built, 'workspace_interview', { workspace: 'feat-demo' }, root, 'call-interview-5')

    assert.equal(fake.calls.length, 1, 'a fully answered file asks nothing')
    assert.equal(second.asked, 0)
    assert.equal(await readFile(join(workspaceDir, AGENTS_FILE), 'utf8'), filledOnce)

    // Re-answering is deleting the value and rerunning: no `force` parameter.
    const cleared = filledOnce.replace(/<!-- wb:conventions --> .*/u, '<!-- wb:conventions -->')
    await writeFile(join(workspaceDir, AGENTS_FILE), cleared, 'utf8')
    const third = await call(built, 'workspace_interview', { workspace: 'feat-demo' }, root, 'call-interview-6')

    assert.deepEqual(fake.calls[1]?.ids, ['conventions'])
    assert.deepEqual(third.filled, ['conventions'])
    assert.deepEqual(third.answered, SLOT_KEYS.filter(key => key !== 'conventions'))
    assert.match(await readFile(join(workspaceDir, AGENTS_FILE), 'utf8'), /<!-- wb:conventions --> 答案-conventions/u)
  })

  test('leaves a slot whose marker the user deleted alone', { timeout: 30_000 }, async () => {
    const root = await tempProject()
    const workspaceDir = join(root, 'feat-demo')
    await mkdir(workspaceDir, { recursive: true })
    const takenOver = agentsTemplate('feat-demo', 'docs').replace(/\n- 账号：<!-- wb:test.env.creds --> <!-- TODO -->\n/u, ' ')
    await writeFile(join(workspaceDir, AGENTS_FILE), takenOver, 'utf8')
    const fake = fakeUserQuestions(answerEverything())
    const built = await install(root, {}, [], { userQuestions: fake.service })

    const result = await call(built, 'workspace_interview', { workspace: 'feat-demo' }, root, 'call-interview-7')

    const recorded = fake.calls[0] as RecordedQuestionCall
    assert.deepEqual(recorded.ids, [...SLOT_KEYS.filter(key => key !== 'test.env.creds')])
    assert.equal(result.asked, 5)
    assert.doesNotMatch(await readFile(join(workspaceDir, AGENTS_FILE), 'utf8'), /答案-test\.env\.creds/u)
  })

  test('writes nothing when the ten-minute wait times out', { timeout: 30_000 }, async () => {
    const root = await tempProject()
    const workspaceDir = join(root, 'feat-demo')
    await mkdir(workspaceDir, { recursive: true })
    const before = agentsTemplate('feat-demo', 'docs')
    await writeFile(join(workspaceDir, AGENTS_FILE), before, 'utf8')
    const fake = fakeUserQuestions(questions => ({ pending: true, callId: 'call-interview-8' }))
    const built = await install(root, {}, [], { userQuestions: fake.service })

    const result = await call(built, 'workspace_interview', { workspace: 'feat-demo' }, root, 'call-interview-8')

    assert.equal(result.pending, true)
    assert.equal(result.ok, false)
    assert.deepEqual(result.filled, [])
    assert.equal((fake.calls[0] as RecordedQuestionCall).timeoutMs, 10 * 60 * 1000)
    // A late answer arrives as a new message; nothing listens for it, so the file is untouched.
    assert.equal(await readFile(join(workspaceDir, AGENTS_FILE), 'utf8'), before)
  })

  test('still asks for the start command when nothing is detected, and a skip leaves it empty', { timeout: 30_000 }, async () => {
    const root = await tempProject()
    const workspaceDir = join(root, 'feat-demo')
    await mkdir(workspaceDir, { recursive: true })
    const fake = fakeUserQuestions(skippedAll)
    const built = await install(root, {}, [], { userQuestions: fake.service })

    const result = await call(built, 'workspace_interview', { workspace: 'feat-demo' }, root, 'call-interview-9')

    const recorded = fake.calls[0] as RecordedQuestionCall
    assert.equal(recorded.questions.find(item => item.id === 'repo.start')?.options, undefined)
    assert.equal(result.asked, SLOT_KEYS.length)
    assert.deepEqual(result.skipped, [...SLOT_KEYS])
    assert.match(await readFile(join(workspaceDir, AGENTS_FILE), 'utf8'), /<!-- wb:repo\.start --> <!-- TODO -->/u)
  })

  test('offers a Makefile target as a start command candidate', { timeout: 30_000 }, async () => {
    const root = await tempProject()
    const workspaceDir = join(root, 'feat-demo')
    await mkdir(join(workspaceDir, 'api'), { recursive: true })
    await writeFile(join(workspaceDir, 'api', 'Makefile'), 'build:\n\tgo build ./...\n\nrun:\n\tgo run ./cmd/api\n', 'utf8')
    const fake = fakeUserQuestions(skippedAll)
    const built = await install(root, {}, [], { userQuestions: fake.service })

    await call(built, 'workspace_interview', { workspace: 'feat-demo' }, root, 'call-interview-10')

    const start = (fake.calls[0] as RecordedQuestionCall).questions.find(item => item.id === 'repo.start')
    assert.deepEqual(start?.options?.map(option => option.label), ['cd api && make run'])
  })

  test('is absent where the profile cannot ask', async () => {
    const root = await tempProject()
    const built = await install(root, {})
    assert.equal(built.tools.get('workspace_interview'), undefined)
    assert.ok(built.tools.get('workspace_create') !== undefined, 'other tools still register')
  })

  test('asks right after create by default and reports what was filled', { timeout: 30_000 }, async () => {
    const root = await tempProject()
    const fake = fakeUserQuestions(answerEverything())
    const built = await install(root, {}, [], { userQuestions: fake.service })

    const created = await call(built, 'workspace_create', { workspace: 'feat-demo', repos: [] }, root, 'call-create-1')

    assert.equal(created.ok, true)
    assert.equal(fake.calls.length, 1)
    assert.deepEqual(created.interview.filled, [...SLOT_KEYS])
    assert.match(await readFile(join(root, 'feat-demo', AGENTS_FILE), 'utf8'), /答案-proto\.link/u)
  })

  test('skips the questions when the create call passes interview: false', { timeout: 30_000 }, async () => {
    const root = await tempProject()
    const fake = fakeUserQuestions(answerEverything())
    const built = await install(root, {}, [], { userQuestions: fake.service })

    const created = await call(
      built,
      'workspace_create',
      { workspace: 'feat-demo', repos: [], interview: false },
      root,
      'call-create-2',
    )

    assert.equal(created.ok, true)
    assert.equal(fake.calls.length, 0)
    assert.equal(created.interview, undefined)
    assert.match(await readFile(join(root, 'feat-demo', AGENTS_FILE), 'utf8'), /<!-- wb:proto\.link --> <!-- TODO -->/u)
  })

  test('keeps the workspace when the create-time wait times out', { timeout: 30_000 }, async () => {
    const root = await tempProject()
    const fake = fakeUserQuestions(() => ({ pending: true, callId: 'call-create-3' }))
    const built = await install(root, {}, [], { userQuestions: fake.service })

    const created = await call(built, 'workspace_create', { workspace: 'feat-demo', repos: [] }, root, 'call-create-3')

    assert.equal(created.ok, true)
    assert.equal(created.interview.pending, true)
    assert.deepEqual(created.interview.filled, [])
    assert.match(await readFile(join(root, 'feat-demo', AGENTS_FILE), 'utf8'), /<!-- wb:proto\.link --> <!-- TODO -->/u)
  })
})
