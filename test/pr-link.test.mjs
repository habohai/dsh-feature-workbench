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
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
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
    help: false,
  })
  const options = parseArgs(['draft.md', '--base', 'dev', '--head=feat/x', '--title', 'T', '--no-open', '--no-clipboard'])
  assert.equal(options.bodyFile, 'draft.md')
  assert.equal(options.base, 'dev')
  assert.equal(options.head, 'feat/x')
  assert.equal(options.title, 'T')
  assert.equal(options.open, false)
  assert.equal(options.clipboard, false)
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
