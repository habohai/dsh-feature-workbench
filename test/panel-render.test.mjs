/**
 * Render the built panel in a DOM to catch client-side crashes.
 *
 * The artifact is loaded through a fake module loader, applied with stub
 * services, mounted with react-dom, and driven through the "新建" flow. This is
 * the layer where a bad hook or a null dereference only shows up as a blank
 * panel in the product.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import React from 'react'

const root = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(import.meta.url)

/**
 * Wait until a condition holds, instead of guessing a fixed delay.
 *
 * The panel fills in from several independent requests, and this file runs
 * beside the Workspace suite, which keeps the machine busy with Git processes.
 * A fixed `setTimeout` that is generous on an idle machine loses that race
 * under load and fails an assertion about data that was already on its way.
 * @param predicate - what must become true.
 * @param what - description used in the timeout message.
 * @param timeoutMs - how long to wait for it.
 */
async function waitFor(predicate, what, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolveNext => setTimeout(resolveNext, 10))
  }
  assert.fail(`the panel never reached ${what} within ${timeoutMs}ms`)
}

/**
 * The first button under `within` whose text matches `label`: by substring,
 * or exactly when `exact` is set. `match` fully overrides the comparison.
 */
function buttonByLabel(label, within, { exact = false, match } = {}) {
  const matches = match ?? (text => (exact ? text === label : text.includes(label)))
  return [...within.querySelectorAll('button')].find(button => matches(button.textContent ?? ''))
}

/** Whether a button under `within` matches `label`, as in `buttonByLabel`. */
function hasButton(label, within, options) {
  return buttonByLabel(label, within, options) !== undefined
}

/** The localStorage key the panel uses for one tab's expansion state. */
function expansionKey(mode) {
  return `dsh-feature-workbench.expanded.${mode}`
}

/** One envelope-shaped fetch response. */
function envelope(value, ok = true) {
  return {
    ok: true,
    status: 200,
    async json() {
      return ok ? { ok: true, value } : { ok: false, error: String(value) }
    },
  }
}

test('the panel renders and opens the create form', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost:1234/',
    pretendToBeVisual: true,
  })
  const { window } = dom
  globalThis.window = window
  globalThis.document = window.document
  try {
    Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
  } catch {
    // Node's own navigator is getter-only; the jsdom one is only needed by
    // libraries that read it lazily, and React does not.
  }
  globalThis.HTMLElement = window.HTMLElement
  globalThis.Node = window.Node
  globalThis.getComputedStyle = window.getComputedStyle.bind(window)
  window.HTMLElement.prototype.scrollIntoView = () => {}
  window.requestAnimationFrame ??= (callback) => setTimeout(callback, 0)

  // The list carries card headers only; the open card asks for its detail.
  const workspaces = {
    root: '/tmp/project',
    workspaces: [{
      name: 'feat-demo',
      dir: '/tmp/project/feat-demo',
      repoCount: 1,
      branches: ['feat/demo'],
    }],
    legacy: [],
    warnings: [],
    boundWorkspace: 'feat-demo',
    boundRepo: 'taichu-info',
    sessionLabel: 'dcu-mlu 监控',
    scannedAt: new Date().toISOString(),
    truncated: false,
  }
  const demoDetail = {
    root: '/tmp/project',
    workspace: {
      name: 'feat-demo',
      dir: '/tmp/project/feat-demo',
      repos: [{
        name: 'taichu-info',
        path: '/tmp/project/feat-demo/taichu-info',
        branch: 'feat/demo',
        dirty: false,
        integrationBranch: 'dev',
        release: { state: 'pending', branch: 'dev', ahead: 1, behind: 2 },
      }],
      docs: [{ path: 'docs/prd.md', kind: 'prd', label: 'PRD' }],
    },
    warnings: [],
    scannedAt: new Date().toISOString(),
  }
  const calls = []
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    // Basic information is its own read-only request: the list never carries it.
    if (/\/workspace\/api\/workspaces\/feat-demo\/completeness(?:\?|$)/u.test(String(url))) {
      return envelope({
        workspace: 'feat-demo',
        count: 2,
        missing: [
          { key: 'proto.link', label: '产品原型' },
          { key: 'repo.start', label: '启动命令' },
        ],
        scannedAt: new Date().toISOString(),
      })
    }
    if (/\/workspace\/api\/workspaces\/feat-demo(?:\?|$)/u.test(String(url))) return envelope(demoDetail)
    if (String(url).includes('/repos')) {
      return envelope([{
        name: 'taichu-info',
        path: '/tmp/project/taichu-info',
        origin: 'git@gitee.com:acme/taichu-info.git',
        group: '',
        dirty: false,
        currentBranch: 'main',
        defaultBranch: 'main',
        branches: ['main', 'feat/some-long-workspace', 'origin/main'],
      }])
    }
    if (String(url).includes('/pulls')) return envelope({
      tokenConfigured: true,
      workspaces: [{
        workspace: 'feat-demo',
        repos: [{
          repo: 'taichu-info',
          host: 'gitee.com',
          ownerRepo: 'acme/taichu-info',
          branch: 'feat/demo',
          pulls: [
            { number: 7, title: '进行中的改动', state: 'open', branch: 'feat/demo', url: 'https://gitee.com/acme/taichu-info/pulls/7', updatedAt: '' },
            { number: 8, title: '已经合入的改动', state: 'merged', branch: 'feat/demo', url: 'https://gitee.com/acme/taichu-info/pulls/8', updatedAt: '' },
          ],
        }],
      }],
      notes: [],
      scannedAt: '',
    })
    if (String(url).includes('/bindings')) {
      return envelope({
        active: { workspace: 'feat-demo', slot: 'taichu-info', path: '/tmp/project/feat-demo/taichu-info' },
        entries: [
          { path: '/tmp/project/feat-demo/taichu-info', workspace: 'feat-demo', slot: 'taichu-info', branch: 'feat/demo', lastUsedAt: '' },
          { path: '/tmp/project/feat-demo/taichu-api', workspace: 'feat-demo', slot: 'taichu-api', branch: 'feat/other', lastUsedAt: '' },
        ],
      })
    }
    if (String(url).includes('/doc')) return envelope({ path: 'docs/prd.md', text: '# PRD\n正文内容', bytes: 12, truncated: false })
    return envelope(workspaces)
  }

  let loaded
  window.__ModuleLoader__ = { load(definition) { loaded = definition } }
  const code = await readFile(resolve(root, 'lib', 'client.js'), 'utf8')
  new Function('window', 'document', code)(window, window.document)
  assert.ok(loaded !== undefined)
  const module = loaded.factory(require)

  const registered = new Map()
  const ctx = {
    effect(callback) { callback() },
    slots: {
      inject(_name, factory) { return factory() },
      register(spec, component) {
        registered.set(`${spec.name}:${spec.key ?? spec.id ?? ''}`, component)
        return () => {}
      },
    },
    sidebarRightTabs: { register() { return () => {} } },
    sidebarRight: {
      mounted: { subscribe() { return () => {} }, getSnapshot() { return 'session-x' } },
    },
  }
  module.apply(ctx)
  const Body = registered.get('conversation.view:dsh-feature-workbench')
  assert.ok(Body !== undefined, 'panel body registered')

  const { createRoot } = await import('react-dom/client')
  const container = document.getElementById('root')
  const rootReact = createRoot(container)
  const errors = []
  const originalError = console.error
  console.error = (...args) => { errors.push(args.join(' ')) }
  try {
    rootReact.render(React.createElement(Body))
    // The title, the detail, and the completeness badge come from three
    // independent requests; wait for all of them rather than for 50ms.
    const paint = () => container.textContent ?? ''
    await waitFor(
      () => /dcu-mlu 监控/u.test(paint()) && /集成发布：dev/u.test(paint()) && /基本信息 2 项待补/u.test(paint()),
      'its first fully loaded screen',
    )
    assert.match(container.textContent, /会话/u, `panel rendered: ${container.textContent?.slice(0, 120)}`)
    // Humans read the title; the raw id stays in the tooltip only.
    assert.match(container.textContent, /dcu-mlu 监控/u)
    // Ownership is always rendered, even when nobody owns the Workspace.
    assert.match(container.textContent, /未绑定/u)
    assert.match(container.textContent, /集成发布：dev/u)
    assert.doesNotMatch(container.textContent, /session-x/u)
    // Two remembered worktrees of the same requirement collapse into one row.
    assert.match(container.textContent, /最近使用 · 1/u)
    // The Workspace directory itself must be visible on the card.
    assert.match(container.textContent, /\/tmp\/project\/feat-demo/u)
    assert.equal([...container.querySelectorAll('span')].filter(node => node.textContent === 'feat-demo').length, 1)
    assert.doesNotMatch(container.textContent, /最近使用 · 2/u)

    // Basic information is a badge next to the ownership pill, listing what is
    // still unanswered and saying how to complete it.
    assert.match(container.textContent, /基本信息 2 项待补/u)
    assert.match(container.textContent, /产品原型、启动命令/u)
    assert.match(container.textContent, /在会话里说「补全这个需求的基本信息」/u)
    const missingBadge = [...container.querySelectorAll('span')]
      .find(node => node.textContent === '基本信息 2 项待补')
    assert.ok(missingBadge !== undefined, 'missing-items badge rendered')
    assert.equal(missingBadge.tagName, 'SPAN', 'the badge is read-only, not a button')
    // The only click it can cause is the card toggle it sits in: interviews are
    // started by an Agent turn, never by the panel.
    const badgeOwner = missingBadge.closest('button')
    assert.ok(badgeOwner !== undefined, 'the badge sits in the card header')
    assert.equal(badgeOwner.getAttribute('title'), '/tmp/project/feat-demo', 'a click only toggles this card')

    // Documents are grouped by directory and start collapsed, so the row is
    // only reachable after opening its group.
    const docsGroup = buttonByLabel('docs', container)
    assert.ok(docsGroup !== undefined, 'document directory present')
    docsGroup.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await waitFor(
      () => hasButton('PRD', container),
      'the opened documents directory',
    )

    // The document reader is the other early-returning view: opening it must
    // keep the same hook order as the list.
    const docButton = buttonByLabel('PRD', container)
    assert.ok(docButton !== undefined, 'document row present')
    docButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await waitFor(() => /正文内容/u.test(paint()), 'the opened document')
    assert.match(container.textContent, /正文内容/u, `document opened: ${container.textContent?.slice(0, 200)}`)
    const backButton = buttonByLabel('返回', container)
    assert.ok(backButton !== undefined)
    backButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await waitFor(() => !/正文内容/u.test(paint()), 'the document reader to close')

    const addButton = buttonByLabel('＋ 添加开发仓库', container, { exact: true })
    assert.ok(addButton !== undefined)
    addButton.click()
    await waitFor(() => /添加开发仓库 · feat-demo/u.test(paint()), 'the add developer repository form')
    assert.match(container.textContent, /添加开发仓库 · feat-demo/u)
    assert.equal(container.querySelector('input[placeholder="feat-dcu-mlu"]').readOnly, true)
    assert.equal([...container.querySelectorAll('input[type="checkbox"]')].at(-1).checked, false)
    buttonByLabel('取消', container, { exact: true }).click()
    await waitFor(
      () => hasButton('添加参考仓库', container),
      'the panel after the add form closes',
    )
    // 添加参考仓库 is its own page with the same repo picker and an existing-branch choice.
    const refButton = buttonByLabel('添加参考仓库', container)
    assert.ok(refButton !== undefined)
    refButton.click()
    await waitFor(
      () => /添加参考仓库 · feat-demo/u.test(paint())
        && /2\. 选择分支/u.test(paint())
        && /taichu-info/u.test(paint()),
      'the add reference repository form with its repositories',
    )
    assert.match(container.textContent, /添加参考仓库 · feat-demo/u)
    assert.match(container.textContent, /2\. 选择分支/u)
    assert.match(container.textContent, /taichu-info/u)
    buttonByLabel('取消', container, { exact: true }).click()
    await waitFor(
      () => /进行中的改动/u.test(paint()) && /已合并\/已关闭 1 个/u.test(paint()),
      'the PR column back on the panel',
    )
    // Only in-progress PRs show; merged ones fold behind a toggle.
    assert.match(container.textContent, /进行中的改动/u)
    assert.doesNotMatch(container.textContent, /已经合入的改动/u)
    assert.match(container.textContent, /已合并\/已关闭 1 个/u)
    const prLink = [...container.querySelectorAll('a')].find(link => link.textContent?.includes('#7'))
    assert.ok(prLink !== undefined)
    prLink.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true }))
    await waitFor(
      () => /在 DSH 浏览器打开/u.test(paint()) && /在系统浏览器打开/u.test(paint()),
      'the PR action menu',
    )
    assert.match(container.textContent, /在 DSH 浏览器打开/u)
    assert.match(container.textContent, /在系统浏览器打开/u)
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }))
    await waitFor(() => !/在 DSH 浏览器打开/u.test(paint()), 'the PR action menu to close')

    const removeButton = buttonByLabel('移除', container, { exact: true })
    assert.ok(removeButton !== undefined)
    removeButton.click()
    await waitFor(() => /确认移除/u.test(paint()), 'the remove confirmation')
    assert.match(container.textContent, /确认移除/u)
    assert.ok(!calls.some(url => url.includes('/remove')), 'confirmation alone does not remove files')
    buttonByLabel('取消', container, { exact: true }).click()
    await waitFor(
      () => !/确认移除/u.test(paint()),
      'the remove confirmation to close',
    )

    const createButton = buttonByLabel('新建', container)
    assert.ok(createButton !== undefined, 'create button present')
    createButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await waitFor(
      () => /新建 Workspace/u.test(paint())
        && /taichu-info/u.test(paint())
        && calls.some(url => url.includes('/repos')),
      'the create form with its repository list',
    )

    if (!/新建工作区/u.test(container.textContent ?? '')) {
      console.log('REACT ERRORS:\n' + errors.join('\n---\n'))
    }
    assert.match(container.textContent, /新建 Workspace/u, `create form opened: ${container.textContent?.slice(0, 200)}`)
    assert.match(container.textContent, /选择仓库|已选/u)
    assert.ok(calls.some(url => url.includes('/repos')), 'repos endpoint requested')
    // Selecting a repository reveals its editor; the development branch is a
    // searchable picker whose list includes the checkout's existing branches.
    const repoLabel = [...container.querySelectorAll('label')]
      .find(label => label.textContent?.includes('taichu-info'))
    assert.ok(repoLabel !== undefined, 'repository row present')
    const repoCheckbox = repoLabel.querySelector('input[type="checkbox"]')
    repoCheckbox.click()
    await waitFor(
      () => hasButton('自动新建', container),
      'the branch picker after selecting a repository',
    )

    const branchTrigger = buttonByLabel('自动新建', container)
    assert.ok(branchTrigger !== undefined, 'branch picker present')
    branchTrigger.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await waitFor(
      () => [...container.querySelectorAll('input')].some(input => input.placeholder === '搜索分支…'),
      'the opened branch search',
    )
    const search = [...container.querySelectorAll('input')]
      .find(input => input.placeholder === '搜索分支…')
    assert.ok(search !== undefined, 'branch search opened')
    search.value = 'some-long'
    search.dispatchEvent(new window.Event('input', { bubbles: true }))
    await waitFor(
      () => hasButton('feat/some-long-workspace', container),
      'the filtered branch option',
    )
    const option = buttonByLabel('feat/some-long-workspace', container)
    assert.ok(option !== undefined, 'existing branch listed')
    option.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await waitFor(
      () => !search.isConnected
        && hasButton('feat/some-long-workspace', container),
      'the picker to close with the chosen branch',
    )
    assert.equal(search.isConnected, false, 'picker closed after choosing')
    const reassigned = buttonByLabel('feat/some-long-workspace', container)
    assert.ok(reassigned !== undefined, 'chosen branch shown on the trigger')

    // Choosing the branch the main checkout holds offers the release option.
    const reopened = buttonByLabel('feat/some-long-workspace', container)
    reopened.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await waitFor(
      () => hasButton('main', container, { match: text => text.trim().startsWith('main') }),
      'the branch list with the current branch',
    )
    const mainOption = buttonByLabel('main', container, { match: text => text.trim().startsWith('main') })
    assert.ok(mainOption !== undefined, 'current branch listed')
    mainOption.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await waitFor(() => /主检出占用/u.test(paint()), 'the main-checkout occupancy warning')
    assert.match(container.textContent, /主检出占用/u)
    buttonByLabel('取消', container, { exact: true }).click()
    await waitFor(
      () => !/新建 Workspace/u.test(paint()),
      'the create form to close',
    )

  } finally {
    console.error = originalError
    rootReact.unmount()
  }
  assert.deepEqual(errors.filter(message => !message.includes('act(')), [], 'no React errors')
})
test('a crashing panel reports the error instead of rendering blank', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost:1234/',
    pretendToBeVisual: true,
  })
  const { window } = dom
  globalThis.window = window
  globalThis.document = window.document
  globalThis.HTMLElement = window.HTMLElement
  globalThis.Node = window.Node
  globalThis.getComputedStyle = window.getComputedStyle.bind(window)
  globalThis.fetch = async () => envelope({
    root: '/tmp/project',
    workspaces: [],
    legacy: [],
    warnings: [],
    boundWorkspace: 'feat-demo',
    boundRepo: 'taichu-info',
    sessionLabel: 'dcu-mlu 监控',
    scannedAt: '',
    truncated: false,
  })

  let loaded
  window.__ModuleLoader__ = { load(definition) { loaded = definition } }
  const code = await readFile(resolve(root, 'lib', 'client.js'), 'utf8')
  new Function('window', 'document', code)(window, window.document)
  const module = loaded.factory(require)

  const registered = new Map()
  const ctx = {
    effect(callback) { callback() },
    slots: {
      inject(_name, factory) { return factory() },
      register(spec, component) {
        registered.set(`${spec.name}:${spec.key ?? spec.id ?? ''}`, component)
        return () => {}
      },
    },
    sidebarRightTabs: { register() { return () => {} } },
    sidebarRight: {
      mounted: {
        subscribe() { return () => {} },
        getSnapshot() { throw new Error('snapshot exploded') },
      },
    },
  }
  module.apply(ctx)
  const Body = registered.get('conversation.view:dsh-feature-workbench')

  const { createRoot } = await import('react-dom/client')
  const container = document.getElementById('root')
  const rootReact = createRoot(container)
  const originalError = console.error
  console.error = () => {}
  try {
    rootReact.render(React.createElement(Body))
    await waitFor(() => /渲染失败/u.test(container.textContent ?? ''), 'the error boundary')
    assert.match(container.textContent, /渲染失败/u, `boundary text: ${container.textContent}`)
    assert.match(container.textContent, /snapshot exploded/u)
  } finally {
    console.error = originalError
    rootReact.unmount()
  }
})

test('the two tabs share one request per batch', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost:1234/',
    pretendToBeVisual: true,
  })
  const { window } = dom
  globalThis.window = window
  globalThis.document = window.document
  try {
    Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
  } catch {
    // Node's own navigator is getter-only and unused by React.
  }
  globalThis.HTMLElement = window.HTMLElement
  globalThis.Node = window.Node
  globalThis.getComputedStyle = window.getComputedStyle.bind(window)

  const workspaces = {
    root: '/tmp/project',
    workspaces: [{
      name: 'feat-demo',
      dir: '/tmp/project/feat-demo',
      repoCount: 1,
      branches: ['feat/demo'],
    }],
    legacy: [],
    warnings: [],
    boundWorkspace: 'feat-demo',
    boundRepo: 'taichu-info',
    sessionLabel: 'dcu-mlu 监控',
    scannedAt: new Date().toISOString(),
    truncated: false,
  }
  const detail = {
    root: '/tmp/project',
    workspace: {
      name: 'feat-demo',
      dir: '/tmp/project/feat-demo',
      repos: [{ name: 'taichu-info', path: '/tmp/project/feat-demo/taichu-info', branch: 'feat/demo', dirty: false }],
      docs: [{ path: 'docs/prd.md', kind: 'prd', label: 'PRD' }],
    },
    warnings: [],
    scannedAt: new Date().toISOString(),
  }
  const calls = []
  globalThis.fetch = async url => {
    calls.push(String(url))
    if (/\/workspace\/api\/workspaces\/feat-demo(?:\?|$)/u.test(String(url))) return envelope(detail)
    if (String(url).includes('/bindings')) return envelope({ active: undefined, entries: [] })
    if (String(url).includes('/sessions')) return envelope({ sessions: [] })
    if (String(url).includes('/legacy-bindings')) return envelope({ bindings: [], superseded: [] })
    if (String(url).includes('/pulls')) return envelope({ tokenConfigured: false, workspaces: [], notes: [], scannedAt: '' })
    if (String(url).includes('/cleanup-projects')) return envelope({ removed: [] })
    return envelope(workspaces)
  }

  let loaded
  window.__ModuleLoader__ = { load(definition) { loaded = definition } }
  const code = await readFile(resolve(root, 'lib', 'client.js'), 'utf8')
  new Function('window', 'document', code)(window, window.document)
  const module = loaded.factory(require)

  const registered = new Map()
  const ctx = {
    effect(callback) { callback() },
    slots: {
      inject(_name, factory) { return factory() },
      register(spec, component) {
        registered.set(`${spec.name}:${spec.key ?? spec.id ?? ''}`, component)
        return () => {}
      },
    },
    sidebarRightTabs: { register() { return () => {} } },
    sidebarRight: {
      mounted: { subscribe() { return () => {} }, getSnapshot() { return 'session-x' } },
    },
  }
  module.apply(ctx)
  const SessionBody = registered.get('conversation.view:dsh-feature-workbench')
  const AdminBody = registered.get('sidebar.right.pane.tab:dsh-feature-workbench-admin')
  assert.ok(SessionBody !== undefined, 'session body registered')
  assert.ok(AdminBody !== undefined, 'admin body registered')

  const { createRoot } = await import('react-dom/client')
  const sessionContainer = window.document.createElement('div')
  const adminContainer = window.document.createElement('div')
  window.document.body.append(sessionContainer, adminContainer)
  const sessionRoot = createRoot(sessionContainer)
  const adminRoot = createRoot(adminContainer)
  const originalError = console.error
  console.error = () => {}
  try {
    // Open the management tab first, then switch to the Session view: the list
    // it already loaded covers the narrower read, so nothing is fetched twice.
    adminRoot.render(React.createElement(AdminBody))
    await waitFor(
      () => /feat-demo/u.test(adminContainer.textContent ?? '')
        && calls.some(url => url.includes('/workspace/api/workspaces'))
        && calls.some(url => url.includes('/settings-api/legacy-bindings'))
        && calls.some(url => url.includes('/settings-api/bindings'))
        && calls.some(url => url.includes('/settings-api/sessions'))
        && calls.some(url => url.includes('/cleanup-projects')),
      'the management tab to paint and issue its shared batches',
    )
    sessionRoot.render(React.createElement(SessionBody))
    await waitFor(
      () => /taichu-info/u.test(sessionContainer.textContent ?? ''),
      'the Session view to load its bound detail',
    )

    const count = fragment => calls.filter(url => url.includes(fragment)).length
    // The lightweight list is what both tabs share; a detail belongs to one card.
    const listCalls = calls.filter(url => (
      url.includes('/workspace/api/workspaces')
      && !/\/workspace\/api\/workspaces\/[^/?#]+/u.test(url)
    ))
    assert.equal(listCalls.length, 1, 'switching tabs reuses the loaded list')
    assert.equal(count('/settings-api/bindings'), 1, 'bindings are one batch for both tabs')
    assert.equal(count('/settings-api/sessions'), 1, 'sessions are one batch for both tabs')
    assert.equal(count('/settings-api/legacy-bindings'), 1, 'legacy bindings are one batch for both tabs')
    assert.equal(count('/cleanup-projects'), 1, 'the self-heal cleanup runs once per page')
  } finally {
    console.error = originalError
    sessionRoot.unmount()
    adminRoot.unmount()
  }
})

/** Default replies for the batches that ride behind the list. */
const BACKGROUND_REPLIES = [
  ['/settings-api/legacy-bindings', { bindings: [], superseded: [] }],
  ['/settings-api/bindings', { active: undefined, entries: [] }],
  ['/settings-api/sessions', { sessions: [] }],
  ['/settings-api/pulls', { tokenConfigured: false, workspaces: [], notes: [], scannedAt: '' }],
  ['/cleanup-projects', { removed: [] }],
]

/**
 * Mount one built panel body against a stubbed Host.
 *
 * The panel's data contract has two requests: a lightweight list and a per-card
 * detail. This helper answers both and records what the panel actually asked
 * for, which is how the laziness assertions below are made.
 * @param options - tab mode, list payload, detail payloads, extra replies,
 *   detail failures, response gates, and local-storage values seeded before
 *   the mount.
 * @returns the container, the recorded calls, and small DOM helpers.
 */
async function mountPanel(options) {
  const {
    mode = 'session',
    list,
    detail = {},
    replies = [],
    eventSource = false,
    // Explicit gates replace fixed delays: they hold a reply until the test has
    // inspected the state before it arrives, instead of guessing how long the
    // data takes on this machine.
    listGate,
    detailGate,
    detailFailures = {},
    stored = {},
  } = options
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost:1234/',
    pretendToBeVisual: true,
  })
  const { window } = dom
  globalThis.window = window
  globalThis.document = window.document
  try {
    Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
  } catch {
    // Node's own navigator is getter-only and unused by React.
  }
  globalThis.HTMLElement = window.HTMLElement
  globalThis.Node = window.Node
  globalThis.getComputedStyle = window.getComputedStyle.bind(window)
  window.HTMLElement.prototype.scrollIntoView = () => {}
  window.requestAnimationFrame ??= callback => setTimeout(callback, 0)

  const calls = []
  const routes = [...replies, ...BACKGROUND_REPLIES]
  // The first N reads of a Workspace fail, so a retry has something to retry.
  const failuresLeft = { ...detailFailures }
  globalThis.fetch = async url => {
    const target = String(url)
    calls.push(target)
    // Basic information is a read-only badge request, answered separately so the
    // list never has to carry it; these tests only need "nothing is missing".
    if (/\/workspace\/api\/workspaces\/[^/?#]+\/completeness(?:\?|$)/u.test(target)) {
      return envelope({ workspace: '', count: 0, missing: [], scannedAt: new Date().toISOString() })
    }
    // A card's detail is `GET /workspace/api/workspaces/<slot>`; the list is the
    // bare `/workspaces` route without a trailing segment.
    const asked = /\/workspace\/api\/workspaces\/([^/?#]+)(?:\?|$)/u.exec(target)
    if (asked !== null) {
      const name = decodeURIComponent(asked[1])
      if (detailGate !== undefined) await detailGate
      if ((failuresLeft[name] ?? 0) > 0) {
        failuresLeft[name] -= 1
        return envelope(`详情读取失败：${name}`, false)
      }
      return detail[name] === undefined ? envelope(`no detail for ${name}`, false) : envelope(detail[name])
    }
    if (target.includes('/workspace/api/workspaces')) {
      if (listGate !== undefined) await listGate
      return envelope(list)
    }
    for (const [fragment, value] of routes) if (target.includes(fragment)) return envelope(value)
    return envelope({})
  }
  const sources = []
  const streams = []
  if (eventSource) {
    class FakeEventSource {
      constructor(url) {
        sources.push(String(url))
        streams.push(this)
      }
      close() {}
    }
    window.EventSource = FakeEventSource
    globalThis.EventSource = FakeEventSource
  } else {
    window.EventSource = undefined
    delete globalThis.EventSource
  }

  let loaded
  window.__ModuleLoader__ = { load(definition) { loaded = definition } }
  const code = await readFile(resolve(root, 'lib', 'client.js'), 'utf8')
  new Function('window', 'document', code)(window, window.document)
  const module = loaded.factory(require)

  const registered = new Map()
  const ctx = {
    effect(callback) { callback() },
    slots: {
      inject(_name, factory) { return factory() },
      register(spec, component) {
        registered.set(`${spec.name}:${spec.key ?? spec.id ?? ''}`, component)
        return () => {}
      },
    },
    sidebarRightTabs: { register() { return () => {} } },
    sidebarRight: {
      mounted: { subscribe() { return () => {} }, getSnapshot() { return 'session-x' } },
    },
  }
  module.apply(ctx)
  const Body = registered.get(mode === 'admin'
    ? 'sidebar.right.pane.tab:dsh-feature-workbench-admin'
    : 'conversation.view:dsh-feature-workbench')
  assert.ok(Body !== undefined, `${mode} body registered`)

  const { createRoot } = await import('react-dom/client')
  const container = window.document.getElementById('root')
  // Seed before the first render: the panel reads its remembered expansion state
  // as soon as the list arrives.
  for (const [key, value] of Object.entries(stored)) window.localStorage.setItem(key, value)
  // The first snapshot's effect reads this key to seed the expansion. Record
  // that read so tests can wait for the effect instead of racing it.
  const storedKey = expansionKey(mode)
  let expansionSeeded = false
  const storedGet = window.Storage.prototype.getItem
  window.Storage.prototype.getItem = function getItem(key) {
    if (key === storedKey) expansionSeeded = true
    return storedGet.call(this, key)
  }
  const rootReact = createRoot(container)
  const errors = []
  const originalError = console.error
  console.error = (...args) => { errors.push(args.join(' ')) }
  let renders = 0
  const paint = () => {
    rootReact.render(
      React.createElement(
        React.Profiler,
        { id: 'panel', onRender: () => { renders += 1 } },
        React.createElement(Body),
      ),
    )
  }
  paint()
  return {
    window,
    container,
    calls,
    sources,
    errors,
    /** Committed renders of the panel root. */
    renders: () => renders,
    /** Whether the first snapshot's effect has seeded the expansion. */
    expansionSeeded: () => expansionSeeded,
    /** Deliver one SSE message, as the Host would. */
    fireEvent: (data = '{}') => {
      for (const stream of streams) stream.onmessage?.({ data })
    },
    /** Everything currently on screen. */
    text: () => container.textContent ?? '',
    /** Requests for the lightweight list, never for a card's detail. */
    listCalls: () => calls.filter(url => (
      url.includes('/workspace/api/workspaces')
      && !/\/workspace\/api\/workspaces\/[^/?#]+/u.test(url)
    )),
    /** Workspaces whose detail was requested, in request order. */
    detailCalls: () => calls
      .map(url => /\/workspace\/api\/workspaces\/([^/?#]+)(?:\?|$)/u.exec(url)?.[1])
      .filter(name => name !== undefined)
      .map(name => decodeURIComponent(name)),
    /** One Workspace's card element, found by the name in its header. */
    sectionOf: name => [...container.querySelectorAll('section')]
      .find(section => section.querySelector('strong')?.textContent === name),
    /** Click the first button under `within` whose label contains `label`. */
    clickButton(label, within = container) {
      const button = buttonByLabel(label, within)
      assert.ok(button !== undefined, `button ${label}`)
      button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    },
    /**
     * Pause for a fixed time. Only for tests whose subject is time passing —
     * spacing events, or observing that no request happens in a window. Wait
     * for a condition with waitFor everywhere else, and say why at the call.
     */
    settle: (ms = 80) => new Promise(resolveNext => setTimeout(resolveNext, ms)),
    unmount() {
      console.error = originalError
      rootReact.unmount()
      window.Storage.prototype.getItem = storedGet
    },
  }
}

test('a card is a header until opened, and only open cards ask for detail', async () => {
  const list = {
    root: '/tmp/project',
    workspaces: [
      { name: 'feat-demo', dir: '/tmp/project/feat-demo', repoCount: 2, branches: ['feat/demo'], owner: 'session-x', sessions: ['session-x'] },
      { name: 'feat-other', dir: '/tmp/project/feat-other', repoCount: 1, branches: ['feat/other'] },
    ],
    legacy: [],
    warnings: [],
    boundWorkspace: 'feat-demo',
    boundRepo: '',
    sessionLabel: 'dcu-mlu 监控',
    scannedAt: new Date().toISOString(),
    truncated: false,
  }
  const demoDetail = {
    root: '/tmp/project',
    workspace: {
      name: 'feat-demo',
      dir: '/tmp/project/feat-demo',
      repos: [
        { name: 'taichu-info', path: '/tmp/project/feat-demo/taichu-info', branch: 'feat/demo', dirty: false },
        { name: 'taichu-api', path: '/tmp/project/feat-demo/taichu-api', branch: 'feat/demo', dirty: false },
      ],
      docs: [{ path: 'docs/prd.md', kind: 'prd', label: 'PRD' }],
    },
    warnings: [],
    scannedAt: new Date().toISOString(),
  }
  const otherDetail = {
    root: '/tmp/project',
    workspace: {
      name: 'feat-other',
      dir: '/tmp/project/feat-other',
      repos: [{ name: 'taichu-other', path: '/tmp/project/feat-other/taichu-other', branch: 'feat/other', dirty: false }],
      docs: [{ path: 'docs/design.md', kind: 'design', label: '设计' }],
    },
    warnings: [],
    scannedAt: new Date().toISOString(),
  }
  const panel = await mountPanel({
    mode: 'admin',
    list,
    detail: { 'feat-demo': demoDetail, 'feat-other': otherDetail },
  })
  try {
    await waitFor(
      () => adminFirstPaintSettled(panel)
        && /2 仓库/u.test(panel.text())
        && /feat\/other/u.test(panel.text()),
      'the card headers from the list',
    )
    // Both headers are painted from the list alone: name, branch, repo count.
    assert.match(panel.text(), /feat-demo/u)
    assert.match(panel.text(), /feat-other/u)
    assert.match(panel.text(), /2 仓库/u)
    assert.match(panel.text(), /feat\/other/u)
    // These cards are complete, so no badge is painted at all.
    assert.doesNotMatch(panel.text(), /基本信息/u)
    // The management tab starts fully collapsed: no card asks for detail.
    assert.deepEqual(panel.detailCalls(), [])
    panel.clickButton('feat-demo', panel.sectionOf('feat-demo'))
    await waitFor(
      () => /taichu-info/u.test(panel.sectionOf('feat-demo')?.textContent ?? ''),
      'the opened card detail',
    )
    assert.deepEqual(panel.detailCalls(), ['feat-demo'], 'only the card the user opens asks for detail')
    const open = panel.sectionOf('feat-demo')
    assert.match(open.textContent, /taichu-info/u)
    // Its documents wait behind their directory heading too.
    assert.doesNotMatch(open.textContent, /PRD/u)
    panel.clickButton('docs', open)
    await waitFor(
      () => /PRD/u.test(panel.sectionOf('feat-demo')?.textContent ?? ''),
      'the opened document directory',
    )
    assert.match(panel.sectionOf('feat-demo').textContent, /PRD/u)
    // A collapsed card renders no detail-dependent row at all.
    const collapsed = panel.sectionOf('feat-other')
    assert.doesNotMatch(collapsed.textContent, /taichu-other/u)
    assert.doesNotMatch(collapsed.textContent, /设计/u)

    panel.clickButton('feat-other', collapsed)
    await waitFor(
      () => /taichu-other/u.test(panel.sectionOf('feat-other')?.textContent ?? ''),
      'the other card detail',
    )
    assert.deepEqual(panel.detailCalls().sort(), ['feat-demo', 'feat-other'], 'opening a card loads that card')
    assert.match(panel.sectionOf('feat-other').textContent, /taichu-other/u)
  } finally {
    panel.unmount()
  }
})

test('the open card shows a loading placeholder while its detail is on the way', async () => {
  let releaseDetail = () => {}
  const detailGate = new Promise(resolve => { releaseDetail = resolve })
  const panel = await mountPanel({
    mode: 'session',
    list: {
      root: '/tmp/project',
      workspaces: [{ name: 'feat-demo', dir: '/tmp/project/feat-demo', repoCount: 1, branches: ['feat/demo'], owner: 'session-x' }],
      legacy: [],
      warnings: [],
      boundWorkspace: 'feat-demo',
      boundRepo: '',
      scannedAt: new Date().toISOString(),
      truncated: false,
    },
    detail: {
      'feat-demo': {
        root: '/tmp/project',
        workspace: {
          name: 'feat-demo',
          dir: '/tmp/project/feat-demo',
          repos: [{ name: 'taichu-info', path: '/tmp/project/feat-demo/taichu-info', branch: 'feat/demo', dirty: false }],
          docs: [{ path: 'docs/prd.md', kind: 'prd', label: 'PRD' }],
        },
        warnings: [],
        scannedAt: new Date().toISOString(),
      },
    },
    // Held until the test has seen the placeholder; a guessed delay would race.
    detailGate,
  })
  try {
    await waitFor(
      () => /1 仓库/u.test(panel.sectionOf('feat-demo')?.textContent ?? '')
        && /正在加载仓库与文档/u.test(panel.sectionOf('feat-demo')?.textContent ?? ''),
      'the open card with its loading placeholder',
    )
    const card = panel.sectionOf('feat-demo')
    // The header is already usable from the list, and the body says what it is
    // waiting for — it never claims "0 仓库" while the detail is in flight.
    assert.match(card.textContent, /1 仓库/u)
    assert.match(card.textContent, /正在加载仓库与文档/u)
    releaseDetail()
    await waitFor(
      () => /taichu-info/u.test(panel.sectionOf('feat-demo')?.textContent ?? ''),
      'the loaded card detail',
    )
    const loaded = panel.sectionOf('feat-demo')
    assert.doesNotMatch(loaded.textContent, /正在加载仓库与文档/u)
    assert.match(loaded.textContent, /taichu-info/u)
    assert.match(loaded.textContent, /1 文档/u, 'the document count joins once detail arrives')
  } finally {
    releaseDetail()
    panel.unmount()
  }
})

/** The two-card project the laziness tests drive. */
function twoCardProject() {
  const list = {
    root: '/tmp/project',
    workspaces: [
      { name: 'feat-demo', dir: '/tmp/project/feat-demo', repoCount: 2, branches: ['feat/demo'], owner: 'session-x' },
      { name: 'feat-other', dir: '/tmp/project/feat-other', repoCount: 1, branches: ['feat/other'] },
    ],
    legacy: [],
    warnings: [],
    boundWorkspace: 'feat-demo',
    boundRepo: '',
    sessionLabel: 'dcu-mlu 监控',
    scannedAt: new Date().toISOString(),
    truncated: false,
  }
  const detail = {
    'feat-demo': {
      root: '/tmp/project',
      workspace: {
        name: 'feat-demo',
        dir: '/tmp/project/feat-demo',
        repos: [
          { name: 'taichu-info', path: '/tmp/project/feat-demo/taichu-info', branch: 'feat/demo', dirty: false },
          { name: 'taichu-api', path: '/tmp/project/feat-demo/taichu-api', branch: 'feat/demo', dirty: false },
        ],
        docs: [{ path: 'docs/prd.md', kind: 'prd', label: 'PRD' }],
      },
      warnings: [],
      scannedAt: new Date().toISOString(),
    },
    'feat-other': {
      root: '/tmp/project',
      workspace: {
        name: 'feat-other',
        dir: '/tmp/project/feat-other',
        repos: [{ name: 'taichu-other', path: '/tmp/project/feat-other/taichu-other', branch: 'feat/other', dirty: false }],
        docs: [{ path: 'docs/design.md', kind: 'design', label: '设计' }],
      },
      warnings: [],
      scannedAt: new Date().toISOString(),
    },
  }
  return { list, detail }
}

/**
 * The management tab's first paint, including the effect that seeds the
 * remembered expansion.
 *
 * The headers come from the list alone, so waiting for them can return before
 * that effect has run; a click then gets overwritten by the seed.
 */
function adminFirstPaintSettled(panel) {
  return panel.expansionSeeded()
    && panel.sectionOf('feat-demo') !== undefined
    && panel.sectionOf('feat-other') !== undefined
}

test('collapsing a card asks for nothing, and re-expanding reuses the loaded detail', async () => {
  const { list, detail } = twoCardProject()
  // The Session tab opens its bound card; the management tab starts collapsed.
  const panel = await mountPanel({ mode: 'session', list, detail })
  try {
    await waitFor(
      () => /taichu-info/u.test(panel.sectionOf('feat-demo')?.textContent ?? ''),
      'the bound card detail',
    )
    assert.deepEqual(panel.detailCalls(), ['feat-demo'], 'only the bound Workspace starts open')

    // Collapsing drops the body without asking the Host anything.
    panel.clickButton('feat-demo', panel.sectionOf('feat-demo'))
    await waitFor(
      () => !/taichu-info/u.test(panel.sectionOf('feat-demo')?.textContent ?? ''),
      'the collapsed card body',
    )
    assert.doesNotMatch(panel.sectionOf('feat-demo').textContent, /taichu-info/u)
    assert.deepEqual(panel.detailCalls(), ['feat-demo'], 'collapsing issues no request')

    // Re-expanding reads nothing new: the detail is still on hand.
    panel.clickButton('feat-demo', panel.sectionOf('feat-demo'))
    await waitFor(
      () => /taichu-info/u.test(panel.sectionOf('feat-demo')?.textContent ?? ''),
      'the reused card detail',
    )
    assert.match(panel.sectionOf('feat-demo').textContent, /taichu-info/u)
    assert.deepEqual(panel.detailCalls(), ['feat-demo'], 'a loaded detail is reused, not refetched')
  } finally {
    panel.unmount()
  }
})

test('the expansion state is remembered when the panel is opened again', async () => {
  const { list, detail } = twoCardProject()
  const key = expansionKey('admin')
  const first = await mountPanel({ mode: 'admin', list, detail })
  let remembered
  try {
    await waitFor(() => adminFirstPaintSettled(first), 'the card headers')
    assert.deepEqual(first.detailCalls(), [], 'the management tab starts collapsed')
    // Leave the panel with a different card open than the default.
    first.clickButton('feat-demo', first.sectionOf('feat-demo'))
    await waitFor(
      () => /taichu-info/u.test(first.sectionOf('feat-demo')?.textContent ?? ''),
      'the opened feat-demo card',
    )
    first.clickButton('feat-other', first.sectionOf('feat-other'))
    await waitFor(
      () => /taichu-other/u.test(first.sectionOf('feat-other')?.textContent ?? ''),
      'the opened feat-other card',
    )
    first.clickButton('feat-demo', first.sectionOf('feat-demo'))
    await waitFor(
      () => first.window.localStorage.getItem(key) === JSON.stringify(['feat-other']),
      'the remembered expansion to drop feat-demo',
    )
    remembered = first.window.localStorage.getItem(key)
    assert.equal(remembered, JSON.stringify(['feat-other']), 'the user\'s own expansion is written to local storage')
  } finally {
    first.unmount()
  }

  // The next open restores it instead of falling back to the bound Workspace.
  const second = await mountPanel({
    mode: 'admin',
    list,
    detail,
    stored: { [key]: remembered ?? '[]' },
  })
  try {
    await waitFor(
      () => /taichu-other/u.test(second.sectionOf('feat-other')?.textContent ?? ''),
      'the remembered card detail',
    )
    assert.deepEqual(second.detailCalls(), ['feat-other'], 'the remembered card opens, the rest stay collapsed')
    assert.match(second.sectionOf('feat-other').textContent, /taichu-other/u)
    assert.doesNotMatch(second.sectionOf('feat-demo').textContent, /taichu-info/u)
  } finally {
    second.unmount()
  }
})

test('the management tab offers the legacy scan as an explicit action, never on open', async () => {
  const { list, detail } = twoCardProject()
  const scan = {
    root: '/tmp/project',
    legacy: [{ repo: 'taichu-info', path: '/tmp/project/taichu-info-parked', branch: 'feat/parked' }],
    scannedAt: new Date().toISOString(),
    cached: false,
  }
  const panel = await mountPanel({
    mode: 'admin',
    list,
    detail,
    replies: [['/workspace/api/legacy-worktrees', scan]],
  })
  try {
    await waitFor(
      () => adminFirstPaintSettled(panel) && /扫描遗留工作树/u.test(panel.text()),
      'the management tab to paint its list and the scan action',
    )
    // Opening the tab fetches the list and one card's detail; the legacy walk is
    // a user action, so it must not have been requested.
    assert.equal(
      panel.calls.filter(url => url.includes('/legacy-worktrees')).length,
      0,
      'opening the tab does not scan the project root',
    )
    assert.match(panel.text(), /扫描遗留工作树/u, 'the action is visible')
    assert.doesNotMatch(panel.text(), /taichu-info-parked/u)

    panel.clickButton('扫描遗留工作树')
    await waitFor(
      () => panel.calls.filter(url => url.includes('/legacy-worktrees')).length === 1
        && /taichu-info-parked/u.test(panel.text()),
      'the legacy scan result',
    )
    assert.equal(panel.calls.filter(url => url.includes('/legacy-worktrees')).length, 1, 'the action scans once')
    assert.match(panel.text(), /taichu-info-parked/u)
    assert.match(panel.text(), /遗留工作树 · 1/u)
  } finally {
    panel.unmount()
  }
})

test('the Session tab asks only for its bound Workspace detail, never the others', async () => {
  const { list, detail } = twoCardProject()
  // The Session owns a second Workspace, so both cards render; only the bound
  // one is allowed to cost a detail request.
  list.workspaces[1].owner = 'session-x'
  const panel = await mountPanel({ mode: 'session', list, detail })
  try {
    await waitFor(
      () => /taichu-info/u.test(panel.sectionOf('feat-demo')?.textContent ?? ''),
      'the bound Workspace detail',
    )
    // A first visit has no remembered expansion, so the bound Workspace is the
    // one card that opens and the one detail request.
    assert.deepEqual(panel.detailCalls(), ['feat-demo'], 'only the bound Workspace is read')
    assert.match(panel.sectionOf('feat-demo').textContent, /taichu-info/u)
    // The other Workspace stays in the list for switching, without a request.
    assert.match(panel.text(), /feat-other/u)
  } finally {
    panel.unmount()
  }
})

test('the Session tab remembers which cards the user left open', async () => {
  const { list, detail } = twoCardProject()
  // Both cards belong to the Session, so both can be opened from this tab.
  list.workspaces[1].owner = 'session-x'
  const key = expansionKey('session')
  const first = await mountPanel({ mode: 'session', list, detail })
  let remembered
  try {
    await waitFor(
      () => /taichu-info/u.test(first.sectionOf('feat-demo')?.textContent ?? ''),
      'the bound Workspace detail',
    )
    assert.deepEqual(first.detailCalls(), ['feat-demo'], 'the bound Workspace is the default open card')
    // The user collapses the bound card and opens the other one.
    first.clickButton('feat-demo', first.sectionOf('feat-demo'))
    await waitFor(
      () => !/taichu-info/u.test(first.sectionOf('feat-demo')?.textContent ?? ''),
      'the collapsed bound card',
    )
    first.clickButton('feat-other', first.sectionOf('feat-other'))
    await waitFor(
      () => /taichu-other/u.test(first.sectionOf('feat-other')?.textContent ?? '')
        && first.window.localStorage.getItem(key) === JSON.stringify(['feat-other']),
      'the opened feat-other card and its remembered expansion',
    )
    remembered = first.window.localStorage.getItem(key)
    assert.equal(remembered, JSON.stringify(['feat-other']), 'the Session tab writes the user\'s expansion')
  } finally {
    first.unmount()
  }

  // Reopening the Session tab restores it instead of falling back to the bound
  // Workspace, which is only the first-visit default.
  const second = await mountPanel({
    mode: 'session',
    list,
    detail,
    stored: { [key]: remembered ?? '[]' },
  })
  try {
    await waitFor(
      () => /taichu-other/u.test(second.sectionOf('feat-other')?.textContent ?? ''),
      'the remembered card detail',
    )
    assert.deepEqual(second.detailCalls(), ['feat-other'], 'the remembered card opens')
    assert.match(second.sectionOf('feat-other').textContent, /taichu-other/u)
    assert.doesNotMatch(second.sectionOf('feat-demo').textContent, /taichu-info/u)
  } finally {
    second.unmount()
  }
})

test('a change event does not re-read the open card', async () => {
  const { list, detail } = twoCardProject()
  const panel = await mountPanel({ mode: 'session', list, detail, eventSource: true })
  try {
    await waitFor(
      () => /taichu-info/u.test(panel.sectionOf('feat-demo')?.textContent ?? ''),
      'the initially loaded card',
    )
    const before = panel.detailCalls().length
    // The events arrive 60ms apart like real writes and the panel debounces for
    // 250ms; the spacing is deliberate time, not a wait for an async state.
    for (let index = 0; index < 3; index += 1) {
      panel.fireEvent()
      await panel.settle(60)
    }
    // The assertion is about a request that must NOT happen, so there is no
    // condition to wait for; let a bounded window pass past the 250ms debounce
    // so a broken implementation has time to make it.
    await panel.settle(200)
    const after = panel.detailCalls().length - before
    assert.equal(after, 0, `3 events re-read the open card ${after} times`)
  } finally {
    panel.unmount()
  }
})

test('a burst of change events coalesces into one refresh', async () => {
  const { list, detail } = twoCardProject()
  const panel = await mountPanel({ mode: 'admin', list, detail, eventSource: true })
  try {
    await waitFor(() => adminFirstPaintSettled(panel), 'the management list')
    const listsBefore = panel.listCalls().length
    const rendersBefore = panel.renders()
    // The Host pushes one event per change; a busy Agent produces them in
    // bursts. Space them like real arrivals so each one can start its own
    // refresh instead of sharing one in-flight request; the spacing is
    // deliberate time, not a wait for an async state.
    for (let index = 0; index < 5; index += 1) {
      panel.fireEvent()
      await panel.settle(60)
    }
    // The bounds below assert how much did NOT happen: wait a bounded window
    // past the 250ms debounce so a broken implementation that schedules another
    // refresh has time to make its request.
    await panel.settle(200)
    const lists = panel.listCalls().length - listsBefore
    const renders = panel.renders() - rendersBefore
    assert.ok(lists <= 1, `5 events caused ${lists} list refetches`)
    assert.ok(renders <= 2, `5 events caused ${renders} panel renders`)
  } finally {
    panel.unmount()
  }
})

test('the management tab starts collapsed even when the Session tab left cards open', async () => {
  const { list, detail } = twoCardProject()
  const panel = await mountPanel({
    mode: 'admin',
    list,
    detail,
    stored: { [expansionKey('session')]: JSON.stringify(['feat-other']) },
  })
  try {
    await waitFor(() => adminFirstPaintSettled(panel), 'the card headers')
    // The management tab is a browsing surface: it keeps its own expansion and
    // never borrows the Session tab's open card.
    assert.deepEqual(panel.detailCalls(), [], 'opening the management tab reads no detail')
    panel.clickButton('feat-demo', panel.sectionOf('feat-demo'))
    await waitFor(
      () => /taichu-info/u.test(panel.sectionOf('feat-demo')?.textContent ?? ''),
      'the opened card detail',
    )
    assert.deepEqual(panel.detailCalls(), ['feat-demo'], 'a card the user opens does load its detail')
  } finally {
    panel.unmount()
  }
})

test('documents are listed by directory and stay collapsed until asked', async () => {
  const { list, detail } = twoCardProject()
  detail['feat-demo'].workspace.docs = [
    { path: 'WORKSPACE.md', kind: 'index', label: '索引' },
    { path: 'docs/prd.md', kind: 'prd', label: 'PRD' },
    { path: 'docs/notes/alpha.md', kind: 'note', label: 'alpha' },
    { path: 'docs/notes/beta.md', kind: 'note', label: 'beta' },
    { path: 'docs/pr/12/review-code.md', kind: 'review', label: '12', pr: '12', author: 'code' },
  ]
  const panel = await mountPanel({ mode: 'session', list, detail })
  try {
    await waitFor(
      () => {
        const card = panel.sectionOf('feat-demo')
        return card !== undefined
          && /WORKSPACE\.md/u.test(card.textContent ?? '')
          && /docs\/notes/u.test(card.textContent ?? '')
          && /docs\/pr/u.test(card.textContent ?? '')
      },
      'the document groups on the card',
    )
    const card = panel.sectionOf('feat-demo')
    // One heading per directory, with its document count.
    assert.match(card.textContent, /docs\/notes/u)
    assert.match(card.textContent, /docs\/pr/u)
    // The generated index is pinned above the groups, so it stays reachable
    // while every directory is still collapsed.
    assert.match(card.textContent, /WORKSPACE\.md/u, 'the workspace index stays visible')
    assert.doesNotMatch(card.textContent, /alpha\.md/u, 'a directory keeps its files hidden until opened')
    panel.clickButton('docs/notes', card)
    await waitFor(
      () => /alpha\.md/u.test(panel.sectionOf('feat-demo')?.textContent ?? ''),
      'the opened notes directory',
    )
    assert.match(panel.sectionOf('feat-demo').textContent, /alpha\.md/u, 'opening a directory lists its files')
  } finally {
    panel.unmount()
  }
})

test('a live Session nested in a worktree still attributes to its Workspace card', async () => {
  const { list, detail } = twoCardProject()
  // Only the live sessions batch knows this owner: the list has nobody.
  delete list.workspaces[0].owner
  delete list.workspaces[0].sessions
  const panel = await mountPanel({
    mode: 'admin',
    list,
    detail,
    replies: [['/settings-api/sessions', {
      sessions: [{
        id: 'session-y',
        title: '另一个会话',
        cwd: '/tmp/project/feat-demo/taichu-info',
        workspaces: ['/tmp/project/feat-demo'],
      }],
    }]],
  })
  try {
    await waitFor(
      () => /已绑定 · 另一个会话/u.test(panel.sectionOf('feat-demo')?.textContent ?? ''),
      'the Session attribution caption',
    )
    const demo = panel.sectionOf('feat-demo')
    // A Session working two levels down is inside the Workspace, and the lookup
    // table is what resolves it instead of scanning every Session per paint.
    assert.match(demo.textContent, /已绑定 · 另一个会话/u)
    const caption = [...demo.querySelectorAll('span')]
      .find(span => span.getAttribute('title')?.startsWith('绑定：'))
    assert.ok(caption !== undefined, 'the card names the Sessions inside it')
    assert.match(caption.getAttribute('title'), /另一个会话/u)
  } finally {
    panel.unmount()
  }
})

test('a visible tab refreshes its list and open cards only after the 30-second window', async () => {
  const { list, detail } = twoCardProject()
  const panel = await mountPanel({ mode: 'session', list, detail })
  const advance = (ms) => {
    const realNow = Date.now
    Date.now = () => realNow() + ms
    return () => { Date.now = realNow }
  }
  try {
    await waitFor(
      () => /taichu-info/u.test(panel.sectionOf('feat-demo')?.textContent ?? ''),
      'the initially loaded card',
    )
    assert.equal(panel.listCalls().length, 1)
    assert.deepEqual(panel.detailCalls(), ['feat-demo'])

    // Six seconds later the shared read is still inside the 30-second window, so
    // becoming visible must not refetch: the cache is not a 5-second one.
    let restore = advance(6_000)
    try {
      panel.window.document.dispatchEvent(new panel.window.Event('visibilitychange'))
      // This asserts that no refetch happens; absence can only be observed by
      // letting a bounded window pass. The 30-second cache is driven by the
      // overridden clock, not by this wait.
      await panel.settle(120)
    } finally {
      restore()
    }
    assert.equal(panel.listCalls().length, 1, 'a fresh panel stays quiet when it becomes visible')
    assert.deepEqual(panel.detailCalls(), ['feat-demo'], 'a fresh detail is not refetched')

    // Past the window, visibility refreshes the list and every open card.
    restore = advance(31_000)
    try {
      panel.window.document.dispatchEvent(new panel.window.Event('visibilitychange'))
      await waitFor(
        () => panel.listCalls().length === 2
          && panel.detailCalls().filter(name => name === 'feat-demo').length === 2,
        'the stale panel to refresh its list and open card',
      )
    } finally {
      restore()
    }
    assert.equal(panel.listCalls().length, 2, 'a stale panel reloads its list when it becomes visible')
    assert.equal(
      panel.detailCalls().filter(name => name === 'feat-demo').length,
      2,
      'the open card reloads its detail as well',
    )
  } finally {
    panel.unmount()
  }
})

test('a failed detail load says so, can be retried, and leaves the list usable', async () => {
  const { list, detail } = twoCardProject()
  // The Session tab opens its bound card on a first visit; the management tab
  // starts collapsed and would never issue the failing read this test needs.
  // The Session owns the second card, so both headers paint.
  list.workspaces[1].owner = 'session-x'
  const panel = await mountPanel({
    mode: 'session',
    list,
    detail,
    // The first read of the open card fails; the retry succeeds.
    detailFailures: { 'feat-demo': 1 },
  })
  try {
    await waitFor(
      () => /加载失败/u.test(panel.sectionOf('feat-demo')?.textContent ?? ''),
      'the failed detail row',
    )
    const failed = panel.sectionOf('feat-demo')
    assert.match(failed.textContent, /加载失败/u)
    // The list itself is untouched: both headers still paint from the summary.
    assert.match(panel.text(), /feat-other/u)
    assert.match(failed.textContent, /2 仓库/u)
    assert.equal(panel.detailCalls().filter(name => name === 'feat-demo').length, 1)

    panel.clickButton('重试', panel.sectionOf('feat-demo'))
    await waitFor(
      () => /taichu-info/u.test(panel.sectionOf('feat-demo')?.textContent ?? ''),
      'the retried detail',
    )
    const recovered = panel.sectionOf('feat-demo')
    assert.doesNotMatch(recovered.textContent, /加载失败/u)
    assert.match(recovered.textContent, /taichu-info/u)
    assert.equal(
      panel.detailCalls().filter(name => name === 'feat-demo').length,
      2,
      'retrying asks the Host again',
    )
  } finally {
    panel.unmount()
  }
})

test('opening a tab issues one list request and one event stream before the rest', async () => {
  let releaseList = () => {}
  const listGate = new Promise(resolve => { releaseList = resolve })
  const panel = await mountPanel({
    mode: 'session',
    list: {
      root: '/tmp/project',
      workspaces: [{ name: 'feat-demo', dir: '/tmp/project/feat-demo', repoCount: 1, branches: ['feat/demo'] }],
      legacy: [],
      warnings: [],
      boundWorkspace: 'feat-demo',
      boundRepo: '',
      scannedAt: new Date().toISOString(),
      truncated: false,
    },
    detail: {
      'feat-demo': {
        root: '/tmp/project',
        workspace: { name: 'feat-demo', dir: '/tmp/project/feat-demo', repos: [], docs: [] },
        warnings: [],
        scannedAt: new Date().toISOString(),
      },
    },
    eventSource: true,
    // Held until the test has seen the first paint and its one event stream.
    listGate,
  })
  try {
    await waitFor(
      () => panel.calls.length === 1 && panel.sources.length === 1,
      'the opening list request and event stream',
    )
    // Before the list has even answered, the only request is the list itself and
    // the panel already holds one live event stream.
    assert.equal(panel.calls.length, 1, `opening a tab: ${panel.calls.join(', ')}`)
    assert.match(panel.calls[0], /\/workspace\/api\/workspaces\?/u)
    assert.equal(panel.sources.length, 1, 'one SSE stream')

    releaseList()
    await waitFor(
      () => panel.calls.some(url => url.includes('/settings-api/pulls')),
      'the background PR batch after the list',
    )
    assert.equal(panel.listCalls().length, 1, 'the list is fetched once')
    // The PR column and ownership batches ride behind the list, never before it.
    assert.ok(panel.calls.some(url => url.includes('/settings-api/pulls')), 'PR column loads after the list')
    assert.equal(panel.sources.length, 1, 'still one SSE stream')
  } finally {
    releaseList()
    panel.unmount()
  }
})

test('a project with no Workspace shows an explicit empty state only after the first list', async () => {
  const empty = {
    root: '/tmp/project',
    workspaces: [],
    legacy: [],
    warnings: [],
    boundWorkspace: '',
    boundRepo: '',
    scannedAt: new Date().toISOString(),
    truncated: false,
  }
  // Hold the list until the first paint is observed: the empty state is only
  // correct once the list has answered, so it must not be on screen while the
  // panel is still loading.
  let releaseAdmin = () => {}
  const adminGate = new Promise(resolve => { releaseAdmin = resolve })
  const admin = await mountPanel({ mode: 'admin', list: empty, listGate: adminGate })
  try {
    await waitFor(() => /正在扫描项目/u.test(admin.text()), 'the admin first-paint spinner')
    assert.doesNotMatch(admin.text(), /还没有 Workspace/u, 'the empty state must not paint before the list answers')
    releaseAdmin()
    await waitFor(() => /还没有 Workspace/u.test(admin.text()), 'the admin empty state')
    assert.doesNotMatch(admin.text(), /正在扫描项目/u, 'the empty state replaces the spinner')
    assert.match(admin.text(), /还没有 Workspace/u)
  } finally {
    releaseAdmin()
    admin.unmount()
  }

  let releaseSession = () => {}
  const sessionGate = new Promise(resolve => { releaseSession = resolve })
  const session = await mountPanel({ mode: 'session', list: empty, listGate: sessionGate })
  try {
    await waitFor(() => /正在扫描项目/u.test(session.text()), 'the session first-paint spinner')
    assert.doesNotMatch(session.text(), /没有绑定 Workspace/u, 'the empty state must not paint before the list answers')
    releaseSession()
    await waitFor(() => /没有绑定 Workspace/u.test(session.text()), 'the session empty state')
    assert.doesNotMatch(session.text(), /正在扫描项目/u)
    assert.match(session.text(), /没有绑定 Workspace/u)
  } finally {
    releaseSession()
    session.unmount()
  }
})
