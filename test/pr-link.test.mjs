/**
 * `scripts/pr-link.mjs`: the link that stands in for `gh pr create`.
 *
 * The token behind this repository cannot create pull requests, so the compare
 * page with its prefilled form is the whole interface. These cases pin what
 * makes that page usable on the first click — the query parameters GitHub
 * reads, the title taken from the body, and the size limit that drops the body
 * from the URL — and then run the command end to end, because a link cannot be
 * produced from functions nobody calls.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_BASE,
  DEFAULT_BODY_FILE,
  MAX_ENCODED_BODY,
  REPOSITORY,
  clipboardCommands,
  compareUrl,
  openCommand,
  parseArgs,
  planPrLink,
  titleFromBody,
} from '../scripts/pr-link.mjs'

/** Path of the script under test, from `test/`. */
const scriptPath = fileURLToPath(new URL('../scripts/pr-link.mjs', import.meta.url))

/**
 * One decoded query parameter of a link.
 * @param url - the compare link.
 * @param name - parameter to read.
 * @returns the decoded value, or undefined when the parameter is absent.
 */
function parameter(url, name) {
  return new URL(url).searchParams.get(name) ?? undefined
}

/**
 * Run the command line in a directory.
 * @param cwd - working directory.
 * @param args - arguments after the script name.
 * @returns the finished child process.
 */
function runCli(cwd, args) {
  return spawnSync(process.execPath, [scriptPath, ...args], { cwd, encoding: 'utf8' })
}

/**
 * Run the command line with a specific environment.
 * @param cwd - working directory.
 * @param args - arguments after the script name.
 * @param env - environment for the child process.
 * @returns the finished child process.
 */
function runCliWithEnv(cwd, args, env) {
  return spawnSync(process.execPath, [scriptPath, ...args], { cwd, env, encoding: 'utf8' })
}

/** Whether this platform has an opener and a clipboard tool the tests can fake. */
const FAKES_SUPPORTED = process.platform === 'darwin' || process.platform === 'linux'

/**
 * Fake browser opener and clipboard tools on PATH.
 *
 * The commands are the platform's real names, so the script picks them through
 * the same code a human's machine does; each leaves its arguments or stdin in
 * `log` so a test can see what the script would have opened and copied.
 * @param options - exit status the opener and the clipboard tools report.
 * @returns the directory holding the scripts, the log directory, and the env
 *   that puts the scripts first on PATH.
 */
async function fakeShellTools({ openStatus = 0, clipboardStatus = 0 } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pr-link-bin-'))
  const bin = join(root, 'bin')
  const log = join(root, 'log')
  await mkdir(bin)
  await mkdir(log)
  const openers = process.platform === 'darwin' ? ['open'] : ['xdg-open']
  const clippers = process.platform === 'darwin' ? ['pbcopy'] : ['xclip', 'wl-copy']
  for (const name of openers) {
    await writeFile(join(bin, name), [
      '#!/bin/sh',
      `printf '%s\\n' "$@" > "$PR_LINK_TEST_LOG/${name}.args"`,
      `exit ${openStatus}`,
      '',
    ].join('\n'), { mode: 0o755 })
  }
  for (const name of clippers) {
    await writeFile(join(bin, name), [
      '#!/bin/sh',
      `cat > "$PR_LINK_TEST_LOG/${name}.stdin"`,
      `exit ${clipboardStatus}`,
      '',
    ].join('\n'), { mode: 0o755 })
  }
  return {
    root,
    bin,
    log,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PR_LINK_TEST_LOG: log },
  }
}

/**
 * What the fake commands received.
 * @param log - the fake tools' log directory.
 * @returns the opened URL and the clipboard text, when each tool ran.
 */
async function fakeInvocations(log) {
  const files = await readdir(log)
  const read = async name => {
    try {
      return await readFile(join(log, name), 'utf8')
    } catch {
      return undefined
    }
  }
  const openerFile = files.find(file => file.endsWith('.args'))
  const clipperFile = files.find(file => file.endsWith('.stdin'))
  return {
    openedUrl: openerFile === undefined ? undefined : (await read(openerFile)).trim(),
    clipboard: clipperFile === undefined ? undefined : await read(clipperFile),
  }
}

test('the link is the compare page with the prefilled pull request form', () => {
  const body = '# Badge\n\nWhy.\n'
  const plan = planPrLink({ body, head: 'feat/badge' })
  assert.equal(
    plan.url,
    `https://github.com/${REPOSITORY}/compare/${DEFAULT_BASE}...feat/badge`
      + '?expand=1&quick_pull=1&title=Badge'
      + '&body=%23%20Badge%0A%0AWhy.%0A',
    'expand=1 opens the form and quick_pull=1 keeps it on the compare page',
  )
  assert.equal(parameter(plan.url, 'body'), body, 'the whole file travels as the body')
  assert.equal(plan.degraded, false)
})

test('a Chinese title and body arrive unmangled', () => {
  const body = '# 预填 PR 链接\n\n中文正文，带空格与换行。\n\n- 第一条\n'
  const plan = planPrLink({ body, head: 'feat/pr-link' })
  // Decoding back is the assertion that matters: a link that only looks
  // percent-encoded would still pass a substring check.
  assert.equal(parameter(plan.url, 'title'), '预填 PR 链接')
  assert.equal(parameter(plan.url, 'body'), body)
  assert.match(plan.url, /title=%E9%A2%84%E5%A1%AB/u, 'CJK travels as percent-encoded UTF-8')
})

test('the title is the body first heading, with its markdown marks removed', () => {
  assert.equal(titleFromBody('# Fix the retry\n\nBody.\n'), 'Fix the retry')
  assert.equal(titleFromBody('### Three marks\n'), 'Three marks')
  assert.equal(titleFromBody('\n\n# After a blank line\n'), 'After a blank line', 'leading blank lines are not the title')
  assert.equal(titleFromBody('A line without a heading\n'), 'A line without a heading')
  assert.equal(titleFromBody('   \n\t\n'), '')
})

test('branches and an explicit title override the defaults', () => {
  const plan = planPrLink({ body: '# Body title\n\nBody.\n', base: 'dev', head: 'feat/x', title: 'Explicit title' })
  assert.equal(plan.title, 'Explicit title')
  assert.equal(plan.url, compareUrl({ base: 'dev', head: 'feat/x', title: 'Explicit title', body: '# Body title\n\nBody.\n' }))
  assert.equal(parameter(plan.url, 'title'), 'Explicit title')
})

test('a body that fits the URL budget keeps the body parameter', () => {
  const body = 'a'.repeat(MAX_ENCODED_BODY)
  const plan = planPrLink({ body, head: 'feat/x' })
  assert.equal(plan.degraded, false)
  assert.equal(parameter(plan.url, 'body'), body)
})

test('one byte over the budget drops the body and says why', () => {
  const plan = planPrLink({ body: 'a'.repeat(MAX_ENCODED_BODY + 1), head: 'feat/x' })
  assert.equal(plan.degraded, true)
  assert.equal(parameter(plan.url, 'body'), undefined, 'the link carries the title only')
  assert.equal(parameter(plan.url, 'title'), 'a'.repeat(MAX_ENCODED_BODY + 1))
  assert.match(plan.reason, /7001 bytes/u)
  assert.match(plan.reason, /title only/u)
})

test('the budget counts encoded bytes, not characters', () => {
  // 777 CJK characters encode to 6993 bytes and fit; 800 reach 7200 and do not.
  assert.equal(planPrLink({ body: '中'.repeat(777), head: 'feat/x' }).degraded, false)
  assert.equal(planPrLink({ body: '中'.repeat(800), head: 'feat/x' }).degraded, true)
})

test('the command line defaults to PR_BODY.md, main, and the current branch', () => {
  assert.deepEqual(parseArgs([]), {
    bodyFile: DEFAULT_BODY_FILE,
    base: 'main',
    head: undefined,
    title: undefined,
    open: true,
    clipboard: true,
    printUrl: false,
    help: false,
  })
  const options = parseArgs(['draft.md', '--base', 'dev', '--head=feat/x', '--title', 'T', '--no-open', '--no-clipboard', '--print-url'])
  assert.equal(options.bodyFile, 'draft.md')
  assert.equal(options.base, 'dev')
  assert.equal(options.head, 'feat/x')
  assert.equal(options.title, 'T')
  assert.equal(options.open, false)
  assert.equal(options.clipboard, false)
  assert.equal(options.printUrl, true)
  assert.throws(() => parseArgs(['--base']), /needs a value/u)
  assert.throws(() => parseArgs(['--wat']), /unknown option/u)
})

test('each platform gets the command that exists there', () => {
  assert.equal(openCommand('darwin'), 'open')
  assert.equal(openCommand('linux'), 'xdg-open')
  assert.equal(openCommand('win32'), undefined)

  assert.deepEqual(clipboardCommands('darwin', {}), [{ command: 'pbcopy', args: [] }])
  assert.deepEqual(clipboardCommands('linux', {}), [
    { command: 'xclip', args: ['-selection', 'clipboard'] },
    { command: 'wl-copy', args: [] },
  ])
  assert.deepEqual(clipboardCommands('linux', { WAYLAND_DISPLAY: 'wayland-0' }), [
    { command: 'wl-copy', args: [] },
    { command: 'xclip', args: ['-selection', 'clipboard'] },
  ])
  assert.deepEqual(clipboardCommands('freebsd', {}), [])
})

test('running it twice prints the same link and leaves the body alone', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pr-link-'))
  try {
    const initialized = spawnSync('git', ['init', '-q', '-b', 'feat/demo', directory], { encoding: 'utf8' })
    assert.equal(initialized.status, 0, initialized.stderr)
    // `rev-parse --abbrev-ref HEAD` needs a commit to resolve HEAD; a real
    // feature branch has one by the time a pull request exists.
    const committed = spawnSync('git', [
      '-c', 'user.name=pr-link',
      '-c', 'user.email=pr-link@example.invalid',
      'commit', '-q', '--allow-empty', '-m', 'init',
    ], { cwd: directory, encoding: 'utf8' })
    assert.equal(committed.status, 0, committed.stderr)
    const body = '# Demo change\n\n中文正文。\n'
    const bodyPath = join(directory, DEFAULT_BODY_FILE)
    await writeFile(bodyPath, body, 'utf8')
    const before = await stat(bodyPath)

    const first = runCli(directory, ['--no-open', '--no-clipboard'])
    assert.equal(first.status, 0, first.stderr)
    const printed = first.stdout.trim()
    assert.match(printed, new RegExp(`^https://github\\.com/${REPOSITORY}/compare/main\\.\\.\\.feat/demo\\?expand=1&quick_pull=1&title=`, 'u'))
    assert.equal(parameter(printed, 'title'), 'Demo change')
    assert.equal(parameter(printed, 'body'), body, 'the head branch came from Git and the body is prefilled')

    const second = runCli(directory, ['--no-open', '--no-clipboard'])
    assert.equal(second.stdout, first.stdout, 'the same body yields the same link')
    assert.equal(await readFile(bodyPath, 'utf8'), body, 'the body file is not rewritten')
    assert.equal((await stat(bodyPath)).mtimeMs, before.mtimeMs, 'the body file is not touched')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a missing body file fails with the way out', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pr-link-'))
  try {
    const result = runCli(directory, ['--no-open', '--no-clipboard'])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /PR_BODY\.md/u)
    assert.match(result.stderr, /--help/u)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

/**
 * A one-commit repository on `feat/demo` carrying a pull request body.
 * @param body - contents of `PR_BODY.md`.
 * @returns the directory of the repository.
 */
async function repoWithBody(body) {
  const directory = await mkdtemp(join(tmpdir(), 'pr-link-'))
  const initialized = spawnSync('git', ['init', '-q', '-b', 'feat/demo', directory], { encoding: 'utf8' })
  assert.equal(initialized.status, 0, initialized.stderr)
  // `rev-parse --abbrev-ref HEAD` needs a commit to resolve HEAD; a real
  // feature branch has one by the time a pull request exists.
  const committed = spawnSync('git', [
    '-c', 'user.name=pr-link',
    '-c', 'user.email=pr-link@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'init',
  ], { cwd: directory, encoding: 'utf8' })
  assert.equal(committed.status, 0, committed.stderr)
  await writeFile(join(directory, DEFAULT_BODY_FILE), body, 'utf8')
  return directory
}

test('a successful open and copy prints one confirmation instead of the URL', { skip: !FAKES_SUPPORTED }, async () => {
  const body = '# Demo change\n\n中文正文。\n'
  const directory = await repoWithBody(body)
  const tools = await fakeShellTools()
  try {
    const result = runCliWithEnv(directory, [], tools.env)
    assert.equal(result.status, 0, result.stderr)
    const lines = result.stdout.trim().split('\n')
    assert.equal(lines.length, 1, `expected one confirmation line, got:\n${result.stdout}`)
    assert.doesNotMatch(result.stdout, /https:\/\/github\.com/u, 'the full compare URL stays out of stdout')
    assert.match(lines[0], /^pr-link: opened the compare page with .+ and copied the body to the clipboard with /u)
    assert.equal(result.stderr, '')

    const invoked = await fakeInvocations(tools.log)
    assert.match(invoked.openedUrl, new RegExp(`^https://github\\.com/${REPOSITORY}/compare/main\\.\\.\\.feat/demo\\?`, 'u'))
    assert.equal(parameter(invoked.openedUrl, 'body'), body, 'the browser still got the whole body')
    assert.equal(invoked.clipboard, body, 'the clipboard still got the whole body')
  } finally {
    await rm(directory, { recursive: true, force: true })
    await rm(tools.root, { recursive: true, force: true })
  }
})

test('--print-url prints the full link even when open and copy succeed', { skip: !FAKES_SUPPORTED }, async () => {
  const body = '# Demo change\n\nBody.\n'
  const directory = await repoWithBody(body)
  const tools = await fakeShellTools()
  try {
    const result = runCliWithEnv(directory, ['--print-url'], tools.env)
    assert.equal(result.status, 0, result.stderr)
    const lines = result.stdout.trim().split('\n')
    assert.equal(lines.length, 2, `expected the link and one confirmation, got:\n${result.stdout}`)
    assert.match(lines[0], new RegExp(`^https://github\\.com/${REPOSITORY}/compare/main\\.\\.\\.feat/demo\\?`, 'u'))
    assert.equal(parameter(lines[0], 'body'), body)
    assert.match(lines[1], /^pr-link: opened the compare page with .+ and copied the body to the clipboard with /u)
    const invoked = await fakeInvocations(tools.log)
    assert.equal(parameter(invoked.openedUrl, 'body'), body)
    assert.equal(invoked.clipboard, body)
  } finally {
    await rm(directory, { recursive: true, force: true })
    await rm(tools.root, { recursive: true, force: true })
  }
})

test('--no-open still prints the link and copies the body', { skip: !FAKES_SUPPORTED }, async () => {
  const body = '# Demo change\n\nBody.\n'
  const directory = await repoWithBody(body)
  const tools = await fakeShellTools()
  try {
    const result = runCliWithEnv(directory, ['--no-open'], tools.env)
    assert.equal(result.status, 0, result.stderr)
    const lines = result.stdout.trim().split('\n')
    assert.equal(lines.length, 2, `expected the link and the copy confirmation, got:\n${result.stdout}`)
    assert.match(lines[0], new RegExp(`^https://github\\.com/${REPOSITORY}/compare/main\\.\\.\\.feat/demo\\?`, 'u'))
    assert.equal(parameter(lines[0], 'body'), body)
    assert.match(lines[1], /^pr-link: body copied to the clipboard with /u)
    const invoked = await fakeInvocations(tools.log)
    assert.equal(invoked.openedUrl, undefined, 'no browser was opened')
    assert.equal(invoked.clipboard, body)
  } finally {
    await rm(directory, { recursive: true, force: true })
    await rm(tools.root, { recursive: true, force: true })
  }
})

test('--no-clipboard still prints the link and opens the browser', { skip: !FAKES_SUPPORTED }, async () => {
  const body = '# Demo change\n\nBody.\n'
  const directory = await repoWithBody(body)
  const tools = await fakeShellTools()
  try {
    const result = runCliWithEnv(directory, ['--no-clipboard'], tools.env)
    assert.equal(result.status, 0, result.stderr)
    const lines = result.stdout.trim().split('\n')
    assert.equal(lines.length, 2, `expected the link and the open confirmation, got:\n${result.stdout}`)
    assert.match(lines[0], new RegExp(`^https://github\\.com/${REPOSITORY}/compare/main\\.\\.\\.feat/demo\\?`, 'u'))
    assert.equal(parameter(lines[0], 'body'), body)
    assert.match(lines[1], /^pr-link: opened the compare page with /u)
    const invoked = await fakeInvocations(tools.log)
    assert.equal(parameter(invoked.openedUrl, 'body'), body)
    assert.equal(invoked.clipboard, undefined, 'the clipboard was left alone')
  } finally {
    await rm(directory, { recursive: true, force: true })
    await rm(tools.root, { recursive: true, force: true })
  }
})

test('a browser that fails to open prints the link and keeps the failure notice', { skip: !FAKES_SUPPORTED }, async () => {
  const body = '# Demo change\n\nBody.\n'
  const directory = await repoWithBody(body)
  const tools = await fakeShellTools({ openStatus: 1 })
  try {
    const result = runCliWithEnv(directory, [], tools.env)
    assert.equal(result.status, 0, result.stderr)
    const lines = result.stdout.trim().split('\n')
    assert.match(lines[0], new RegExp(`^https://github\\.com/${REPOSITORY}/compare/main\\.\\.\\.feat/demo\\?`, 'u'))
    assert.equal(parameter(lines[0], 'body'), body)
    assert.match(result.stdout, /^pr-link: body copied to the clipboard with .+$/mu)
    assert.match(result.stderr, /^pr-link: (open|xdg-open) exited with 1$/mu)
    const invoked = await fakeInvocations(tools.log)
    assert.equal(invoked.clipboard, body)
  } finally {
    await rm(directory, { recursive: true, force: true })
    await rm(tools.root, { recursive: true, force: true })
  }
})

test('a clipboard that fails prints the link and keeps the failure notice', { skip: !FAKES_SUPPORTED }, async () => {
  const body = '# Demo change\n\nBody.\n'
  const directory = await repoWithBody(body)
  const tools = await fakeShellTools({ clipboardStatus: 1 })
  try {
    const result = runCliWithEnv(directory, [], tools.env)
    assert.equal(result.status, 0, result.stderr)
    const lines = result.stdout.trim().split('\n')
    assert.match(lines[0], new RegExp(`^https://github\\.com/${REPOSITORY}/compare/main\\.\\.\\.feat/demo\\?`, 'u'))
    assert.equal(parameter(lines[0], 'body'), body)
    assert.match(result.stdout, /^pr-link: opened the compare page with .+$/mu)
    assert.match(result.stderr, /^pr-link: (pbcopy|xclip|wl-copy) exited with 1$/mu)
  } finally {
    await rm(directory, { recursive: true, force: true })
    await rm(tools.root, { recursive: true, force: true })
  }
})

test('a body over the URL budget still says it downgraded while staying quiet', { skip: !FAKES_SUPPORTED }, async () => {
  const body = `# Big\n\n${'a'.repeat(MAX_ENCODED_BODY)}\n`
  const directory = await repoWithBody(body)
  const tools = await fakeShellTools()
  try {
    const result = runCliWithEnv(directory, [], tools.env)
    assert.equal(result.status, 0, result.stderr)
    const lines = result.stdout.trim().split('\n')
    assert.equal(lines.length, 2, `expected the downgrade notice and one confirmation, got:\n${result.stdout}`)
    assert.match(lines[0], /over the 7000-byte URL budget; the link prefills the title only/u)
    assert.match(lines[1], /^pr-link: opened the compare page with .+ and copied the body to the clipboard with /u)
    assert.doesNotMatch(result.stdout, /https:\/\/github\.com/u)
    const invoked = await fakeInvocations(tools.log)
    assert.equal(parameter(invoked.openedUrl, 'body'), undefined, 'the link carries the title only')
    assert.equal(parameter(invoked.openedUrl, 'title'), 'Big')
    assert.equal(invoked.clipboard, body, 'the clipboard still carries the whole body')
  } finally {
    await rm(directory, { recursive: true, force: true })
    await rm(tools.root, { recursive: true, force: true })
  }
})

test('help names --print-url and the quiet output', () => {
  const result = runCli(process.cwd(), ['--help'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /--print-url/u)
  assert.match(result.stdout, /Prints one confirmation line/u)
})

test('the README documents the quiet default and the way to keep the link', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8')
  assert.match(readme, /--print-url/u)
  assert.match(readme, /只打印一行确认/u)
  assert.match(readme, /\.scratch\/<feature>\/pr-link\.txt/u)
})
