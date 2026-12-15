/**
 * Model-facing tools of the workspace workbench.
 *
 * Definitions are assembled here instead of through `defineTool` so the bundle
 * has no runtime import from the running installation; the registry only
 * requires `{ output: { schema, render } }` beside name, description,
 * parameters, and execute.
 */

import { join } from 'node:path'
import type { WorkbenchSettings } from './config.js'
import type {
  AgentsServiceLike,
  JsonSchemaNode,
  TextBlock,
  ToolDefinitionLike,
  ToolRunContext,
  WorkbenchContext,
} from './dsh.js'
import { migrateLegacyWorktrees } from './migrate.js'
import type { MigrateArgs, MigrateResult } from './migrate.js'
import { runInterview, summarizeInterview, userQuestionsOf } from './interview.js'
import type { InterviewResult } from './interview.js'
import { ensureDocsTree, syncWorkspaceIndex, writeDoc } from './docs.js'
import { DOC_KINDS, requireWorkspaceName, workspacePath } from './layout.js'
import { invalidatePanel } from './panel-data.js'
import { addReference, refreshReference, removeReference, type ReferenceInput, type ReferenceOutcome } from './refs.js'
import { refreshIntegrationStatus, releaseStatus } from './integration.js'
import { setIntegrationBranch, setIntegrationBranchAll } from './workspace-manifest.js'
import type { DocKind } from './layout.js'
import {
  adoptWorktree,
  createFeature,
  listFeatures,
  removeFeatureWorktrees,
  removeWorktree,
  resolveRoot,
  scanProject,
} from './workspaces.js'
import type { RemoveFeatureArgs, RemoveFeatureResult } from './workspaces.js'
import { boundWorkspaceName } from './bound.js'
import type {
  AdoptResult,
  CreateArgs,
  CreateResult,
  ListResult,
  RemoveResult,
} from './workspaces.js'

/** Worktree statuses reported by `workspace_create`. */
const REPO_STATUSES = ['created', 'attached', 'exists', 'failed'] as const

/** Repository row schema shared by create results. */
const REPO_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', description: 'Real repository name.' },
    slot: { type: 'string', description: 'Worktree directory name inside the workspace.' },
    status: { type: 'string', enum: [...REPO_STATUSES], description: 'What happened to this worktree.' },
    path: { type: 'string', description: 'Absolute worktree path.' },
    branch: { type: 'string', description: 'Branch checked out in the worktree.' },
    source: { type: 'string', description: 'Main checkout the worktree came from.' },
    error: { type: 'string', description: 'Failure detail for status failed.' },
    occupied: { type: 'string', description: 'Existing worktree that already holds the requested branch.' },
  },
  required: ['name', 'status', 'path', 'branch', 'source'],
}

/** Reference repository schema (read-only, fixed branch). */
const REFERENCE_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    slot: { type: 'string', description: 'Directory name under <workspace>/refs.' },
    branch: { type: 'string', description: 'Pinned branch; never created.' },
    ref: { type: 'string', description: 'Resolved revision, usually origin/<branch>.' },
    path: { type: 'string', description: 'Absolute reference directory.' },
    head: { type: 'string', description: 'Short HEAD commit, when readable.' },
    present: { type: 'boolean', description: 'Whether the directory still exists.' },
    status: { type: 'string', enum: ['added', 'refreshed'], description: 'What this call did.' },
  },
  required: ['slot', 'branch', 'ref', 'path', 'present'],
}

/** Integration/release status schema. */
const RELEASE_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    branch: { type: 'string', description: 'Configured integration branch, when any.' },
    state: {
      type: 'string',
      enum: ['direct', 'same', 'missing', 'merged', 'pending'],
      description: 'direct = release the feature branch itself; missing = origin/<branch> absent; pending = not merged yet.',
    },
    ahead: { type: 'number', description: 'Commits on the feature branch that the release branch lacks.' },
    behind: { type: 'number', description: 'Commits on the release branch that the feature branch lacks.' },
  },
  required: ['state'],
}

/** Docs summary schema. */
const DOCS_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    dir: { type: 'string', description: 'Absolute docs directory.' },
    files: { type: 'array', items: { type: 'string' }, description: 'Markdown files relative to the workspace directory.' },
  },
  required: ['dir', 'files'],
}

/** One tool contributed by this bundle. */
interface ToolSpec<Args, Value> {
  name: string
  description: string
  parameters: JsonSchemaNode
  output: {
    schema: JsonSchemaNode
    render(value: Value): string
  }
  execute(args: Args, exec: ToolRunContext): Promise<Value>
}

/**
 * Build a tool definition object the registry accepts.
 * @param spec - schema, renderer, and execution body for one tool.
 * @returns a complete tool definition.
 */
function tool<Args, Value>(spec: ToolSpec<Args, Value>): ToolDefinitionLike {
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: {
      schema: spec.output.schema,
      render(args: unknown, value: unknown): TextBlock[] {
        return [{ type: 'text', text: spec.output.render(value as Value) }]
      },
    },
    async execute(args: unknown, exec: ToolRunContext): Promise<unknown> {
      if (exec.agent === undefined) throw new Error(`${spec.name} requires an agent Session`)
      return spec.execute(args as Args, exec)
    },
  }
}

/**
 * Format a created workspace result for the transcript.
 * @param value - canonical tool result.
 * @returns readable summary text.
 */
function renderCreate(value: CreateResult): string {
  const lines = [`workspace ${value.workspace} → ${value.workspaceDir}`]
  for (const repo of value.repos) {
    if (repo.status === 'failed') lines.push(`failed ${repo.slot} (${repo.name}): ${repo.error ?? 'unknown error'}`)
    else lines.push(`${repo.status} ${repo.slot} (${repo.name}) → ${repo.branch} (${repo.path})`)
  }
  for (const reference of value.references ?? []) {
    lines.push(`reference ${reference.slot} → ${reference.ref} (${reference.path})`)
  }
  lines.push(`docs: ${value.docs.files.length} file(s) under ${value.docs.dir}`)
  lines.push(`index: ${value.workspaceFile}`)
  if (value.interview !== undefined) {
    lines.push(value.interview.pending
      ? 'interview: 问答超时（10 分钟），本次未回填'
      : `interview: 问了 ${String(value.interview.asked)} 项，回填 ${String(value.interview.filled.length)} 项`)
  }
  if (value.entered !== '') lines.push(`entered: ${value.entered}`)
  for (const warning of value.warnings) lines.push(`warning: ${warning}`)
  return lines.join('\n')
}

/**
 * Format a workspace listing for the transcript.
 * @param value - canonical tool result.
 * @returns readable summary text.
 */
/** Human labels for release states. */
const RELEASE_LABEL: Record<string, string> = {
  direct: '直接发布',
  same: '无需合并',
  missing: '远端不存在',
  merged: '已合入',
  pending: '待合并',
}

function renderList(value: ListResult): string {
  if (value.workspaces.length === 0 && value.legacy.length === 0) {
    return `no Workspace directories under ${value.root}`
  }
  const lines = [`project: ${value.root}`]
  for (const workspace of value.workspaces) {
    lines.push(`${workspace.name} (${workspace.repos.length} repo(s), ${workspace.docs.length} doc(s)) ${workspace.dir}`)
    for (const repo of workspace.repos) {
      const dirty = repo.dirty === true ? ' dirty' : ''
      const release = repo.release === undefined || repo.release.state === 'direct'
        ? ' · 直接发布'
        : repo.release.state === 'same'
          ? ' · 无需合并'
          : ` → ${repo.release.branch ?? '?'} · ${RELEASE_LABEL[repo.release.state]}`
            + (repo.release.ahead === undefined ? '' : ` (领先 ${repo.release.ahead} / 落后 ${repo.release.behind ?? 0})`)
      lines.push(`  ${repo.name} [${repo.branch === '' ? 'detached' : repo.branch}]${dirty}${release} ${repo.path}`)
    }
    for (const reference of workspace.references ?? []) {
      lines.push(`  ref ${reference.slot} [${reference.branch}]${reference.present ? '' : ' (missing)'} ${reference.path}`)
    }
  }
  if (value.legacy.length > 0) {
    lines.push(`legacy worktrees directly in the project (${value.legacy.length}): adopt them with workspace_adopt`)
    for (const item of value.legacy) lines.push(`  ${item.repo} [${item.branch === '' ? 'detached' : item.branch}] ${item.path}`)
  }
  for (const warning of value.warnings) lines.push(`warning: ${warning}`)
  return lines.join('\n')
}

/** Arguments of `workspace_create`: the create call plus the interview switch. */
interface CreateToolArgs extends CreateArgs {
  /** Ask the basic-info questions after creating; defaults to true. */
  interview?: boolean
}

/** Arguments of `workspace_docs_write`. */
interface DocsWriteArgs {
  workspace?: string
  kind: DocKind
  title: string
  content: string
  pr?: string
  author?: string
  mode?: 'append' | 'overwrite'
}

/** Result of `workspace_docs_write`. */
interface DocsWriteResult {
  ok: boolean
  workspace: string
  path: string
  relativePath: string
  created: boolean
  appended: boolean
  docs: string[]
  workspaceFile: string
}

/** Arguments of `workspace_configure`. */
interface ConfigureArgs {
  action: 'add-reference' | 'remove-reference' | 'refresh-reference'
    | 'set-integration' | 'clear-integration' | 'apply-integration-all' | 'refresh-integration'
  workspace?: string
  slot?: string
  name?: string
  source?: string
  branch?: string
}

/** Result of `workspace_configure`. */
interface ConfigureResult {
  ok: boolean
  action: string
  workspace: string
  reference?: ReferenceOutcome
  release?: { branch?: string, state: 'direct' | 'same' | 'missing' | 'merged' | 'pending', ahead?: number, behind?: number }
  warnings: string[]
}

/** Arguments of `workspace_list`. */
interface ListArgs {
  workspace?: string
  status?: boolean
  scope?: 'project' | 'session'
}

/**
 * Register all tools on `ctx.tools`.
 * @param ctx - plugin context.
 * @param settings - normalized plugin settings.
 */
export function registerTools(ctx: WorkbenchContext, settings: WorkbenchSettings): void {
  ctx.tools.register(tool<CreateToolArgs, CreateResult>({
    name: 'workspace_create',
    description:
      'Create one Workspace directory for a requirement that needs its own branch or spans several repositories, '
      + 'then put each repository\'s worktree inside it as <workspace>/<repo>, keeping the repository name. '
      + 'Use it instead of creating sibling checkouts such as <repo>-<workspace> or scattering worktrees in the project root. '
      + 'It also scaffolds <workspace>/docs (prd.md, pr/, bugs/) and the WORKSPACE.md index. '
      + 'An existing worktree or branch is reused, and failures are reported per repository so the rest still proceed. '
      + 'A repository may be given as a local checkout path or a Git URL (Gitee included): a URL reuses '
      + '<project>/<repo> when that directory is already a checkout or bare repository (fetching it '
      + 'first), and is cloned there when missing. Pass repos: [] to create a docs-only Workspace for an '
      + 'investigation, then add repositories later with the same tool. Entering a worktree binds this Session to '
      + 'the Workspace. By default it then asks the basic-info questions that fill the Workspace AGENTS.md, so the '
      + 'human answers once; pass interview: false to skip that. Returns each worktree path and branch.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace directory name under the session project, such as feat-dcu-mlu. Created when missing.',
        },
        repos: {
          type: 'array',
          description: 'Repositories to check out; omit or pass [] for a docs-only Workspace. Each keeps its own name as the worktree directory name.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string', description: 'Real repository name. May be omitted when source is a URL, then it comes from the URL tail.' },
              slot: { type: 'string', description: 'Worktree directory name inside the workspace. Defaults to name. Use this for multiple worktrees from one repository.' },
              source: { type: 'string', description: 'Existing main checkout path or a Git URL (https/ssh/git/file). A URL reuses a checkout or bare repository at <project>/<name> (fetching it first); a missing or empty directory is cloned there. Defaults to <project>/<name>.' },
              branch: { type: 'string', description: 'Branch to use. Defaults to <kind>/<workspace without prefix>.' },
              base: { type: 'string', description: 'Commit or branch the new branch starts from. Defaults to the fetched origin/<trunk> when fetch is on, otherwise the local trunk, falling back to HEAD.' },
              integrationBranch: { type: 'string', description: 'Optional shared integration/release branch for this repository (e.g. dev). Omit to release the feature branch directly.' },
              kind: { type: 'string', enum: ['dev', 'contract'], description: 'Use "contract" for an interface-contract repository: it is writable but released by its own short-lived branch and tag, not with this Workspace.' },
            },
            required: ['name'],
          },
        },
        refs: {
          type: 'array',
          description: 'Read-only reference repositories (another repo to read while developing). Each pins one existing branch; no branch is created and they never take part in PRs or releases.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string', description: 'Repository name; derived from source when omitted.' },
              slot: { type: 'string', description: 'Directory name under <workspace>/refs. Defaults to name.' },
              source: { type: 'string', description: 'Local checkout path or Git URL.' },
              branch: { type: 'string', description: 'Existing branch to pin (remote branch preferred). Never created.' },
            },
            required: ['branch'],
          },
        },
        enter: {
          type: 'string',
          description: 'Repository name to cd into after creation; entering a worktree binds this Session to the workspace. Omit to stay put unless autoEnter is configured.',
        },
        docs: {
          type: 'boolean',
          description: 'Whether to scaffold the docs tree. Defaults to true.',
        },
        fetch: {
          type: 'boolean',
          description: 'Fetch origin before creating, so the base follows the remote trunk. Defaults to true; pass false for an offline run (a failed fetch is non-fatal either way).',
        },
        interview: {
          type: 'boolean',
          description: 'Ask the basic-info questions (AGENTS.md slots) right after creating. Defaults to true; pass false to skip.',
        },
      },
      required: ['workspace'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          root: { type: 'string' },
          workspace: { type: 'string' },
          workspaceDir: { type: 'string' },
          workspaceFile: { type: 'string' },
          repos: { type: 'array', items: REPO_SCHEMA },
          references: { type: 'array', items: REFERENCE_SCHEMA },
          docs: DOCS_SCHEMA,
          interview: {
            type: 'object',
            additionalProperties: false,
            properties: {
              asked: { type: 'number' },
              pending: { type: 'boolean' },
              filled: { type: 'array', items: { type: 'string' } },
              skipped: { type: 'array', items: { type: 'string' } },
              answered: { type: 'array', items: { type: 'string' } },
            },
            required: ['asked', 'pending', 'filled', 'skipped', 'answered'],
            description: 'Create-time basic-info interview; absent when it was skipped or unavailable.',
          },
          entered: { type: 'string' },
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: ['ok', 'root', 'workspace', 'workspaceDir', 'workspaceFile', 'repos', 'docs', 'entered', 'warnings'],
      },
      render: renderCreate,
    },
    execute: async (args, exec) => {
      const result = await createFeature(ctx, settings, exec, args)
      invalidatePanel(result.root)
      if (args.interview === false || userQuestionsOf(ctx) === undefined) return result
      if (exec.callId === undefined || exec.agent === undefined) {
        return { ...result, warnings: [...result.warnings, '问答需要工具调用 id（callId），本次未发起'] }
      }
      try {
        const outcome = await runInterview(ctx, settings, exec, {
          root: result.root,
          workspace: result.workspace,
          workspaceDir: result.workspaceDir,
        })
        invalidatePanel(result.root)
        return { ...result, interview: summarizeInterview(outcome) }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { ...result, warnings: [...result.warnings, `问答未完成：${message}`] }
      }
    },
  }))

  ctx.tools.register(tool<ConfigureArgs, ConfigureResult>({
    name: 'workspace_configure',
    description:
      'Change a Workspace after creation: attach/remove/refresh read-only reference repositories (another repo to read; '
      + 'one existing branch pinned, no branch created), or set the optional integration/release branch per development '
      + 'repository (a shared branch such as dev that feature branches merge into). The tool never creates, merges, or '
      + 'pushes branches; refresh only fetches the reference branch.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: [
            'add-reference', 'remove-reference', 'refresh-reference',
            'set-integration', 'clear-integration', 'apply-integration-all', 'refresh-integration',
          ],
          description: 'What to change.',
        },
        workspace: { type: 'string', description: 'Workspace name. Omit to use the Workspace this Session is working in.' },
        slot: { type: 'string', description: 'Reference slot or development repository slot, depending on the action.' },
        name: { type: 'string', description: 'Reference repository name (add-reference).' },
        source: { type: 'string', description: 'Reference local path or Git URL (add-reference).' },
        branch: { type: 'string', description: 'Existing reference branch, or the integration branch to set.' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          workspace: { type: 'string' },
          reference: REFERENCE_SCHEMA,
          release: RELEASE_SCHEMA,
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: ['ok', 'action', 'workspace', 'warnings'],
      },
      render: value => `workspace ${value.workspace}: ${value.action}`
        + (value.reference === undefined ? '' : ` ${value.reference.slot} → ${value.reference.ref}`)
        + (value.release === undefined ? '' : ` release ${value.release.state}`)
        + (value.warnings.length === 0 ? '' : `\n${value.warnings.join('\n')}`),
    },
    execute: async (args, exec) => {
      const root = await resolveRoot(ctx, settings, exec)
      const workspace = args.workspace !== undefined && args.workspace.trim() !== ''
        ? requireWorkspaceName(args.workspace)
        : await boundWorkspaceName(ctx, root, exec.agent)
      if (workspace === undefined) {
        throw new Error('无法确定 Workspace：传入 workspace，或先用 working_directory 进入 <Workspace>/<repo> 目录')
      }
      const workspaceDir = workspacePath(root, workspace)
      const warnings: string[] = []
      let reference: ReferenceOutcome | undefined
      let release: ConfigureResult['release']
      if (args.action === 'add-reference') {
        if (args.branch === undefined || args.branch.trim() === '') throw new Error('add-reference 需要 branch（已存在的分支，不会新建）')
        reference = await addReference(root, settings, exec, workspace, {
          ...(args.name === undefined ? {} : { name: args.name }),
          ...(args.source === undefined ? {} : { source: args.source }),
          ...(args.slot === undefined ? {} : { slot: args.slot }),
          branch: args.branch.trim(),
        } satisfies ReferenceInput)
      } else if (args.action === 'remove-reference' || args.action === 'refresh-reference') {
        if (args.slot === undefined || args.slot.trim() === '') throw new Error(`${args.action} 需要 slot`)
        if (args.action === 'remove-reference') await removeReference(root, settings, exec, workspace, args.slot.trim())
        else reference = await refreshReference(root, settings, exec, workspace, args.slot.trim())
      } else if (args.action === 'set-integration') {
        if (args.slot === undefined || args.slot.trim() === '') throw new Error('set-integration 需要 slot（开发仓库目录名）')
        if (args.branch === undefined || args.branch.trim() === '') throw new Error('set-integration 需要 branch')
        await setIntegrationBranch(workspaceDir, args.slot.trim(), args.branch.trim())
        const target = join(workspaceDir, args.slot.trim())
        release = await releaseStatus(target, { signal: exec.signal, timeoutMs: settings.gitTimeoutMs }, args.branch.trim())
      } else if (args.action === 'clear-integration') {
        if (args.slot === undefined || args.slot.trim() === '') throw new Error('clear-integration 需要 slot')
        await setIntegrationBranch(workspaceDir, args.slot.trim(), undefined)
        release = { state: 'direct' }
      } else if (args.action === 'refresh-integration') {
        if (args.slot === undefined || args.slot.trim() === '') throw new Error('refresh-integration 需要 slot')
        release = await refreshIntegrationStatus(root, settings, exec, workspace, args.slot.trim())
      } else {
        if (args.branch === undefined || args.branch.trim() === '') throw new Error('apply-integration-all 需要 branch')
        const scan = await scanProject(root, settings, { signal: exec.signal, includeLegacy: false })
        const target = scan.workspaces.find(candidate => candidate.name === workspace)
        if (target === undefined) throw new Error(`Workspace 不存在：${workspace}`)
        const slots = target.repos.map(repo => repo.name)
        await setIntegrationBranchAll(workspaceDir, slots, args.branch.trim())
        warnings.push(`已应用到 ${slots.length} 个开发仓库`)
      }
      invalidatePanel(root)
      return {
        ok: true,
        action: args.action,
        workspace,
        ...(reference === undefined ? {} : { reference }),
        ...(release === undefined ? {} : { release }),
        warnings,
      }
    },
  }))

  ctx.tools.register(tool<ListArgs, ListResult>({
    name: 'workspace_list',
    description:
      'List Workspace directories under the session project: each workspace, its repository worktrees with branch and path, '
      + 'and its documents. It also lists legacy worktrees that still sit directly in the project so they can be adopted. '
      + 'Call it before creating a workspace to reuse an existing one, or when locating the Workspace and docs for a bug.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspace: { type: 'string', description: 'Only this workspace directory. Omit to list every workspace.' },
        status: { type: 'boolean', description: 'Include whether each worktree has uncommitted changes. Defaults to false.' },
        scope: {
          type: 'string',
          enum: ['project', 'session'],
          description: 'project lists every Workspace under the project root; session lists only the Workspace this Session is bound to. Defaults to project.',
        },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          root: { type: 'string' },
          workspaces: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string' },
                dir: { type: 'string' },
                repos: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      name: { type: 'string' },
                      repository: { type: 'string', description: 'Real repository behind the worktree slot.' },
                      path: { type: 'string' },
                      branch: { type: 'string' },
                      dirty: { type: 'boolean' },
                      integrationBranch: { type: 'string', description: 'Configured integration/release branch, when any.' },
                      release: RELEASE_SCHEMA,
                    },
                    required: ['name', 'path', 'branch'],
                  },
                },
                docs: { type: 'array', items: { type: 'string' } },
                references: { type: 'array', items: REFERENCE_SCHEMA },
              },
              required: ['name', 'dir', 'repos', 'docs'],
            },
          },
          legacy: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                repo: { type: 'string' },
                path: { type: 'string' },
                branch: { type: 'string' },
              },
              required: ['repo', 'path', 'branch'],
            },
          },
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: ['root', 'workspaces', 'legacy', 'warnings'],
      },
      render: renderList,
    },
    execute: (args, exec) => listFeatures(ctx, settings, exec, args),
  }))

  ctx.tools.register(tool<DocsWriteArgs, DocsWriteResult>({
    name: 'workspace_docs_write',
    description:
      'Write a PRD, design note, PR review finding, QA record, bug detail, or note into a workspace\'s docs directory '
      + 'and refresh its WORKSPACE.md index. Destinations: docs/prd.md, docs/design.md, '
      + 'docs/pr/<pr>/review-<agent>.md, docs/pr/<pr>/qa-<agent>.md, docs/bugs/<date>-<title>.md, docs/notes/<title>.md. '
      + 'Every reviewer agent must pass its own author so findings stay attributable; append mode keeps earlier questions '
      + 'so a later bug hunt can read the full PR discussion.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspace: { type: 'string', description: 'Workspace directory name. Omit to use the workspace this Session is working in.' },
        kind: {
          type: 'string',
          enum: [...DOC_KINDS],
          description: 'Document kind; it decides the destination path.',
        },
        title: { type: 'string', description: 'Section or document title.' },
        content: { type: 'string', description: 'Markdown body to write.' },
        pr: { type: 'string', description: 'PR number or identifier. Required for pr-review and qa.' },
        author: { type: 'string', description: 'Reviewer or verifier label, such as code-review or qa-agent. Defaults to agent.' },
        mode: {
          type: 'string',
          enum: ['append', 'overwrite'],
          description: 'append keeps the existing document and adds a section; overwrite replaces it. Defaults to append.',
        },
      },
      required: ['kind', 'title', 'content'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          workspace: { type: 'string' },
          path: { type: 'string' },
          relativePath: { type: 'string' },
          created: { type: 'boolean' },
          appended: { type: 'boolean' },
          docs: { type: 'array', items: { type: 'string' } },
          workspaceFile: { type: 'string' },
        },
        required: ['ok', 'workspace', 'path', 'relativePath', 'created', 'appended', 'docs', 'workspaceFile'],
      },
      render: value => `wrote ${value.relativePath} (${value.created ? 'created' : value.appended ? 'appended' : 'replaced'})\nindex: ${value.workspaceFile}`,
    },
    execute: async (args, exec) => {
      if (!DOC_KINDS.includes(args.kind)) throw new Error(`kind must be one of ${DOC_KINDS.join(', ')}`)
      if (typeof args.title !== 'string' || args.title.trim() === '') throw new Error('title must be a non-empty string')
      if (typeof args.content !== 'string' || args.content.trim() === '') throw new Error('content must be a non-empty string')
      const root = await resolveRoot(ctx, settings, exec)
      const explicit = typeof args.workspace === 'string' && args.workspace.trim() !== ''
        ? requireWorkspaceName(args.workspace)
        : undefined
      const workspace = explicit ?? await boundWorkspaceName(ctx, root, exec.agent)
      if (workspace === undefined) {
        throw new Error('无法确定本会话 Workspace：传入 workspace，或先用 working_directory 进入 <需求>/<仓库> 目录')
      }
      const workspaceDir = join(root, workspace)
      const written = await writeDoc(workspaceDir, settings, {
        kind: args.kind,
        title: args.title.trim(),
        content: args.content,
        author: args.author,
        pr: args.pr,
        mode: args.mode,
      })
      await ensureDocsTree(workspaceDir, settings, workspace)
      invalidatePanel(root)
      const index = await syncWorkspaceIndex(workspaceDir, settings, workspace, {
        signal: exec.signal,
        timeoutMs: settings.gitTimeoutMs,
      })
      return {
        ok: true,
        workspace,
        path: written.path,
        relativePath: written.relativePath.split('\\').join('/'),
        created: written.created,
        appended: written.appended,
        docs: index.docs,
        workspaceFile: index.path,
      }
    },
  }))

  ctx.tools.register(tool<{ workspace: string; repo: string; force?: boolean; deleteBranch?: boolean }, RemoveResult>({
    name: 'workspace_worktree_remove',
    description:
      'Remove one git worktree from a Workspace after its branch is merged or abandoned. '
      + 'The branch is kept unless deleteBranch is true, and a worktree with uncommitted changes is refused unless force is true. '
      + 'It never touches the main checkout and refreshes the WORKSPACE.md index.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspace: { type: 'string', description: 'Workspace directory name. Omit to use the workspace this Session is working in.' },
        repo: { type: 'string', description: 'Worktree slot/directory name inside the workspace directory.' },
        force: { type: 'boolean', description: 'Remove even when the worktree has uncommitted changes.' },
        deleteBranch: { type: 'boolean', description: 'Delete the branch after removing the worktree. Defaults to false.' },
      },
      required: ['workspace', 'repo'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          workspace: { type: 'string' },
          repo: { type: 'string' },
          path: { type: 'string' },
          branch: { type: 'string' },
          removed: { type: 'boolean' },
          branchDeleted: { type: 'boolean' },
          message: { type: 'string' },
        },
        required: ['ok', 'workspace', 'repo', 'path', 'branch', 'removed', 'branchDeleted', 'message'],
      },
      render: value => value.removed
        ? `removed ${value.path}${value.branchDeleted ? ` and branch ${value.branch}` : ''}${value.message === '' ? '' : `\n${value.message}`}`
        : `not removed: ${value.message}`,
    },
    execute: async (args, exec) => {
      const result = await removeWorktree(ctx, settings, exec, args)
      invalidatePanel()
      return result
    },
  }))

  ctx.tools.register(tool<{ workspace: string; path: string; repo?: string }, AdoptResult>({
    name: 'workspace_adopt',
    description:
      'Move an existing Git worktree into a Workspace directory, so scattered checkouts end up under <workspace>/<repo>. '
      + 'The branch and uncommitted changes move with it. Use workspace_list to discover legacy worktrees sitting in the project root.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspace: { type: 'string', description: 'Workspace directory name, created when missing.' },
        path: { type: 'string', description: 'Existing worktree directory to move.' },
        repo: { type: 'string', description: 'Destination repository name. Defaults to the directory name of path.' },
      },
      required: ['workspace', 'path'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          workspace: { type: 'string' },
          repo: { type: 'string' },
          from: { type: 'string' },
          to: { type: 'string' },
          branch: { type: 'string' },
          message: { type: 'string' },
        },
        required: ['ok', 'workspace', 'repo', 'from', 'to', 'branch', 'message'],
      },
      render: value => `moved ${value.from} → ${value.to}${value.branch === '' ? '' : ` [${value.branch}]`}`,
    },
    execute: async (args, exec) => {
      const result = await adoptWorktree(ctx, settings, exec, args)
      invalidatePanel()
      return result
    },
  }))

  ctx.tools.register(tool<RemoveFeatureArgs, RemoveFeatureResult>({
    name: 'workspace_remove',
    description:
      'Remove a whole Workspace directory. mode "worktrees" (default) removes every repository worktree but keeps '
      + 'docs/ and WORKSPACE.md, so PR review history survives; mode "all" additionally deletes the directory. '
      + 'A worktree with uncommitted changes is refused unless force is true, branches are kept unless deleteBranch '
      + 'is true, and mode "all" is refused when any worktree could not be removed. It never touches the main checkout.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspace: { type: 'string', description: 'Workspace directory name.' },
        mode: {
          type: 'string',
          enum: ['worktrees', 'all'],
          description: 'worktrees keeps docs and the index (default); all deletes the directory too.',
        },
        force: { type: 'boolean', description: 'Remove even when a worktree has uncommitted changes.' },
        deleteBranch: { type: 'boolean', description: 'Delete each local branch after removing its worktree. Defaults to false.' },
      },
      required: ['workspace'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          workspace: { type: 'string' },
          workspaceDir: { type: 'string' },
          removed: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                repo: { type: 'string' },
                path: { type: 'string' },
                branch: { type: 'string' },
              },
              required: ['repo', 'path', 'branch'],
            },
          },
          keptDocs: { type: 'boolean' },
          deleted: { type: 'boolean' },
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: ['ok', 'workspace', 'workspaceDir', 'removed', 'keptDocs', 'deleted', 'warnings'],
      },
      render: value => {
        const lines = [
          value.deleted
            ? `deleted ${value.workspaceDir}`
            : `removed ${value.removed.length} worktree(s) from ${value.workspaceDir}${value.keptDocs ? '（保留 docs）' : ''}`,
        ]
        for (const row of value.removed) lines.push(`  ${row.repo} [${row.branch}] ${row.path}`)
        for (const warning of value.warnings) lines.push(`warning: ${warning}`)
        return lines.join('\n')
      },
    },
    execute: async (args, exec) => {
      const result = await removeFeatureWorktrees(ctx, settings, exec, args)
      invalidatePanel()
      return result
    },
  }))
}

/**
 * Render one migration result.
 * @param value - plan or execution result.
 * @returns readable summary.
 */
function renderMigrate(value: MigrateResult): string {
  const lines = [`${value.dryRun ? '迁移计划（未执行）' : '迁移结果'} · 项目 ${value.root}`]
  if (value.rows.length === 0) lines.push('没有需要迁移的遗留工作树')
  for (const row of value.rows) {
    const head = `${row.repo}${row.branch === '' ? '' : ` [${row.branch}]`} → ${row.workspace === '' ? '?' : row.workspace}/${row.repo}`
    if (row.skip) {
      lines.push(`skip ${row.from}: ${row.reason ?? '跳过'}`)
      continue
    }
    if (row.error !== undefined) lines.push(`failed ${head}: ${row.error}`)
    else lines.push(`${value.dryRun ? 'plan' : 'moved'} ${head}${row.inferred === 'directory' ? ' (需求名由目录推断)' : ''}`)
    for (const session of row.sessions) lines.push(`  session ${session} → ${row.to}`)
  }
  for (const warning of value.warnings) lines.push(`warning: ${warning}`)
  if (value.dryRun && value.rows.some(row => !row.skip)) {
    lines.push('确认无误后用 dryRun: false 再调一次执行；wt/* 之类无法推断的条目用 groups 指定需求名')
  }
  return lines.join('\n')
}

/**
 * Register the legacy-worktree migration tool.
 *
 * It lives on its own registration because it needs the live agent registry in
 * addition to the tool and working-directory services.
 * @param ctx - plugin context carrying tools and the working-directory service.
 * @param settings - normalized plugin settings.
 * @param agents - live agent registry.
 */
export function registerMigrationTool(
  ctx: WorkbenchContext,
  settings: WorkbenchSettings,
  agents: AgentsServiceLike,
): void {
  ctx.tools.register(tool<MigrateArgs, MigrateResult>({
    name: 'workspace_migrate',
    description:
      'Migrate legacy worktrees that sit directly in the project root into the workspace layout <workspace>/<repo>. '
      + 'A dry run is the default: it returns the inferred workspace names and the live Sessions whose cwd would move, '
      + 'so the plan can be reviewed. With dryRun: false it moves each worktree with `git worktree move` '
      + '(branch and uncommitted changes travel with it) and re-points every live Session whose cwd was inside it. '
      + 'Main checkouts, locked worktrees, and targets that already exist are skipped and reported. '
      + 'Workspace names come from the branch when it has a feat/fix/chore kind, otherwise from the directory suffix; '
      + 'pass groups to overrule a row, for example when the branch is wt/monitor, and paths to migrate only the named '
      + 'legacy worktrees (an omitted paths migrates every legacy worktree under the root; groups only renames, it does '
      + 'not narrow the set). Pass workspace to gather repositories that sit on different branches into one requirement '
      + 'directory; each worktree keeps its own branch.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        dryRun: {
          type: 'boolean',
          description: 'Return the plan without moving anything. Defaults to true; pass false to execute.',
        },
        paths: {
          type: 'array',
          description: 'Migrate only these legacy worktrees, by directory name or absolute path. Omit to migrate every legacy worktree; an empty list selects none.',
          items: { type: 'string' },
        },
        workspace: {
          type: 'string',
          description: 'Put every migrated worktree into this workspace directory, keeping each branch unchanged. Use it when several repositories of one requirement sit on different branches.',
        },
        groups: {
          type: 'array',
          description: 'Manual grouping for rows whose workspace name cannot be inferred. It renames rows; it does not narrow which rows migrate.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              workspace: { type: 'string', description: 'Target workspace directory name, such as feat-monitor.' },
              paths: {
                type: 'array',
                items: { type: 'string' },
                description: 'Legacy worktree paths (absolute, or the directory name under the project root).',
              },
            },
            required: ['workspace', 'paths'],
          },
        },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          dryRun: { type: 'boolean' },
          root: { type: 'string' },
          rows: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                repo: { type: 'string' },
                workspace: { type: 'string' },
                from: { type: 'string' },
                to: { type: 'string' },
                branch: { type: 'string' },
                inferred: { type: 'string', enum: ['branch', 'directory', 'group', 'argument', 'unknown'] },
                sessions: { type: 'array', items: { type: 'string' } },
                skip: { type: 'boolean' },
                reason: { type: 'string' },
                error: { type: 'string' },
              },
              required: ['repo', 'workspace', 'from', 'to', 'branch', 'inferred', 'sessions', 'skip'],
            },
          },
          featureDirs: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: ['ok', 'dryRun', 'root', 'rows', 'featureDirs', 'warnings'],
      },
      render: renderMigrate,
    },
    execute: (args, exec) => migrateLegacyWorktrees(ctx, settings, exec, agents, args),
  }))
}

/** Arguments of `workspace_interview`. */
interface InterviewArgs {
  workspace?: string
}

/** Result of `workspace_interview`: the run plus the tool-level verdict. */
interface InterviewToolResult extends InterviewResult {
  ok: boolean
}

/**
 * Format an interview result for the transcript.
 * @param value - canonical tool result.
 * @returns readable summary text.
 */
function renderInterview(value: InterviewToolResult): string {
  if (value.pending) {
    return `workspace ${value.workspace}：问答超时（${String(Math.round(value.timeoutMs / 1000))} 秒），本次未回填\n`
      + '迟到的答案不会自动写入；要重答先删掉对应槽位的值再重跑'
  }
  if (value.asked === 0) return `workspace ${value.workspace}：基本信息已齐，没有需要问的槽位`
  const lines = [`workspace ${value.workspace}：问了 ${String(value.asked)} 项，回填 ${String(value.filled.length)} 项`]
  if (value.filled.length > 0) lines.push(`filled: ${value.filled.join(', ')}`)
  if (value.skipped.length > 0) lines.push(`skipped: ${value.skipped.join(', ')}`)
  lines.push(`AGENTS.md: ${value.agentsFile}`)
  return lines.join('\n')
}

/**
 * Register `workspace_interview` where structured questions are available.
 *
 * The tool is registered only in a context that can actually reach a human:
 * without `userQuestions` there is nothing to ask, and a registered tool that
 * always fails is worse than an absent one. Panel routes never run tools, so
 * this path is the only caller.
 * @param ctx - plugin context carrying the question service.
 * @param settings - normalized plugin settings.
 */
export function registerInterviewTool(ctx: WorkbenchContext, settings: WorkbenchSettings): void {
  if (userQuestionsOf(ctx) === undefined) return
  ctx.tools.register(tool<InterviewArgs, InterviewToolResult>({
    name: 'workspace_interview',
    description:
      'Ask the human the basic info a Workspace AGENTS.md is for: the prototype link, the front and back test '
      + 'environment addresses, where test accounts come from, the command that starts the services, and this '
      + 'requirement\'s conventions. The start command is offered as detected candidates to confirm. One ten-minute '
      + 'wait covers the batch; answers land in the empty slots of <workspace>/AGENTS.md, and a timeout writes '
      + 'nothing (a late answer arrives as a new message and is not backfilled). Only empty slots are asked, so a '
      + 'filled value is never overwritten: to re-answer one, delete that value first. Only callable inside an Agent '
      + 'turn; the panel cannot ask questions.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace name. Omit to use the Workspace this Session is working in.',
        },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          root: { type: 'string' },
          workspace: { type: 'string' },
          workspaceDir: { type: 'string' },
          agentsFile: { type: 'string' },
          asked: { type: 'number' },
          pending: { type: 'boolean' },
          filled: { type: 'array', items: { type: 'string' }, description: 'Slot keys written in this run.' },
          skipped: { type: 'array', items: { type: 'string' }, description: 'Asked slots the human skipped.' },
          answered: { type: 'array', items: { type: 'string' }, description: 'Slots that already had a value.' },
          timeoutMs: { type: 'number' },
        },
        required: [
          'ok', 'root', 'workspace', 'workspaceDir', 'agentsFile', 'asked', 'pending',
          'filled', 'skipped', 'answered', 'timeoutMs',
        ],
      },
      render: renderInterview,
    },
    execute: async (args, exec) => {
      const result = await runInterview(ctx, settings, exec, { workspace: args.workspace })
      invalidatePanel(result.root)
      return { ok: !result.pending, ...result }
    },
  }))
}
