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

  const features = {
    root: '/tmp/project',
    features: [{
      name: 'feat-demo',
      dir: '/tmp/project/feat-demo',
      repos: [{ name: 'taichu-info', path: '/tmp/project/feat-demo/taichu-info', branch: 'feat/demo', dirty: false }],
      docs: [{ path: 'docs/prd.md', kind: 'prd', label: 'PRD' }],
    }],
    legacy: [],
    warnings: [],
    boundFeature: 'feat-demo',
    boundRepo: 'taichu-info',
    scannedAt: new Date().toISOString(),
    truncated: false,
  }
  const calls = []
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    if (String(url).includes('/repos')) {
      return envelope([{
        name: 'taichu-info',
        path: '/tmp/project/taichu-info',
        origin: 'git@gitee.com:acme/taichu-info.git',
        group: '',
        dirty: false,
        currentBranch: 'main',
        defaultBranch: 'main',
        branches: ['feat/some-long-feature', 'origin/main'],
      }])
    }
    if (String(url).includes('/pulls')) return envelope({ tokenConfigured: false, features: [], notes: [], scannedAt: '' })
    if (String(url).includes('/bindings')) {
      return envelope({
        active: { feature: 'feat-demo', slot: 'taichu-info', path: '/tmp/project/feat-demo/taichu-info' },
        entries: [
          { path: '/tmp/project/feat-demo/taichu-info', feature: 'feat-demo', slot: 'taichu-info', branch: 'feat/demo', lastUsedAt: '' },
          { path: '/tmp/project/feat-other/taichu-api', feature: 'feat-other', slot: 'taichu-api', branch: 'feat/other', lastUsedAt: '' },
        ],
      })
    }
    if (String(url).includes('/doc')) return envelope({ path: 'docs/prd.md', text: '# PRD\n正文内容', bytes: 12, truncated: false })
    return envelope(features)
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
  const Body = registered.get('sidebar.right.pane.tab:dsh-feature-workbench')
  assert.ok(Body !== undefined, 'panel body registered')

  const { createRoot } = await import('react-dom/client')
  const container = document.getElementById('root')
  const rootReact = createRoot(container)
  const errors = []
  const originalError = console.error
  console.error = (...args) => { errors.push(args.join(' ')) }
  try {
    rootReact.render(React.createElement(Body))
    await new Promise(resolveNext => setTimeout(resolveNext, 50))
    assert.match(container.textContent, /Worktrees/u, `panel rendered: ${container.textContent?.slice(0, 120)}`)

    // The document reader is the other early-returning view: opening it must
    // keep the same hook order as the list.
    const docButton = [...container.querySelectorAll('button')]
      .find(button => button.textContent?.includes('PRD'))
    assert.ok(docButton !== undefined, 'document row present')
    docButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolveNext => setTimeout(resolveNext, 80))
    assert.match(container.textContent, /正文内容/u, `document opened: ${container.textContent?.slice(0, 200)}`)
    const backButton = [...container.querySelectorAll('button')]
      .find(button => button.textContent?.includes('返回'))
    assert.ok(backButton !== undefined)
    backButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolveNext => setTimeout(resolveNext, 50))

    const addButton = [...container.querySelectorAll('button')].find(button => button.textContent === '添加仓库')
    assert.ok(addButton !== undefined)
    addButton.click()
    await new Promise(resolveNext => setTimeout(resolveNext, 60))
    assert.match(container.textContent, /添加仓库 · feat-demo/u)
    assert.equal(container.querySelector('input[placeholder="feat-dcu-mlu"]').readOnly, true)
    assert.equal([...container.querySelectorAll('input[type="checkbox"]')].at(-1).checked, false)
    ;[...container.querySelectorAll('button')].find(button => button.textContent === '取消').click()
    await new Promise(resolveNext => setTimeout(resolveNext, 40))
    const removeButton = [...container.querySelectorAll('button')].find(button => button.textContent === '移除')
    assert.ok(removeButton !== undefined)
    removeButton.click()
    await new Promise(resolveNext => setTimeout(resolveNext, 40))
    assert.match(container.textContent, /确认移除/u)
    assert.ok(!calls.some(url => url.includes('/remove')), 'confirmation alone does not remove files')
    ;[...container.querySelectorAll('button')].find(button => button.textContent === '取消').click()
    await new Promise(resolveNext => setTimeout(resolveNext, 40))

    const createButton = [...container.querySelectorAll('button')]
      .find(button => button.textContent?.includes('新建'))
    assert.ok(createButton !== undefined, 'create button present')
    createButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolveNext => setTimeout(resolveNext, 80))

    if (!/新建工作区/u.test(container.textContent ?? '')) {
      console.log('REACT ERRORS:\n' + errors.join('\n---\n'))
    }
    assert.match(container.textContent, /新建 worktrees/u, `create form opened: ${container.textContent?.slice(0, 200)}`)
    assert.match(container.textContent, /选择仓库|已选/u)
    assert.ok(calls.some(url => url.includes('/repos')), 'repos endpoint requested')
    await new Promise(resolveNext => setTimeout(resolveNext, 60))
    // Selecting a repository reveals its editor in the "已选" section; the
    // branch list there is searchable.
    const repoLabel = [...container.querySelectorAll('label')]
      .find(label => label.textContent?.includes('taichu-info'))
    assert.ok(repoLabel !== undefined, 'repository row present')
    const repoCheckbox = repoLabel.querySelector('input[type="checkbox"]')
    repoCheckbox.click()
    await new Promise(resolveNext => setTimeout(resolveNext, 60))
    // 开发分支：预填自动分支名；起始分支是可搜索下拉，只接受列表里的值。
    const branchInputs = [...container.querySelectorAll('input')]
      .filter(input => input.value?.startsWith('feat/'))
    assert.ok(branchInputs.length > 0, '开发分支已预填自动分支名')
    const baseButton = [...container.querySelectorAll('button')]
      .find(button => button.textContent?.includes('主干'))
    assert.ok(baseButton !== undefined, '起始分支下拉存在')
    baseButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolveNext => setTimeout(resolveNext, 40))
    const search = [...container.querySelectorAll('input')]
      .find(input => input.placeholder === '搜索分支…')
    assert.ok(search !== undefined, '起始分支支持搜索')
    search.value = 'long'
    search.dispatchEvent(new window.Event('input', { bubbles: true }))
    await new Promise(resolveNext => setTimeout(resolveNext, 40))
    const option = [...container.querySelectorAll('button')]
      .find(button => button.textContent?.includes('feat/some-long-feature'))
    assert.ok(option !== undefined, '过滤后的分支选项存在')
    option.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolveNext => setTimeout(resolveNext, 40))
    ;[...container.querySelectorAll('button')].find(button => button.textContent === '取消').click()
    await new Promise(resolveNext => setTimeout(resolveNext, 40))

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
    features: [],
    legacy: [],
    warnings: [],
    boundFeature: 'feat-demo',
    boundRepo: 'taichu-info',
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
  const Body = registered.get('sidebar.right.pane.tab:dsh-feature-workbench')

  const { createRoot } = await import('react-dom/client')
  const container = document.getElementById('root')
  const rootReact = createRoot(container)
  const originalError = console.error
  console.error = () => {}
  try {
    rootReact.render(React.createElement(Body))
    await new Promise(resolveNext => setTimeout(resolveNext, 80))
    assert.match(container.textContent, /渲染失败/u, `boundary text: ${container.textContent}`)
    assert.match(container.textContent, /snapshot exploded/u)
  } finally {
    console.error = originalError
    rootReact.unmount()
  }
})
