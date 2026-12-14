/**
 * Narrow structural contracts for the Cordis seams this bundle uses.
 *
 * The bundle is installed as a linked local package, so it must not import
 * `@deepseek-ai/*` packages: Node resolves those imports from this checkout,
 * not from the running installation. These interfaces model only the members
 * used here; the installed Host remains the authority for their behaviour.
 */

/** One textual content block returned to the transcript. */
export interface TextBlock {
  readonly type: 'text'
  readonly text: string
}

/** Raw JSON Schema node from the enforced subset accepted by the tool registry. */
export interface JsonSchemaNode {
  type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null'
  oneOf?: JsonSchemaNode[]
  properties?: Record<string, JsonSchemaNode>
  required?: string[]
  additionalProperties?: boolean
  items?: JsonSchemaNode
  enum?: (string | number | boolean | null)[]
  const?: string | number | boolean | null
  description?: string
  title?: string
}

/** Session facts the workbench reads: the directory the Session was opened in. */
export interface SessionLike {
  readonly id?: string
  readonly header: { readonly cwd?: string }
}

/** A live agent as the registry exposes it. */
export interface AgentLiveLike {
  readonly session: SessionLike
}

/** A DSH project record; attaching a Session is what makes it visible in the list. */
export interface WorkspaceEntityLike {
  /** Project identity, needed to let the Host place a Session inside it. */
  readonly id?: string
  attachSession?(sessionId: string): Promise<void>
}

/** Workspace registry surface used to archive a migrated Session. */
export interface WorkspaceRegistryLike {
  archiveSession?(sessionId: string): Promise<unknown>
  /** Every registered project, in display order. */
  list?(): readonly {
    id: string
    path?: string
    title?: string
    sessionIds?: readonly string[]
  }[]
  /** Remove a project registration; its folder and files are untouched. */
  delete?(id: string): Promise<boolean>
  /** Idempotent: returns the project for a directory, creating it when missing. */
  create?(directory: string, title?: string): Promise<WorkspaceEntityLike | undefined>
}

/** Model route an Agent runs on when its Session has recorded no selection. */
export interface AgentModelRoute {
  provider: string
  model: string
  reasoningEffort?: string
}

/** Live agent registry, used to re-point working directories during migration. */
export interface AgentsServiceLike {
  list(): readonly AgentLiveLike[]
  get(id: string): AgentLiveLike | undefined
  /**
   * Create an idle Session whose header directory is `meta.cwd`.
   *
   * `agentOptions` is the route the Agent falls back to until the Session
   * records a selection; omitting it leaves the Agent without a provider and
   * model, and its first turn fails.
   */
  create?(options: {
    sessionId: string
    meta?: { cwd?: string, parentSession?: string }
    agentOptions?: { provider?: string, model?: string, reasoningEffort?: string }
  }): Promise<{ agent?: { id?: string } } | undefined>
}

/**
 * Host session controller: the platform's own new-conversation path.
 *
 * `create` resolves the directory from the project, records the default model
 * route, composes the Agent preset, and attaches the Session to that project.
 * Reproducing all of that by hand is what left Sessions projectless and
 * unroutable.
 */
export interface SessionControllerLike {
  create?(request: {
    workspaceId?: string
    cwd?: string
    sessionId?: string
    agentPreset?: string
  }): Promise<{ sessionId?: string, agentPreset?: string } | undefined>
  rename?(request: { sessionId: string, title: string }): Promise<unknown>
  selectModel?(request: { sessionId: string, provider: string, model: string, reasoningEffort?: string }): Promise<unknown>
}

/** Host-wide default route, used when the source Session recorded none. */
export interface AgentDefaultModelLike {
  currentSelection?(): { provider: string, model: string, reasoningEffort?: unknown }
}

/** One Session's recorded model choice, as the projection exposes it. */
export interface ModelSelectionStateLike {
  lastUsed?: { provider?: string, model?: string, reasoningEffort?: unknown } | null
  pending?: { provider?: string, model?: string, reasoningEffort?: unknown } | null
}

/** The agent whose Session owns the work. */
export interface AgentLike {
  readonly session: SessionLike
}

/** One selectable answer offered to the human. */
export interface AskUserQuestionOption {
  label: string
  description?: string
}

/** One question in a structured request, as the Host displays it. */
export interface AskUserQuestionItem {
  /** Stable caller-provided id, echoed in the answer. */
  id: string
  question: string
  /** Supporting detail shown with the question but kept out of the options. */
  detail?: string
  /** Short heading or group label. */
  header?: string
  /** Choices the UI can render as a menu. */
  options?: AskUserQuestionOption[]
  /** Whether more than one option may be selected; defaults to single-select. */
  multiSelect?: boolean
}

/** One answered question. Empty `selected` and no `custom` means the human skipped it. */
export interface AskUserQuestionAnswerItem {
  id: string
  selected: string[]
  custom?: string
}

/** A complete answer batch, one item per asked question. */
export interface AskUserQuestionAnswer {
  answers: AskUserQuestionAnswerItem[]
}

/** A structured question request bound to the live agent asking it. */
export interface AskUserQuestionRequest {
  questions: AskUserQuestionItem[]
  agent: AgentLike
  signal?: AbortSignal
}

/** Answer when the human replied inside the window, otherwise the unanswered wait. */
export type TimedUserQuestionResult = AskUserQuestionAnswer | { pending: true, callId: string }

/**
 * Host structured-question service (`userQuestions`).
 *
 * Only the timed form is modelled: the panel never asks, and a question that
 * outlives the window stays answerable as a later message rather than as this
 * call's return value.
 */
export interface UserQuestionsServiceLike {
  askTimed(request: AskUserQuestionRequest, callId: string, timeoutMs: number): Promise<TimedUserQuestionResult>
}

/** Execution identity handed to one tool body. */
export interface ToolRunContext {
  readonly signal: AbortSignal
  readonly agent?: AgentLike
  /** Tool call identity the Host needs to key a timed question wait. */
  readonly callId?: string
}

/** Tool definition shape the registry accepts. */
export interface ToolDefinitionLike {
  readonly name: string
  readonly description: string
  readonly parameters: JsonSchemaNode
  readonly output: {
    readonly schema: JsonSchemaNode
    render(args: unknown, value: unknown): TextBlock[]
  }
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>
}

/** Tool registry contribution point. */
export interface ToolsServiceLike {
  register(definition: ToolDefinitionLike): () => void
}

/** Session working directory seam. */
export interface WorkingDirectoryServiceLike {
  /** Committed directory of a Session, without filesystem I/O. */
  get(session: SessionLike): string
  ensure(agent: AgentLike, signal?: AbortSignal): Promise<string>
  set(agent: AgentLike, path: string, signal?: AbortSignal): Promise<string>
}

/** System prompt contribution point. */
export interface SystemPromptServiceLike {
  section(section: { name: string; order: number; text: string }): unknown
}

/** Session record facts the panel route reads. */
export interface SessionRecordLike {
  readonly header?: { readonly cwd?: string, readonly parentSession?: string }
  readonly cwd?: string
  /** Model-visible history, used to summarize the previous Session on migration. */
  deriveMessages?(): readonly { role?: string, content?: unknown }[]
}

/** One Session record as the session-query service lists it. */
export interface QueriedSessionLike {
  readonly header: {
    readonly id?: string
    readonly origin?: string
    readonly cwd?: string
    /** Session this one was created from; how an older migration is recovered. */
    readonly parentSession?: string
  }
}

/** Title snapshot returned by `readTitleSnapshots`. */
export interface TitleSnapshotLike {
  readonly title?: string
}

/**
 * Session query seam (`ctx.sessionQuery`): lists Sessions and reads their
 * titles in bulk. Titles are not part of the Session header.
 */
export interface SessionQueryServiceLike {
  listSessions(): Promise<readonly QueriedSessionLike[]>
  readTitleSnapshots(ids: readonly string[]): Promise<Map<string, TitleSnapshotLike | undefined> | Record<string, TitleSnapshotLike | undefined>>
}

/**
 * Optional session-title seam (`ctx.sessionTitle`).
 *
 * The Host mounts it only when the session-title plugin is present, so it is
 * read through `ctx.get('sessionTitle')` rather than an `inject` dependency.
 */
export interface SessionTitleServiceLike {
  get(session: unknown): { title?: string, source?: unknown } | undefined
  /** Accept an explicit user title; appends the event the log format requires. */
  rename?(session: unknown, title: string): { title?: string } | undefined
}

/** Session registry used to resolve the project directory of a browser panel. */
export interface SessionsServiceLike {
  get(id: string): SessionRecordLike | undefined
}

/** One prefix route the Host web server accepts. */
export interface WebRouteLike {
  readonly kind: 'prefix'
  readonly path: string
  handler(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): void | Promise<void>
}

/** Host web server contribution point. */
export interface WebServerServiceLike {
  register(route: WebRouteLike): () => void
}

/** One row of the profile's plugin configuration. */
export interface ConfigEditorEntryLike {
  readonly options?: { readonly id?: string }
}

/** One inherited/override pair from the configuration editor. */
export interface ConfigEditorRowLike {
  readonly entry: ConfigEditorEntryLike
  readonly inherited: Record<string, unknown>
  readonly override: Record<string, unknown>
}

/** Profile configuration editor: reads effective config and writes the patch. */
export interface ConfigEditorServiceLike {
  entries(): readonly ConfigEditorEntryLike[]
  configuration(): readonly ConfigEditorRowLike[]
  edit(
    entry: unknown,
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void>
}

/** Credential status, never the value. */
export interface CredentialStatusLike {
  configured: boolean
  source?: string
  writable: boolean
  masked?: string
}

/** Resolved credential value and its source. */
export interface ResolvedCredentialLike {
  value: string
  source?: string
}

/** Credential seam: resolve, describe, store, and remove one reference. */
export interface CredentialsServiceLike {
  resolve(ref: string): Promise<ResolvedCredentialLike | undefined>
  describe(ref: string): Promise<CredentialStatusLike>
  set(ref: string, value: string): Promise<void>
  unset(ref: string): Promise<void>
}

/** Plugin context: the services declared in `inject`, plus optional Host services. */
export interface WorkbenchContext {
  readonly tools: ToolsServiceLike
  readonly workingDirectory: WorkingDirectoryServiceLike
  readonly systemPrompt: SystemPromptServiceLike
  /** Present in Web and Desktop profiles; absent in headless ones. */
  readonly webServer?: WebServerServiceLike
  /** Present wherever Sessions exist; used only by the panel routes. */
  readonly sessions?: SessionsServiceLike
  /** Present in profile applications; the settings page writes through it. */
  readonly configEditor?: ConfigEditorServiceLike
  /** Present in the product composition; Gitee token storage goes through it. */
  readonly credentials?: CredentialsServiceLike
  /** Live agents; the migration tool re-points their working directories. */
  readonly agents?: AgentsServiceLike
  /** Structured questions; absent in profiles without a connected answerer. */
  readonly userQuestions?: UserQuestionsServiceLike
  /** Read an optional service without declaring it as a dependency. */
  readonly get?: (name: string) => unknown
  /** Cordis effect scope; registrations are removed with the plugin. */
  effect?(callback: () => (() => void) | void, label?: string): void
  /**
   * Start a child plugin whose dependencies are declared here, so an optional
   * Host service can be used without deactivating the whole bundle where it is
   * absent (headless profiles have no web server).
   */
  inject?(dependencies: readonly string[], callback: (scoped: WorkbenchContext) => void): unknown
}
