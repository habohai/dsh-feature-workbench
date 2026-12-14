/**
 * Workspace workbench: one directory per requirement, one worktree per repository.
 *
 * The bundle is Host-only and imports no DSH package, so a locally linked
 * install resolves with plain Node resolution from its own directory.
 */

import { normalizeConfig } from './config.js'
import { configureGitConcurrency } from './git.js'
import { migrateBindings, rememberedBySession } from './bindings.js'
import { importLegacyBindings, pruneLedger } from './ledger.js'
import type { WorkbenchContext } from './dsh.js'
import { registerWorkbenchRoutes } from './routes.js'
import { registerSettingsRoutes } from './settings-routes.js'
import { registerInterviewTool, registerMigrationTool, registerTools } from './tools.js'

/** Cordis plugin name. */
export const name = 'feature-workbench'

/** Services the plugin needs before it activates. */
export const inject = ['tools', 'workingDirectory', 'systemPrompt'] as const

/** Deployment-wide convention paragraph added to every agent's system prompt. */
const PROMPT_SECTION = `Workspace: give each requirement one workspace directory under the session project, \
<workspace>/<repository>, holding that repository's own Git worktree and branch. Do not create sibling checkouts \
such as <repository>-<workspace> or a new folder per branch. Create one with workspace_create, find an \
existing Workspace directory or a legacy git worktree with workspace_list, and fold a scattered checkout into a workspace \
with workspace_adopt.
Workspace documents live in <workspace>/docs: prd.md and design.md at the top, per-PR review findings in \
pr/<pr>/review-<agent>.md, QA records in pr/<pr>/qa-<agent>.md, and bug details in bugs/<date>-<title>.md. \
Write them with workspace_docs_write, giving each reviewer agent its own author label, so later bug work can read \
the questions that were raised on the PR.

One Session may own several Workspaces, but exactly one is active: the Workspace its working directory is inside. \
Treat that one as the current requirement — write its documents there and change code in its repositories. \
Switching (bind a Workspace, enter a worktree, or workspace_create with enter) changes the active Workspace and the \
default docs destination. When the session is not inside any Workspace, pass workspace explicitly to \
workspace_docs_write.`

/**
 * Register the tools and the convention paragraph.
 *
 * Applies only after the startup reconciliation has finished. That pass writes
 * the plugin home (`sessions.json` and the `bindings.json` ledger) atomically, so
 * a write left in flight would keep staging a temp file inside a directory the
 * Host may be about to remove — the plugin must not report itself ready with a
 * write still running. It used to be a detached `void (async () => …)()`, which
 * is exactly how such a temp file outlived the test teardown.
 * @param ctx - plugin context carrying the tool, directory, and prompt services.
 * @param config - loader row configuration.
 */
export async function apply(ctx: WorkbenchContext, config?: unknown): Promise<void> {
  const settings = normalizeConfig(config)
  // The cap applies to every Git call, so it is installed before any tool or
  // route can start one.
  configureGitConcurrency(settings.gitConcurrency)
  registerTools(ctx, settings)
  // Both route groups need Host services that headless profiles do not provide,
  // so each lives in a child plugin that waits for them. Declaring `inject` is
  // mandatory: an undeclared service reads as undefined and the route would
  // vanish silently, leaving the panel with a 404. They are separate rows
  // because settings also needs the config editor and credentials, and a
  // profile without those should still get the read-only panel.
  const registerMigration = (scoped: WorkbenchContext): void => {
    if (scoped.agents === undefined) return
    registerMigrationTool(scoped, settings, scoped.agents)
  }
  // Structured questions need a connected answerer, which headless profiles do
  // not have; the tool is registered only where it can actually reach a human.
  const registerInterview = (scoped: WorkbenchContext): void => registerInterviewTool(scoped, settings)
  const registerPanel = (scoped: WorkbenchContext): void => registerWorkbenchRoutes(scoped, settings)
  const registerSettings = (scoped: WorkbenchContext): void => registerSettingsRoutes(scoped, settings)
  // Normalize the remembered cache, then seed the plugin ledger from it and
  // drop Workspaces that no longer exist. Each step is independent so one
  // failure cannot skip the others, and the whole pass is awaited: these steps
  // write the plugin home, and `apply` returning early let those writes race
  // whoever removes that directory next.
  try {
    await migrateBindings()
  } catch {
    // A corrupt cache should not stop the ledger import below.
  }
  try {
    const remembered = await rememberedBySession()
    for (const [sessionId, record] of Object.entries(remembered)) {
      await importLegacyBindings(record.projectRoot, { [sessionId]: record.workspaces })
    }
  } catch {
    // Importing is best effort; live cwd is reconciled on panel reads.
  }
  try {
    await pruneLedger()
  } catch {
    // Pruning is best effort.
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools', 'workingDirectory', 'agents'], registerMigration)
    ctx.inject(['tools', 'workingDirectory', 'userQuestions'], registerInterview)
    ctx.inject(['webServer', 'sessions', 'workingDirectory', 'agents'], registerPanel)
    ctx.inject(['webServer', 'sessions', 'configEditor', 'credentials', 'agents', 'workingDirectory'], registerSettings)
  } else {
    registerMigration(ctx)
    registerInterview(ctx)
    registerPanel(ctx)
    registerSettings(ctx)
  }
  if (settings.promptSection) {
    ctx.systemPrompt.section({
      name: 'workspace:conventions',
      order: 950,
      text: PROMPT_SECTION,
    })
  }
}
