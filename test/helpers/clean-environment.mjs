import { spawnSync } from 'node:child_process'

/**
 * Environment for the Git commands the tests run.
 *
 * `pnpm check` runs under the pre-commit hook, so a fixture commit would
 * otherwise be written into the plugin repository. `git rev-parse
 * --local-env-vars` is the same list `scripts/pre-commit` clears, and the
 * identity variables would make the fixture non-deterministic.
 * @returns a copy of the environment without Git's repository variables and
 *   the identity overrides.
 */
export function cleanEnvironment() {
  const environment = { ...process.env }
  const listing = spawnSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8', env: environment })
  for (const name of (listing.stdout ?? '').split('\n')) {
    if (name) delete environment[name]
  }
  for (const name of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) {
    delete environment[name]
  }
  return environment
}
