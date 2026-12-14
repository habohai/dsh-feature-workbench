/**
 * Completeness: which pieces of a Workspace's basic information nobody answered.
 *
 * The badge is a read-only derivation over the two files that own the facts: the
 * answer slots in `AGENTS.md` and the repository table in `WORKSPACE.md`. This is
 * the one place that decides what counts as missing, so the cases here are the
 * ones a user can act on — and the ones that must stay quiet, such as a slot the
 * user deleted because they took that section over, or a docs-only Workspace
 * whose repository table is legitimately empty.
 */

import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { SLOT_KEYS, agentsTemplate, fillSlots } from '../src/agents-md.js'
import { REPOSITORY_TABLE_KEY, deriveCompleteness, scanCompleteness } from '../src/completeness.js'
import { REPOSITORY_TABLE_HEADING, renderRepositoryTable } from '../src/docs.js'

/** Temporary directories created by one test. */
const created: string[] = []

/**
 * Make a scratch project root.
 * @returns absolute directory path.
 */
async function scratch(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'wb-completeness-'))
  created.push(directory)
  return directory
}

after(async () => {
  for (const directory of created) await rm(directory, { recursive: true, force: true })
})

/** Every answer, so only the repository table can still be missing. */
const ALL_ANSWERS = {
  'proto.link': 'https://demo.example.com',
  'test.env.front': 'http://127.0.0.1:5173',
  'test.env.back': 'http://127.0.0.1:8080',
  'test.env.creds': '账号在 1Password',
  'repo.start': 'pnpm dev',
  conventions: '不要直接在 main 上提交',
}

/** An index whose repository table holds exactly the given slots. */
function indexWith(slots: string[]): string {
  const rows = slots.map(slot => ({ slot, repository: slot, branch: 'feat/demo' }))
  return `# feat-demo

<!-- 本文件由 dsh-feature-workbench 生成：写入文档或创建/移除工作树时会刷新，手改会被覆盖。 -->

${REPOSITORY_TABLE_HEADING}

${renderRepositoryTable(rows)}

## 文档

- [\`docs/prd.md\`](docs/prd.md)
`
}

describe('completeness derivation', () => {
  test('a fresh workspace owes one item per answer slot', () => {
    const value = deriveCompleteness('feat-demo', {
      agents: agentsTemplate('feat-demo', 'docs'),
      index: indexWith(['taichu-info']),
    })
    assert.equal(value.workspace, 'feat-demo')
    assert.equal(value.count, SLOT_KEYS.length)
    assert.deepEqual(value.missing.map(item => item.key), [...SLOT_KEYS])
  })

  test('an answered slot is not missing', () => {
    const answered = fillSlots(agentsTemplate('feat-demo', 'docs'), {
      'proto.link': 'https://demo.example.com',
      'test.env.front': 'http://127.0.0.1:5173',
      'test.env.back': 'http://127.0.0.1:8080',
      'test.env.creds': '账号在 1Password',
      'repo.start': 'pnpm dev',
    })
    const value = deriveCompleteness('feat-demo', {
      agents: answered,
      index: indexWith(['taichu-info']),
    })
    assert.deepEqual(value.missing.map(item => item.key), ['conventions'])
  })

  test('a slot the user deleted is not missing', () => {
    // Deleting the marker is how the user says "this section is mine now"; a
    // badge that kept counting it could never be cleared.
    const content = agentsTemplate('feat-demo', 'docs')
      .replace('<!-- wb:conventions --> <!-- TODO -->', '我们自己的约定')
    const value = deriveCompleteness('feat-demo', {
      agents: content,
      index: indexWith(['taichu-info']),
    })
    assert.equal(value.missing.some(item => item.key === 'conventions'), false)
    assert.equal(value.count, SLOT_KEYS.length - 1)
  })

  test('a workspace without AGENTS.md owes every slot', () => {
    // Old Workspaces predate the entry file. None of the six answers exists, so
    // all six are reported rather than pretending the Workspace is complete.
    const value = deriveCompleteness('feat-old', { index: indexWith(['taichu-info']) })
    assert.deepEqual(value.missing.map(item => item.key), [...SLOT_KEYS])
  })

  test('prd and design are documents, not basic information', () => {
    // The index lists no prd/design in this fixture; the count stays at the six
    // slots, so a future "documents must exist" rule would show up here.
    const value = deriveCompleteness('feat-demo', {
      agents: agentsTemplate('feat-demo', 'docs'),
      index: indexWith(['taichu-info']),
    })
    assert.equal(value.count, SLOT_KEYS.length)
    assert.equal(value.missing.some(item => /prd|design/u.test(item.key)), false)
  })

  test('an empty repository table is complete: a docs-only Workspace has nothing to list', () => {
    const value = deriveCompleteness('feat-docs', {
      agents: fillSlots(agentsTemplate('feat-demo', 'docs'), ALL_ANSWERS),
      index: indexWith([]),
    })
    assert.equal(value.count, 0)
  })

  test('a table listing repositories is complete', () => {
    const value = deriveCompleteness('feat-demo', {
      agents: fillSlots(agentsTemplate('feat-demo', 'docs'), ALL_ANSWERS),
      index: indexWith(['taichu-info', 'taichu-info-api']),
    })
    assert.equal(value.count, 0)
  })

  test('a missing WORKSPACE.md is reported as the repository table', () => {
    const value = deriveCompleteness('feat-demo', { agents: agentsTemplate('feat-demo', 'docs') })
    assert.equal(value.missing.at(-1)?.key, REPOSITORY_TABLE_KEY)
    assert.equal(value.count, SLOT_KEYS.length + 1)
  })

  test('a WORKSPACE.md that lost its repository table is reported as the table', () => {
    // The table is machine-generated, so its absence is the one table problem a
    // regenerate or a re-record actually fixes — and therefore the only one the
    // badge counts.
    const value = deriveCompleteness('feat-demo', {
      agents: agentsTemplate('feat-demo', 'docs'),
      index: '# feat-demo\n\n## 文档\n\n- [`docs/prd.md`](docs/prd.md)\n',
    })
    assert.equal(value.missing.at(-1)?.key, REPOSITORY_TABLE_KEY)
  })
})

describe('live scan', () => {
  test('reads both files and reports the unanswered slots', async () => {
    const root = await scratch()
    const workspaceDir = join(root, 'feat-demo')
    await mkdir(join(workspaceDir, 'taichu-info'), { recursive: true })
    await writeFile(join(workspaceDir, 'AGENTS.md'), agentsTemplate('feat-demo', 'docs'), 'utf8')
    await writeFile(join(workspaceDir, 'WORKSPACE.md'), indexWith(['taichu-info']), 'utf8')

    const value = await scanCompleteness(root, 'feat-demo')
    assert.equal(value.workspace, 'feat-demo')
    assert.equal(value.count, SLOT_KEYS.length)
  })

  test('a slot filled between two scans is reported without any stored state', async () => {
    const root = await scratch()
    const workspaceDir = join(root, 'feat-demo')
    await mkdir(join(workspaceDir, 'taichu-info'), { recursive: true })
    await writeFile(join(workspaceDir, 'WORKSPACE.md'), indexWith(['taichu-info']), 'utf8')
    const template = agentsTemplate('feat-demo', 'docs')

    await writeFile(join(workspaceDir, 'AGENTS.md'), template, 'utf8')
    const before = await scanCompleteness(root, 'feat-demo')
    assert.equal(before.count, SLOT_KEYS.length)

    await writeFile(join(workspaceDir, 'AGENTS.md'), fillSlots(template, ALL_ANSWERS), 'utf8')
    const after = await scanCompleteness(root, 'feat-demo')
    assert.equal(after.count, 0)
    assert.deepEqual(after.missing, [])
  })

  test('never writes into the workspace', async () => {
    const root = await scratch()
    const workspaceDir = join(root, 'feat-demo')
    await mkdir(join(workspaceDir, 'taichu-info'), { recursive: true })
    await writeFile(join(workspaceDir, 'AGENTS.md'), agentsTemplate('feat-demo', 'docs'), 'utf8')
    await writeFile(join(workspaceDir, 'WORKSPACE.md'), indexWith(['taichu-info']), 'utf8')
    const before = (await readdir(workspaceDir)).sort()

    await scanCompleteness(root, 'feat-demo')

    assert.deepEqual((await readdir(workspaceDir)).sort(), before)
  })

  test('reports a workspace that does not exist', async () => {
    const root = await scratch()
    await assert.rejects(scanCompleteness(root, 'nope'), /nope/u)
  })

  test('rejects a workspace name that could point outside the project root', async () => {
    // The interview rejects the same names with the same message, so the two new
    // paths agree on what a Workspace name may be.
    const root = await scratch()
    await assert.rejects(
      scanCompleteness(root, '../escape'),
      /workspace must be one directory name without separators/u,
    )
  })

  test('a worktree the table does not list does not keep the badge on', async () => {
    // Comparing the table against the worktrees on disk would count cases the
    // interview cannot answer (a half-created worktree, a list that lags), which
    // is exactly the badge that could never be cleared. The table is judged on
    // its own: present or absent.
    const root = await scratch()
    const workspaceDir = join(root, 'feat-demo')
    await mkdir(join(workspaceDir, 'taichu-info'), { recursive: true })
    await writeFile(join(workspaceDir, 'taichu-info', '.git'), 'gitdir: /elsewhere\n', 'utf8')
    await writeFile(join(workspaceDir, 'AGENTS.md'), fillSlots(agentsTemplate('feat-demo', 'docs'), ALL_ANSWERS), 'utf8')
    await writeFile(join(workspaceDir, 'WORKSPACE.md'), indexWith([]), 'utf8')

    const value = await scanCompleteness(root, 'feat-demo')
    assert.deepEqual(value.missing.map(item => item.key), [])
  })
})
