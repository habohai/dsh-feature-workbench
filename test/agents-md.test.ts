/**
 * The workspace-level `AGENTS.md`: template shape and slot filling.
 *
 * Slot filling is the only place that rewrites a file the user also edits by
 * hand, so the rules that matter here are the refusal rules: never touch a slot
 * that already has a value, and treat a deleted marker as "this is mine now".
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { normalizeConfig } from '../src/config.js'
import {
  AGENTS_FILE,
  GLOSSARY_FILE,
  SLOT_KEYS,
  agentsTemplate,
  ensureAgentsMd,
  fillSlots,
  readSlots,
} from '../src/agents-md.js'

/** Temporary directories created by one test. */
const created: string[] = []

/**
 * Make a scratch workspace directory.
 * @returns absolute directory path.
 */
async function scratch(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'wb-agents-'))
  created.push(directory)
  return directory
}

after(async () => {
  for (const directory of created) await rm(directory, { recursive: true, force: true })
})

describe('agents template', () => {
  test('is five sections plus a pointer line', () => {
    const content = agentsTemplate('feat-demo', 'docs')
    const sections = content.split('\n').filter(line => line.startsWith('## '))
    assert.deepEqual(sections, [
      '## 它是什么',
      '## 产品原型',
      '## 测试环境',
      '## 怎么启动',
      '## 约定与禁忌',
    ])
    assert.match(content, /仓库表见 `WORKSPACE\.md`/)
    assert.match(content, /文档见 `docs\/`/)
  })

  test('keeps the repository table and document list out of the file', () => {
    const content = agentsTemplate('feat-demo', 'docs')
    // The two lists are authoritative in WORKSPACE.md; a copy here would drift.
    assert.doesNotMatch(content, /\| Worktree \|/)
    assert.doesNotMatch(content, /^- \[`/)
  })

  test('stays well under the 80-line budget', () => {
    assert.ok(agentsTemplate('feat-demo', 'docs').split('\n').length <= 80)
  })

  test('carries one marker for every slot key', () => {
    const content = agentsTemplate('feat-demo', 'docs')
    for (const key of SLOT_KEYS) assert.match(content, new RegExp(`<!-- wb:${key.replace('.', '\\.')} -->`))
  })
})

describe('slot reading', () => {
  test('reports every slot as empty and todo-bearing', () => {
    const slots = readSlots(agentsTemplate('feat-demo', 'docs'))
    assert.equal(slots.length, SLOT_KEYS.length)
    for (const slot of slots) {
      assert.equal(slot.value, '')
      assert.equal(slot.todo, true)
    }
  })

  test('reads a filled value back', () => {
    const content = fillSlots(agentsTemplate('feat-demo', 'docs'), { 'proto.link': 'https://demo.example.com' })
    const slot = readSlots(content).find(entry => entry.key === 'proto.link')
    assert.equal(slot?.value, 'https://demo.example.com')
    assert.equal(slot?.todo, false)
  })

  test('a missing marker means the slot is gone, not empty', () => {
    const content = agentsTemplate('feat-demo', 'docs').replace('<!-- wb:conventions --> <!-- TODO -->', '自己写的约定')
    assert.equal(readSlots(content).some(entry => entry.key === 'conventions'), false)
  })
})

describe('slot filling', () => {
  const template = agentsTemplate('feat-demo', 'docs')

  test('fills every empty slot it was given', () => {
    const content = fillSlots(template, {
      'proto.link': 'https://demo.example.com',
      'test.env.front': 'http://127.0.0.1:5173',
      'test.env.back': 'http://127.0.0.1:8080',
      'test.env.creds': '账号在 1Password / taichu-test',
      'repo.start': 'pnpm dev',
      conventions: '不要直接在 main 上提交',
    })
    for (const slot of readSlots(content)) {
      assert.notEqual(slot.value, '', `${slot.key} should be filled`)
      assert.equal(slot.todo, false)
    }
  })

  test('is idempotent for the same answers', () => {
    const answers = { 'repo.start': 'pnpm dev', 'proto.link': 'https://demo.example.com' }
    const once = fillSlots(template, answers)
    assert.equal(fillSlots(once, answers), once)
  })

  test('keeps a value the user already wrote', () => {
    const handWritten = template.replace(
      '<!-- wb:repo.start --> <!-- TODO -->',
      'docker compose up -d --build',
    )
    const content = fillSlots(handWritten, { 'repo.start': 'pnpm dev' })
    assert.match(content, /docker compose up -d --build/)
    assert.doesNotMatch(content, /pnpm dev/)
  })

  test('overwrites a slot that still carries the todo marker', () => {
    const halfFilled = template.replace(
      '<!-- wb:test.env.front --> <!-- TODO -->',
      '<!-- wb:test.env.front --> 待确认 <!-- TODO -->',
    )
    const content = fillSlots(halfFilled, { 'test.env.front': 'http://127.0.0.1:5173' })
    assert.match(content, /<!-- wb:test\.env\.front --> http:\/\/127\.0\.0\.1:5173/)
    assert.doesNotMatch(content, /待确认/)
  })

  test('leaves a deleted marker alone', () => {
    const takenOver = template.replace('<!-- wb:conventions --> <!-- TODO -->', '我自己的约定')
    const content = fillSlots(takenOver, { conventions: '不要直接改 main' })
    assert.match(content, /我自己的约定/)
    assert.doesNotMatch(content, /不要直接改 main/)
  })

  test('collapses a multi-line answer onto the slot line', () => {
    const content = fillSlots(template, { conventions: '第一条\n第二条\n\n第三条' })
    const line = content.split('\n').find(entry => entry.includes('<!-- wb:conventions -->')) ?? ''
    assert.equal(line, '<!-- wb:conventions --> 第一条 第二条 第三条')
  })

  test('ignores an empty or whitespace-only answer', () => {
    assert.equal(fillSlots(template, { conventions: '   ' }), template)
    assert.equal(fillSlots(template, {}), template)
  })
})

describe('ensureAgentsMd', () => {
  test('writes AGENTS.md and GLOSSARY.md into a fresh workspace', async () => {
    const directory = await scratch()
    const settings = normalizeConfig({})
    await ensureAgentsMd(directory, settings, 'feat-demo')
    const agents = await readFile(join(directory, AGENTS_FILE), 'utf8')
    assert.match(agents, /^# feat-demo$/mu)
    assert.match(await readFile(join(directory, GLOSSARY_FILE), 'utf8'), /# 词汇表/u)
  })

  test('never overwrites an AGENTS.md the user already has', async () => {
    const directory = await scratch()
    const settings = normalizeConfig({})
    await writeFile(join(directory, AGENTS_FILE), '# 我自己的\n', 'utf8')
    await ensureAgentsMd(directory, settings, 'feat-demo')
    assert.equal(await readFile(join(directory, AGENTS_FILE), 'utf8'), '# 我自己的\n')
  })
})
