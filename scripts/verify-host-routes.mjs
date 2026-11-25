/**
 * Verify the Host half inside a real Cordis context.
 *
 * Why this exists: a plugin may only read services it declares. An undeclared
 * service reads as `undefined`, so a route registered without the declaration
 * disappears silently and the panel answers 404. This script starts a Cordis
 * root, provides the five services this bundle consumes, loads `lib/index.js`,
 * and asserts that one panel route is registered and serves both endpoints.
 *
 * Run it from the package directory, with the running installation's runtime so
 * that packages inside `app.asar` resolve:
 *
 *   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" node scripts/verify-host-routes.mjs
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

if (process.env.DSH_INSTALL_DIR === undefined) {
  throw new Error('DSH_INSTALL_DIR is not set; run this from a DeepSeek Harness shell')
}

const cordisEntry = pathToFileURL(join(
  process.env.DSH_INSTALL_DIR,
  '..',
  '..',
  '@deepseek-ai',
  'cordis',
  'lib',
  'index.js',
)).href
const { Context, Service } = await import(cordisEntry)

const project = await mkdtemp(join(tmpdir(), 'feature-workbench-verify-'))
// Keep verification off the real plugin home: its ledger would otherwise learn
// this throwaway project.
process.env.DSH_WORKBENCH_HOME = join(project, 'workbench-home')
await mkdir(join(project, 'feat-demo', 'docs'), { recursive: true })
await writeFile(join(project, 'feat-demo', 'WORKSPACE.md'), '# feat-demo\n', 'utf8')
await writeFile(join(project, 'feat-demo', 'docs', 'prd.md'), '# PRD\n正文内容\n', 'utf8')

let webServer
let sections = 0
let toolCount = 0

class Tools extends Service {
  constructor(ctx) {
    super(ctx, 'tools')
  }

  register() {
    toolCount += 1
    return () => {}
  }
}

class SystemPrompt extends Service {
  constructor(ctx) {
    super(ctx, 'systemPrompt')
  }

  section() {
    sections += 1
  }
}

class WorkingDirectory extends Service {
  constructor(ctx) {
    super(ctx, 'workingDirectory')
  }

  get(session) {
    return session?.header?.cwd ?? project
  }

  async ensure() {
    return project
  }

  async set(_agent, path) {
    return path
  }
}

class WebServer extends Service {
  constructor(ctx) {
    super(ctx, 'webServer')
    this.routes = []
    webServer = this
  }

  register(route) {
    this.routes.push(route)
    return () => {}
  }
}

class Sessions extends Service {
  constructor(ctx) {
    super(ctx, 'sessions')
  }

  get() {
    return { header: { cwd: project } }
  }
}

class SessionQuery extends Service {
  constructor(ctx) {
    super(ctx, 'sessionQuery')
  }

  async listSessions() {
    return [{ header: { id: 's1', cwd: project } }]
  }

  async readTitleSnapshots(ids) {
    return new Map(ids.map(id => [id, { title: '示例会话标题' }]))
  }
}

class Agents extends Service {
  constructor(ctx) {
    super(ctx, 'agents')
  }

  list() {
    // One live Session inside feat-demo, so the panel must report the usage.
    return [{ session: { id: 's1', header: { cwd: join(project, 'feat-demo') } } }]
  }

  get(id) {
    return id === 's1' ? { session: { id: 's1', header: { cwd: join(project, 'feat-demo') } } } : undefined
  }
}

class ConfigEditor extends Service {
  constructor(ctx) {
    super(ctx, 'configEditor')
    this.stored = {}
    this.entry = { options: { id: 'feature-workbench' } }
  }

  entries() {
    return [this.entry]
  }

  configuration() {
    return [{ entry: this.entry, inherited: {}, override: { ...this.stored } }]
  }

  async edit(_entry, change) {
    this.stored = change({ ...this.stored }, {})
  }
}

class Credentials extends Service {
  constructor(ctx) {
    super(ctx, 'credentials')
    this.value = undefined
  }

  async resolve() {
    return this.value === undefined ? undefined : { value: this.value, source: 'verify' }
  }

  async describe() {
    return { configured: this.value !== undefined, writable: true }
  }

  async set(_ref, value) {
    this.value = value
  }

  async unset() {
    this.value = undefined
  }
}

const root = new Context()
for (const plugin of [Tools, SystemPrompt, WorkingDirectory, WebServer, Sessions, Agents, SessionQuery, ConfigEditor, Credentials]) await root.plugin(plugin)

const pluginModule = await import(new URL('../lib/index.js', import.meta.url).href)
const fiber = root.plugin({ name: pluginModule.name, inject: pluginModule.inject, apply: pluginModule.apply }, { root: project })
await fiber

assert.equal(toolCount, 7, 'seven tools registered')
assert.equal(sections, 1, 'convention section added')
assert.deepEqual(webServer.routes.map((route) => route.path), [
  '/workspace/api',
  '/workspace/settings-api',
], 'both route groups registered once their services are declared')

const routeOf = (path) => webServer.routes.find((route) => route.path === path)

const response = { body: '', setHeader() {}, end(chunk) { this.body = String(chunk ?? '') } }
await routeOf('/workspace/api').handler({ method: 'GET', url: '/workspace/api/workspaces?sessionId=s1' }, response)
const snapshot = JSON.parse(response.body)
assert.equal(snapshot.ok, true, `workspaces route failed: ${response.body.slice(0, 200)}`)
assert.equal(snapshot.value.workspaces.length, 1)
assert.ok(snapshot.value.workspaces[0].docs.some(doc => doc.path === 'docs/prd.md'))
// A route fiber that forgets to inject `agents` silently reports no usage.
assert.ok(snapshot.value.workspaces[0].sessions?.includes('s1'), 'panel reports which Sessions use the workspace')
assert.equal(snapshot.value.sessionLabel, '示例会话标题', 'panel reads the Session title through sessionQuery')
assert.equal(snapshot.value.titleSource, 'sessionQuery')
assert.ok(typeof snapshot.value.pluginVersion === 'string' && snapshot.value.pluginVersion !== '', 'panel reports the Host version')
assert.equal(snapshot.value.sessionTitles?.s1, '示例会话标题')

response.body = ''
await routeOf('/workspace/api').handler({
  method: 'GET',
  url: '/workspace/api/doc?sessionId=s1&workspace=feat-demo&path=docs%2Fprd.md',
}, response)
const document = JSON.parse(response.body)
assert.equal(document.ok, true, `doc route failed: ${response.body.slice(0, 200)}`)
assert.match(document.value.text, /正文内容/u)

response.body = ''
await routeOf('/workspace/settings-api').handler({
  method: 'GET',
  url: '/workspace/settings-api/settings',
}, response)
const settings = JSON.parse(response.body)
assert.equal(settings.ok, true, `settings route failed: ${response.body.slice(0, 200)}`)
assert.equal(settings.value.config.branchPrefix, 'feat')
assert.deepEqual(settings.value.config.giteeHosts, ['gitee.com'])
assert.deepEqual(settings.value.tokens.map((token) => [token.host, token.configured]), [['gitee.com', false], ['github.com', false]])

response.body = ''
await routeOf('/workspace/settings-api').handler({
  method: 'POST',
  url: '/workspace/settings-api/settings',
  async *[Symbol.asyncIterator]() {
    yield Buffer.from(JSON.stringify({ autoEnter: true }))
  },
}, response)
const saved = JSON.parse(response.body)
assert.equal(saved.ok, true, `settings write failed: ${response.body.slice(0, 200)}`)
assert.equal(saved.value.config.autoEnter, true)

response.body = ''
await routeOf('/workspace/settings-api').handler({
  method: 'GET',
  url: '/workspace/settings-api/repos?sessionId=s1',
}, response)
const repos = JSON.parse(response.body)
assert.equal(repos.ok, true, `repos route failed: ${response.body.slice(0, 200)}`)
assert.deepEqual(repos.value, [])

response.body = ''
await routeOf('/workspace/settings-api').handler({
  method: 'POST',
  url: '/workspace/settings-api/token',
  async *[Symbol.asyncIterator]() {
    yield Buffer.from(JSON.stringify({ host: 'gitee.com', token: 'verify-token' }))
  },
}, response)
const token = JSON.parse(response.body)
assert.equal(token.ok, true, `token write failed: ${response.body.slice(0, 200)}`)
assert.equal(token.value.host, 'gitee.com')
assert.equal(token.value.configured, true)

await root.fiber.dispose()
await rm(project, { recursive: true, force: true })
console.log('host routes OK: panel + settings registered; workspaces, doc, settings, token served')