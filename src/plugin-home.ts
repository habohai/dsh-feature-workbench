/**
 * The plugin's own data directory.
 *
 * Everything this bundle persists for itself lives here — the binding ledger,
 * the remembered-worktree cache, and the explicit legacy-scan result — so a
 * project directory holds the user's work and nothing else. `DSH_WORKBENCH_HOME`
 * overrides the location, which the tests use to stay out of the real profile.
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Absolute path of the directory this plugin owns.
 * @returns the plugin home directory, without a trailing separator.
 */
export function pluginHomeDir(): string {
  const override = process.env.DSH_WORKBENCH_HOME
  return override !== undefined && override !== ''
    ? override
    : join(homedir(), '.dsh', 'dsh-feature-workbench')
}
