/**
 * Data contract shared by the Host route and the Web panel.
 *
 * Types only: both sides import this module with `import type`, so neither the
 * browser bundle nor the Host plugin gains a runtime dependency on it.
 */

/** Document kinds the panel groups by. */
export type PanelDocKind = 'index' | 'prd' | 'design' | 'review' | 'qa' | 'bug' | 'note'

/** One document inside a workspace's docs directory. */
export interface PanelDoc {
  /** Path relative to the workspace directory, always with `/` separators. */
  path: string
  kind: PanelDocKind
  /** Short display label, such as the PR number for a review. */
  label: string
  /** PR identifier for review and QA documents. */
  pr?: string
  /** Reviewer or verifier label. */
  author?: string
}

/** One repository worktree of a workspace. */
export interface PanelRepo {
  /** Worktree slot/directory name. */
  name: string
  /** Real repository name when the slot differs. */
  repository?: string
  path: string
  branch: string
  dirty: boolean
  /** Live Sessions whose working directory is inside this worktree. */
  sessions?: string[]
  /** Configured integration/release branch, when any. */
  integrationBranch?: string
  /**
   * `contract` for a contract repository: its changes leave through their own
   * short-lived branch and tag instead of this Workspace's release flow.
   */
  kind?: 'contract'
  /** Relationship between the feature branch and the release branch. */
  release?: PanelRelease
}

/** Read-only relationship between the feature branch and its release branch. */
export interface PanelRelease {
  branch?: string
  state: 'direct' | 'same' | 'missing' | 'merged' | 'pending'
  ahead?: number
  behind?: number
}

/** One read-only reference repository pinned to a branch. */
export interface PanelReference {
  slot: string
  branch: string
  ref: string
  path: string
  head?: string
  present: boolean
}

/** One worktrees directory (a workspace). */
export interface PanelWorkspace {
  name: string
  dir: string
  repos: PanelRepo[]
  docs: PanelDoc[]
  /** Live Sessions whose working directory is inside this workspace (filled by the Host). */
  sessions?: string[]
  /** Session that owns this Workspace, when another live Session has it bound. */
  owner?: string
  /**
   * Sessions of the DSH project registered for `dir`, when one exists.
   *
   * A Workspace path is a project path: the platform groups Sessions by that
   * directory, so only those Sessions genuinely belong to it.
   */
  projectSessions?: string[]
  /** Read-only reference repositories attached to this Workspace. */
  references?: PanelReference[]
}

/**
 * One Workspace as the list knows it.
 *
 * The first paint only needs enough to draw a card header: the name, how many
 * worktrees it holds, their branches, who owns it, and which Sessions work in
 * it. The repository table, documents, uncommitted state, and integration state
 * belong to the detail query, so opening a panel never pays for them.
 */
export interface PanelWorkspaceSummary {
  name: string
  dir: string
  /** How many repository worktrees the Workspace holds. */
  repoCount: number
  /** Distinct branches of those worktrees, in directory order. */
  branches: string[]
  /** Live Sessions whose working directory is inside this Workspace. */
  sessions?: string[]
  /** Session that owns this Workspace, when another live Session has it bound. */
  owner?: string
  /** Sessions of the DSH project registered for `dir`, when one exists. */
  projectSessions?: string[]
}

/**
 * One Workspace's detail: the repository table, documents, and Git state.
 *
 * Served by `GET /workspace/api/workspaces/<slot>`, the request a card makes
 * when it is expanded.
 */
export interface PanelWorkspaceDetail {
  root: string
  workspace: PanelWorkspace
  /** id → title for the Sessions this Workspace mentions, when the Host exposes titles. */
  sessionTitles?: Record<string, string>
  warnings: string[]
  /** ISO timestamp of the scan that produced this value. */
  scannedAt: string
  /** Version of the Host half that produced this payload. */
  pluginVersion?: string
}

/** One piece of basic information a Workspace still owes. */
export interface PanelCompletenessItem {
  /** An `AGENTS.md` slot key, or `workspace.repos` for the repository table. */
  key: string
  /** Short Chinese label the panel lists and the tooltip shows. */
  label: string
}

/**
 * How much of a Workspace's basic information nobody has answered yet.
 *
 * Read from the two files that own the facts — the slots in `AGENTS.md` and the
 * repository table in `WORKSPACE.md` — on every request, so it carries no
 * version and no stored state. `count` 0 means there is nothing to show.
 */
export interface PanelCompleteness {
  workspace: string
  /** How many items are missing; the panel hides the badge at 0. */
  count: number
  missing: PanelCompletenessItem[]
  /** ISO timestamp of the read that produced this value. */
  scannedAt: string
}

/** A worktree that still sits directly in the project root. */
export interface PanelLegacy {
  repo: string
  path: string
  branch: string
}

/** Result of the explicit `扫描遗留工作树` action. */
export interface PanelLegacyScan {
  root: string
  /** Stray worktrees parked directly in the project root. */
  legacy: PanelLegacy[]
  /** ISO timestamp of the scan that produced these rows, not of this response. */
  scannedAt: string
  /** Whether the rows came from the on-disk cache instead of a new walk. */
  cached: boolean
}

/** One scan of a project root. */
export interface PanelSnapshot {
  root: string
  /** Best-effort human name of the Session the panel reflects, when the Host exposes one. */
  sessionLabel?: string
  /** id → title for the Sessions shown on the panel, when the Host exposes titles. */
  sessionTitles?: Record<string, string>
  /** Where the Session title came from, for troubleshooting. */
  titleSource?: 'sessionQuery' | 'sessionTitle' | 'sessionLog' | 'overviewCache' | 'record' | 'none'
  /** Version of the Host half that produced this payload. */
  pluginVersion?: string
  /** Why a Session title could not be resolved, for troubleshooting. */
  titleDebug?: {
    hasSessionQuery: boolean
    sessionQueryMethods: string[]
    hasSessionTitle: boolean
    overviewCacheEntries: number
    error?: string
  }
  /** Lightweight cards: the detail of a Workspace is a separate request. */
  workspaces: PanelWorkspaceSummary[]
  warnings: string[]
  /** Workspace the requesting Session is working in, or an empty string when unbound. */
  boundWorkspace: string
  /** Repository inside that workspace, or an empty string at the workspace level. */
  boundRepo: string
  /** ISO timestamp of the scan that produced this value. */
  scannedAt: string
  /** Whether the scan stopped at one of its limits. */
  truncated: boolean
}

/** One document's content, bounded by the route. */
export interface PanelDocument {
  /** Path relative to the workspace directory. */
  path: string
  text: string
  bytes: number
  truncated: boolean
}

/** Route envelope: HTTP is always 200 and the client reads this shape. */
export interface ApiEnvelope<T> {
  ok: boolean
  value?: T
  error?: string
}
/** One pull request offered by the panel's Gitee column. */
export interface PanelPull {
  number: number
  title: string
  /** Gitee state: `open`, `merged`, `closed`, and other API values as-is. */
  state: string
  branch: string
  /** Target (base) branch, used for the local diff. */
  base: string
  url: string
  updatedAt: string
}

/** Pull requests of one repository worktree of a workspace. */
export interface PanelRepoPulls {
  repo: string
  /** Gitee instance host, or an empty string when the remote could not be parsed. */
  host: string
  /** `owner/repo`, or an empty string when the remote is not a Gitee repository. */
  ownerRepo: string
  branch: string
  pulls: PanelPull[]
  /** Why this repository has no pull list. */
  error?: string
}

/** Pull requests of one workspace. */
export interface PanelFeaturePulls {
  workspace: string
  repos: PanelRepoPulls[]
}

/** One Gitee scan across the project. */
export interface PanelPulls {
  tokenConfigured: boolean
  workspaces: PanelFeaturePulls[]
  notes: string[]
  scannedAt: string
}

/** Editable plugin configuration exposed by the settings page. */
export interface WorkbenchConfigValues {
  root: string
  branchPrefix: string
  docsDir: string
  promptSection: boolean
  autoEnter: boolean
  gitTimeoutMs: number
  /** How many Git processes may run at once. */
  gitConcurrency: number
  /** Gitee instances (host names) whose remotes get a PR column. */
  giteeHosts: string[]
  /** GitHub instances (host names) whose remotes get a PR column. */
  githubHosts: string[]
}

/** Credential status the settings page can show without the value. */
export interface GiteeTokenStatus {
  /** Gitee instance this token belongs to. */
  host: string
  configured: boolean
  source?: string
  writable: boolean
  masked?: string
}

/** Settings page payload. */
export interface SettingsSnapshot {
  config: WorkbenchConfigValues
  defaults: WorkbenchConfigValues
  /** Whether the profile patch currently overrides any field. */
  overridden: boolean
  /** One status per configured Gitee instance. */
  tokens: GiteeTokenStatus[]
}


/** A main checkout directly under the project root, offered by the create form. */
export interface LocalRepository {
  name: string
  path: string
  /** `origin` URL, or an empty string when the checkout has none. */
  origin: string
  /** Parent folder under the project root, or an empty string for a root checkout. */
  group: string
  /** Default trunk (`origin/HEAD` → `main` → `master`); the base a new worktree starts from. */
  defaultBranch?: string
  /** Branch currently checked out in the main checkout. */
  currentBranch?: string
  /** Whether the main checkout has uncommitted changes (they stay behind, not copied). */
  dirty: boolean
  /** Commits the checkout is behind `origin/<default>`; undefined without a remote ref. */
  behind?: number
  /** Commits the checkout is ahead of `origin/<default>`; undefined without a remote ref. */
  ahead?: number
  /** Local branches plus `origin/*`; the create form offers these as the base branch. */
  branches: string[]
}
