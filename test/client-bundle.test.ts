/**
 * Smoke test of the built browser artifact.
 *
 * It loads `lib/client.js` through a fake module loader, then applies the client
 * plugin with stub services. This catches a broken artifact format (the loader
 * call, the factory exports, or an import the host module table cannot supply)
 * before the panel is opened in the browser. It does not render React.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

/** Repository root, from `.test-build/test/`. */
const root = fileURLToPath(new URL('../..', import.meta.url))

/** Loader definition the artifact registers. */
interface LoadedDefinition {
  id: string
  factory(require: (name: string) => unknown): {
    name: string
    inject: readonly string[]
    apply(ctx: unknown): void
  }
}

test('the client artifact registers a factory that applies against the host services', async () => {
  const path = resolve(root, 'lib', 'client.js')
  const code = await readFile(path, 'utf8')
  let loaded: LoadedDefinition | undefined
  const windowMock = {
    __ModuleLoader__: {
      load(definition: LoadedDefinition) {
        loaded = definition
      },
    },
  }
  new Function('window', code)(windowMock)
  assert.ok(loaded !== undefined, 'lib/client.js must call window.__ModuleLoader__.load')
  assert.equal(loaded.id, 'dsh-feature-workbench')

  const module = loaded.factory(createRequire(import.meta.url))
  assert.equal(module.name, 'dsh-feature-workbench')
  assert.deepEqual([...module.inject], ['slots', 'sidebarRight', 'sidebarRightTabs'])

  const calls: string[] = []
  const ctx = {
    effect(callback: () => (() => void) | void) {
      callback()
    },
    slots: {
      inject(name: string, factory: () => () => void) {
        calls.push(name)
        return factory()
      },
      register(spec: { name: string }) {
        calls.push(`body:${spec.name}`)
        return () => {}
      },
    },
    sidebarRightTabs: {
      register(definition: { kind: string; guide?: Array<{ title: () => string }> }) {
        calls.push(`tab:${definition.kind}`)
        calls.push(`guide:${definition.guide?.[0]?.title()}`)
        return () => {}
      },
    },
  }
  module.apply(ctx)
  assert.deepEqual(calls, [
    'tab:dsh-feature-workbench-history',
    'guide:undefined',
    'sidebar.right.pane.tab',
    'body:sidebar.right.pane.tab',
    'sidebar.right.pane.tab.title',
    'body:sidebar.right.pane.tab.title',
    'tab:dsh-feature-workbench-review',
    'guide:undefined',
    'sidebar.right.pane.tab',
    'body:sidebar.right.pane.tab',
    'sidebar.right.pane.tab.title',
    'body:sidebar.right.pane.tab.title',
    'tab:dsh-feature-workbench-admin',
    'guide:工作台管理',
    'sidebar.right.pane.tab',
    'body:sidebar.right.pane.tab',
    'sidebar.right.pane.tab.title',
    'body:sidebar.right.pane.tab.title',
    // The session-scoped view is a conversation View tab now.
    'conversation.view',
    'body:conversation.view',
    'settings.section',
    'body:settings.section',
  ])
})