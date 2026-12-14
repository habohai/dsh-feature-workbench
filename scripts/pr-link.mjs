#!/usr/bin/env node
/**
 * Prefill a pull request from the shell.
 *
 * Why this exists: `gh pr create` is rejected for this repository. The
 * fine-grained personal access token behind `GITHUB_TOKEN` has no
 * `Pull requests: write`, and only the token's owner can add it — in the GitHub
 * settings UI, where no script can reach. So creating a PR falls back to the
 * compare page GitHub renders for browsers:
 *
 *   compare/<base>...<head>?expand=1&quick_pull=1&title=…&body=…
 *
 * which opens the "Open a pull request" form with the title and body already
 * filled in. This script builds that link, opens it, and puts the body on the
 * clipboard, so the remaining human work is one click.
 *
 * Node built-ins only, and no import from `lib/`: this runs before anything is
 * built, and `lib/` is gitignored and absent in a fresh checkout.
 *
 * Usage: `pnpm pr-link [PR_BODY.md] [--base main] [--head <branch>] [--title <t>]
 * [--no-open] [--no-clipboard] [--print-url]`.
 */

import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Body file read when the command line names none. */
export const DEFAULT_BODY_FILE = 'PR_BODY.md'

/** The repository this script lives in; a fork changes this line. */
export const REPOSITORY = 'habohai/dsh-feature-workbench'

/** Branch a pull request against this repository targets unless told otherwise. */
export const DEFAULT_BASE = 'main'

/**
 * Largest encoded body the compare URL carries.
 *
 * A browser request line has to survive the proxies in between, and an 8 KB
 * request line is the common ceiling (`413`/`414` beyond it). The body is only
 * one of the parameters, so budget 7 KB for it and leave the rest of that 8 KB
 * for scheme, host, path, title and the other query parameters.
 *
 * The measurement is the length of `encodeURIComponent(body)`, which is already
 * what travels in the URL: it is ASCII, so its string length is its byte count,
 * and a Chinese character costs 9 of those bytes (`%E4%B8%AD`).
 */
export const MAX_ENCODED_BODY = 7_000

/**
 * Parse the command line.
 * @param argv - arguments after the script name.
 * @returns the options, with `bodyFile` defaulted and the flags resolved.
 * @throws when an option is unknown or lacks its value.
 */
export function parseArgs(argv) {
  const options = {
    bodyFile: DEFAULT_BODY_FILE,
    base: DEFAULT_BASE,
    head: undefined,
    title: undefined,
    open: true,
    clipboard: true,
    printUrl: false,
    help: false,
  }
  const positional = []
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    const equals = argument.indexOf('=')
    const name = equals === -1 ? argument : argument.slice(0, equals)
    const inline = equals === -1 ? undefined : argument.slice(equals + 1)
    /** Value of an option, from `--name=value` or the next argument. */
    const value = () => {
      if (inline !== undefined) return inline
      index += 1
      if (argv[index] === undefined) throw new Error(`${name} needs a value`)
      return argv[index]
    }
    switch (name) {
      case '--base':
        options.base = value()
        break
      case '--head':
        options.head = value()
        break
      case '--title':
        options.title = value()
        break
      case '--no-open':
        options.open = false
        break
      case '--no-clipboard':
        options.clipboard = false
        break
      case '--print-url':
        options.printUrl = true
        break
      case '-h':
      case '--help':
        options.help = true
        break
      default:
        if (name.startsWith('-')) throw new Error(`unknown option ${argument}`)
        positional.push(argument)
    }
  }
  if (positional.length > 1) throw new Error(`expected one body file, got ${positional.length}`)
  if (positional.length === 1) options.bodyFile = positional[0]
  return options
}

/**
 * Title GitHub's form should start with.
 *
 * The body's first non-empty line, with markdown heading marks stripped: the
 * pull request title is the heading a human already wrote, and asking for it
 * twice is how it drifts from the body.
 * @param body - pull request body in markdown.
 * @returns the title, or '' when the body has no text.
 */
export function titleFromBody(body) {
  for (const line of body.split(/\r?\n/u)) {
    const title = line.replace(/^#+\s*/u, '').trim()
    if (title !== '') return title
  }
  return ''
}

/**
 * The compare URL GitHub renders as a prefilled pull request form.
 * @param options - target branch, source branch, title, and optional body.
 * @returns the URL; the body parameter is omitted when `body` is undefined.
 */
export function compareUrl({ base = DEFAULT_BASE, head, title, body }) {
  const query = ['expand=1', 'quick_pull=1', `title=${encodeURIComponent(title)}`]
  if (body !== undefined) query.push(`body=${encodeURIComponent(body)}`)
  // Branch names keep their slashes: GitHub reads the path as base...head and a
  // slash belongs to the branch name, not to the URL structure.
  return `https://github.com/${REPOSITORY}/compare/${base}...${head}?${query.join('&')}`
}

/**
 * Decide what one run should print and open.
 *
 * A body too long for the URL is not an error: the link still prefills the
 * title, and the caller puts the body on the clipboard instead, which is the
 * paste the query string was saving anyway.
 * @param options - body, branches, and an optional title override.
 * @returns the link, its title, whether the body was dropped, and why.
 */
export function planPrLink({ body, base = DEFAULT_BASE, head, title }) {
  const resolvedTitle = (title === undefined || title === '' ? titleFromBody(body) : title)
  const encodedBytes = encodeURIComponent(body).length
  if (encodedBytes > MAX_ENCODED_BODY) {
    return {
      title: resolvedTitle,
      url: compareUrl({ base, head, title: resolvedTitle }),
      degraded: true,
      reason: `body is ${encodedBytes} bytes once encoded, over the ${MAX_ENCODED_BODY}-byte URL budget; the link prefills the title only`,
      encodedBytes,
    }
  }
  return {
    title: resolvedTitle,
    url: compareUrl({ base, head, title: resolvedTitle, body }),
    degraded: false,
    reason: '',
    encodedBytes,
  }
}

/**
 * Command that opens a URL in the browser.
 * @param platform - `process.platform` value.
 * @returns the command, or undefined when this platform has no known opener.
 */
export function openCommand(platform = process.platform) {
  if (platform === 'darwin') return 'open'
  if (platform === 'linux') return 'xdg-open'
  return undefined
}

/**
 * Clipboard commands to try, in order.
 *
 * Wayland and X11 keep separate selections, so the native tool of the session
 * comes first; the other stays as a fallback because a missing binary is common
 * (a headless box has neither). The caller stops at the first one that exists.
 * @param platform - `process.platform` value.
 * @param env - environment to read the session type from.
 * @returns commands with arguments, empty when this platform has no known tool.
 */
export function clipboardCommands(platform = process.platform, env = process.env) {
  if (platform === 'darwin') return [{ command: 'pbcopy', args: [] }]
  if (platform !== 'linux') return []
  const wayland = { command: 'wl-copy', args: [] }
  const x11 = { command: 'xclip', args: ['-selection', 'clipboard'] }
  return env.WAYLAND_DISPLAY === undefined || env.WAYLAND_DISPLAY === '' ? [x11, wayland] : [wayland, x11]
}

/** What the command line prints for `--help`. */
const USAGE = `usage: pnpm pr-link [body-file] [options]

  body-file          pull request description (default: ${DEFAULT_BODY_FILE})
  --base <branch>    target branch (default: ${DEFAULT_BASE})
  --head <branch>    source branch (default: the current branch)
  --title <text>     title (default: the body's first heading line)
  --no-open          skip the browser and print the link
  --no-clipboard     skip the clipboard and print the link
  --print-url        print the link even when open and copy succeed
  -h, --help         show this text

Opens https://github.com/${REPOSITORY}/compare/<base>...<head>?expand=1&quick_pull=1
and copies the body to the clipboard. Prints one confirmation line when both
succeed; prints the full link when either is skipped or fails.`

/**
 * Put text on the system clipboard.
 * @param text - what to copy.
 * @param platform - `process.platform` value.
 * @param env - environment to choose the command with.
 * @returns whether it landed, and the command or the reason.
 */
function copyToClipboard(text, platform = process.platform, env = process.env) {
  const candidates = clipboardCommands(platform, env)
  if (candidates.length === 0) return { ok: false, reason: `no known clipboard command for ${platform}; skipped` }
  for (const candidate of candidates) {
    const result = spawnSync(candidate.command, candidate.args, { input: text, encoding: 'utf8' })
    if (result.error !== undefined) {
      if (result.error.code === 'ENOENT') continue
      return { ok: false, reason: `${candidate.command} failed: ${result.error.message}` }
    }
    if (result.status !== 0) {
      const detail = (result.stderr ?? '').trim()
      return { ok: false, reason: `${candidate.command} exited with ${String(result.status)}${detail === '' ? '' : `: ${detail}`}` }
    }
    return { ok: true, command: candidate.command }
  }
  const names = candidates.map(candidate => candidate.command).join(', ')
  return { ok: false, reason: `no clipboard command installed (tried ${names}); skipped` }
}

/**
 * Open a URL in the browser.
 * @param url - link to open.
 * @param platform - `process.platform` value.
 * @returns whether it opened, and the command or the reason.
 */
function openInBrowser(url, platform = process.platform) {
  const command = openCommand(platform)
  if (command === undefined) return { ok: false, reason: `no known way to open a browser on ${platform}; open the URL above` }
  const result = spawnSync(command, [url], { stdio: 'ignore' })
  if (result.error !== undefined) return { ok: false, reason: `${command} failed: ${result.error.message}` }
  if (result.status !== 0) return { ok: false, reason: `${command} exited with ${String(result.status)}` }
  return { ok: true, command }
}

/**
 * Branch the working directory is on.
 * @returns the branch name, or undefined for a detached HEAD or a failed call.
 */
function currentBranch() {
  const result = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' })
  if (result.status !== 0) return undefined
  const branch = result.stdout.trim()
  return branch === '' || branch === 'HEAD' ? undefined : branch
}

/**
 * Read the body file.
 * @param bodyFile - path given on the command line, relative to the cwd.
 * @returns the file's text.
 * @throws when the file is missing or empty.
 */
function readBody(bodyFile) {
  const path = resolve(process.cwd(), bodyFile)
  let body
  try {
    body = readFileSync(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`no body file at ${path}; write the description there, pass another path, or see --help`)
    }
    throw error
  }
  if (body.trim() === '') throw new Error(`body file ${path} is empty; nothing to prefill`)
  return body
}

/**
 * Run the command line.
 * @param argv - arguments after the script name.
 */
function main(argv) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`pr-link: ${error.message}`)
    process.exitCode = 1
    return
  }
  if (options.help) {
    console.log(USAGE)
    return
  }

  let body
  try {
    body = readBody(options.bodyFile)
  } catch (error) {
    console.error(`pr-link: ${error.message}`)
    process.exitCode = 1
    return
  }

  const head = options.head ?? currentBranch()
  if (head === undefined) {
    console.error('pr-link: cannot tell the source branch (detached HEAD?); pass --head <branch>')
    process.exitCode = 1
    return
  }

  const plan = planPrLink({ body, base: options.base, head, title: options.title })
  let opened
  let copied
  if (options.open) {
    opened = openInBrowser(plan.url)
  }
  if (options.clipboard) {
    copied = copyToClipboard(body)
  }
  // The URL is ~7 KB of percent-encoded body once a real description goes in.
  // When the browser opened and the clipboard took the body, it has done its
  // job and repeating it only crowds the terminal; keep it for the paths where
  // a human still needs to paste or retry it.
  const bothSucceeded = opened?.ok === true && copied?.ok === true
  const quiet = bothSucceeded && !options.printUrl
  if (!quiet) console.log(plan.url)
  if (plan.degraded) console.log(`pr-link: ${plan.reason}`)

  if (bothSucceeded) {
    console.log(`pr-link: opened the compare page with ${opened.command} and copied the body to the clipboard with ${copied.command}`)
  } else {
    if (opened !== undefined) {
      if (opened.ok) console.log(`pr-link: opened the compare page with ${opened.command}`)
      else console.error(`pr-link: ${opened.reason}`)
    }
    if (copied !== undefined) {
      if (copied.ok) console.log(`pr-link: body copied to the clipboard with ${copied.command}`)
      else console.error(`pr-link: ${copied.reason}`)
    }
  }
}

/** Whether this module is the program that was started, not an import. */
function isDirectRun() {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isDirectRun()) main(process.argv.slice(2))
