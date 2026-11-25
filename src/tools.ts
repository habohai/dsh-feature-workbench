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
import { ensureDocsTree, syncWorkspaceIndex, writeDoc } from './docs.js'
import { DOC_KINDS, requireWorkspaceName } from './layout.js'
import { invalidatePanel } from './panel-data.js'
import { invalidatePulls } from './pulls.js'
import type { DocKind } from './layout.js'
import {
  adoptWorktree,
  createFeature,
  listFeatures,
  removeFeatureWorktrees,
  removeWorktree,
  resolveRoot,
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
  lines.push(`docs: ${value.docs.files.length} file(s) under ${value.docs.dir}`)
  lines.push(`index: ${value.workspaceFile}`)
  if (value.entered !== '') lines.push(`entered: ${value.entered}`)
  for (const warning of value.warnings) lines.push(`warning: ${warning}`)
  return lines.join('\n')
}

/**
 * Format a workspace listing for the transcript.
 * @param value - canonical tool result.
 * @returns readable summary text.
 */
function renderList(value: ListResult): string {
  if (value.workspaces.length === 0 && value.legacy.length === 0) {
    return `no Workspace directories under ${value.root}`
  }
  const lines = [`project: ${value.root}`]
  for (const workspace of value.workspaces) {
    lines.push(`${workspace.name} (${workspace.repos.length} repo(s), ${workspace.docs.length} doc(s)) ${workspace.dir}`)
    for (const repo of workspace.repos) {
      const dirty = repo.dirty === true ? ' dirty' : ''
      lines.push(`  ${repo.name} [${repo.branch === '' ? 'detached' : repo.branch}]${dirty} ${repo.path}`)
    }
  }
  if (value.legacy.length > 0) {
    lines.push(`legacy worktrees directly in the project (${value.legacy.length}): adopt them with workspace_adopt`)
    for (const item of value.legacy) lines.push(`  ${item.repo} [${item.branch === '' ? 'detached' : item.branch}] ${item.path}`)
  }
  for (const warning of value.warnings) lines.push(`warning: ${warning}`)
  return lines.join('\n')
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
  ctx.tools.register(tool<CreateArgs, CreateResult>({
    name: 'workspace_create',
    description:
      'Create one Workspace directory for a requirement that needs its own branch or spans several repositories, '
      + 'then put each repository\'s worktree inside it as <workspace>/<repo>, keeping the repository name. '
      + 'Use it instead of creating sibling checkouts such as <repo>-<workspace> or scattering worktrees in the project root. '
      + 'It also scaffolds <workspace>/docs (prd.md, pr/, bugs/) and the WORKSPACE.md index. '
      + 'An existing worktree or branch is reused, and failures are reported per repository so the rest still proceed. '
      + 'A repository may be given as a local checkout path or a Git URL (Gitee included): a URL without a local '
      + 'checkout is cloned to <project>/<repo> first. Pass repos: [] to create a docs-only Workspace for an '
      + 'investigation, then add repositories later with the same tool. Entering a worktree binds this Session to '
      + 'the Workspace. Returns each worktree path and branch.',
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
              source: { type: 'string', description: 'Existing main checkout path or a Git URL (https/ssh/git/file). A URL without a local checkout at <project>/<name> is cloned there first. Defaults to <project>/<name>.' },
              branch: { type: 'string', description: 'Branch to use. Defaults to <kind>/<workspace without prefix>.' },
              base: { type: 'string', description: 'Commit or branch the new branch starts from. Defaults to the repository\'s default trunk (origin/HEAD → main → master), falling back to HEAD.' },
            },
            required: ['name'],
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
          description: 'Fetch origin before creating, so the base follows the remote trunk. Defaults to false (offline-friendly).',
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
          docs: DOCS_SCHEMA,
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
      return result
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
                    },
                    required: ['name', 'path', 'branch'],
                  },
                },
                docs: { type: 'array', items: { type: 'string' } },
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
      invalidatePulls()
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
