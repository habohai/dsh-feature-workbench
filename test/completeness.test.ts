/**
 * Completeness: which pieces of a Workspace's basic information nobody answered.
 *
 * The badge is a read-only derivation over the two files that own the facts: the
 * answer slots in `AGENTS.md` and the repository table in `WORKSPACE.md`. This is
 * the one place that decides what counts as missing, so the cases here are the
 * ones a user can act on — and the ones that must stay quiet, such as a slot the
 * user deleted because they took that section over.
 */

import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { SLOT_KEYS, agentsTemplate, fillSlots } from '../src/agents-md.js'
import {
  REPOSITORY_TABLE_KEY,
  deriveCompleteness,
  readRepositorySlots,
  scanCompleteness,
  scanWorktreeSlots,
} from '../src/completeness.js'
import { normalizeConfig } from '../src/config.js'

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

/** An index whose repository table holds exactly the given slots. */
function indexWith(slots: string[], references: string[] = []): string {
  const rows = slots.length === 0
    ? '| — | — | — | — |'
    : slots.map(slot => `| \`${slot}\` | \`${slot}\` | \`feat/demo\` | \`${slot}\` |`).join('\n')
  return `# feat-demo

<!-- 本文件由 dsh-feature-workbench 生成：写入文档或创建/移除工作树时会刷新，手改会被覆盖。 -->

## 仓库工作树

| Worktree | 真实仓库 | 分支 | 目录 |
| --- | --- | --- | --- |
${rows}
${references.length === 0 ? '' : `
## 参考仓库（只读）

| Slot | 分支 | 说明 |
| --- | --- | --- |
${references.map(slot => `| \`${slot}\` | \`dev\` | 只读参考 |`).join('\n')}
`}
## 文档

- [\`docs/prd.md\`](docs/prd.md)
`
}

describe('repository table parsing', () => {
  test('reads the directory slot of every repository row', () => {
    assert.deepEqual(readRepositorySlots(indexWith(['taichu-info', 'info-two'])), ['taichu-info', 'info-two'])
  })

  test('an empty table yields no rows', () => {
    assert.deepEqual(readRepositorySlots(indexWith([])), [])
  })

  test('reference repositories are not development worktrees', () => {
    // The reference table lives under its own heading with three columns; it must
    // not be read as part of the repository table.
    assert.deepEqual(readRepositorySlots(indexWith(['taichu-info'], ['backend'])), ['taichu-info'])
  })
})

describe('completeness derivation', () => {
  test('a fresh workspace owes one item per answer slot', () => {
    const value = deriveCompleteness('feat-demo', {
      agents: agentsTemplate('feat-demo', 'docs'),
      index: indexWith(['taichu-info']),
      worktrees: ['taichu-info'],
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
      worktrees: ['taichu-info'],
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
      worktrees: ['taichu-info'],
    })
    assert.equal(value.missing.some(item => item.key === 'conventions'), false)
    assert.equal(value.count, SLOT_KEYS.length - 1)
  })

  test('a workspace without AGENTS.md owes every slot', () => {
    // Old Workspaces predate the entry file. None of the six answers exists, so
    // all six are reported rather than pretending the Workspace is complete.
    const value = deriveCompleteness('feat-old', {
      index: indexWith(['taichu-info']),
      worktrees: ['taichu-info'],
    })
    assert.deepEqual(value.missing.map(item => item.key), [...SLOT_KEYS])
  })

  test('prd and design are documents, not basic information', () => {
    // The index lists no prd/design in this fixture; the count stays at the six
    // slots, so a future "documents must exist" rule would show up here.
    const value = deriveCompleteness('feat-demo', {
      agents: agentsTemplate('feat-demo', 'docs'),
      index: indexWith(['taichu-info']),
      worktrees: ['taichu-info'],
    })
    assert.equal(value.count, SLOT_KEYS.length)
    assert.equal(value.missing.some(item => /prd|design/u.test(item.key)), false)
  })

  test('an empty repository table on a workspace without worktrees is complete', () => {
    // A docs-only Workspace legitimately has no repositories; the table is not
    // "missing", it is empty on purpose.
    const value = deriveCompleteness('feat-docs', {
      agents: fillSlots(agentsTemplate('feat-demo', 'docs'), {
        'proto.link': 'x',
        'test.env.front': 'x',
        'test.env.back': 'x',
        'test.env.creds': 'x',
        'repo.start': 'x',
        conventions: 'x',
      }),
      index: indexWith([]),
      worktrees: [],
    })
    assert.equal(value.count, 0)
  })

  test('a worktree the table does not list makes the table missing', () => {
    const value = deriveCompleteness('feat-demo', {
      agents: agentsTemplate('feat-demo', 'docs'),
      index: indexWith([]),
      worktrees: ['taichu-info'],
    })
    assert.equal(value.missing.at(-1)?.key, REPOSITORY_TABLE_KEY)
    assert.equal(value.count, SLOT_KEYS.length + 1)
  })

  test('a table row whose worktree vanished makes the table missing', () => {
    const value = deriveCompleteness('feat-demo', {
      agents: agentsTemplate('feat-demo', 'docs'),
      index: indexWith(['taichu-info']),
      worktrees: [],
    })
    assert.equal(value.missing.at(-1)?.key, REPOSITORY_TABLE_KEY)
  })

  test('a missing WORKSPACE.md is reported as the repository table', () => {
    const value = deriveCompleteness('feat-demo', {
      agents: agentsTemplate('feat-demo', 'docs'),
      worktrees: [],
    })
    assert.equal(value.missing.at(-1)?.key, REPOSITORY_TABLE_KEY)
    assert.equal(value.count, SLOT_KEYS.length + 1)
  })

  test('reference repositories do not make the table disagree', () => {
    const value = deriveCompleteness('feat-demo', {
      agents: agentsTemplate('feat-demo', 'docs'),
      index: indexWith(['taichu-info'], ['backend']),
      worktrees: ['taichu-info'],
    })
    assert.equal(value.missing.some(item => item.key === REPOSITORY_TABLE_KEY), false)
  })
})

describe('live scan', () => {
  test('reads both files and the worktrees that are really there', async () => {
    const root = await scratch()
    const workspaceDir = join(root, 'feat-demo')
    await mkdir(join(workspaceDir, 'taichu-info'), { recursive: true })
    await writeFile(join(workspaceDir, 'taichu-info', '.git'), 'gitdir: /elsewhere\n', 'utf8')
    await writeFile(join(workspaceDir, 'AGENTS.md'), agentsTemplate('feat-demo', 'docs'), 'utf8')
    await writeFile(join(workspaceDir, 'WORKSPACE.md'), indexWith(['taichu-info']), 'utf8')

    const value = await scanCompleteness(root, normalizeConfig({}), 'feat-demo')
    assert.equal(value.workspace, 'feat-demo')
    assert.equal(value.count, SLOT_KEYS.length)
  })

  test('a slot filled between two scans is reported without any stored state', async () => {
    const root = await scratch()
    const workspaceDir = join(root, 'feat-demo')
    await mkdir(join(workspaceDir, 'taichu-info'), { recursive: true })
    await writeFile(join(workspaceDir, 'taichu-info', '.git'), 'gitdir: /elsewhere\n', 'utf8')
    await writeFile(join(workspaceDir, 'WORKSPACE.md'), indexWith(['taichu-info']), 'utf8')
    const settings = normalizeConfig({})
    const template = agentsTemplate('feat-demo', 'docs')

    await writeFile(join(workspaceDir, 'AGENTS.md'), template, 'utf8')
    const before = await scanCompleteness(root, settings, 'feat-demo')
    assert.equal(before.count, SLOT_KEYS.length)

    await writeFile(join(workspaceDir, 'AGENTS.md'), fillSlots(template, {
      'proto.link': 'https://demo.example.com',
      'test.env.front': 'http://127.0.0.1:5173',
      'test.env.back': 'http://127.0.0.1:8080',
      'test.env.creds': '账号在 1Password',
      'repo.start': 'pnpm dev',
      conventions: '不要直接在 main 上提交',
    }), 'utf8')
    const after = await scanCompleteness(root, settings, 'feat-demo')
    assert.equal(after.count, 0)
    assert.deepEqual(after.missing, [])
  })

  test('never writes into the workspace', async () => {
    const root = await scratch()
    const workspaceDir = join(root, 'feat-demo')
    await mkdir(join(workspaceDir, 'taichu-info'), { recursive: true })
    await writeFile(join(workspaceDir, 'taichu-info', '.git'), 'gitdir: /elsewhere\n', 'utf8')
    await writeFile(join(workspaceDir, 'AGENTS.md'), agentsTemplate('feat-demo', 'docs'), 'utf8')
    await writeFile(join(workspaceDir, 'WORKSPACE.md'), indexWith(['taichu-info']), 'utf8')
    const before = (await readdir(workspaceDir)).sort()

    await scanCompleteness(root, normalizeConfig({}), 'feat-demo')

    assert.deepEqual((await readdir(workspaceDir)).sort(), before)
  })

  test('reports a workspace that does not exist', async () => {
    const root = await scratch()
    await assert.rejects(scanCompleteness(root, normalizeConfig({}), 'nope'), /nope/u)
  })

  test('a directory without a .git entry is not a worktree', async () => {
    const root = await scratch()
    const workspaceDir = join(root, 'feat-demo')
    // docs/, refs/, dot directories, and a half-created slot are not worktrees.
    for (const name of ['docs', 'refs', '.cache', 'half-created']) {
      await mkdir(join(workspaceDir, name), { recursive: true })
    }
    await mkdir(join(workspaceDir, 'taichu-info'), { recursive: true })
    await writeFile(join(workspaceDir, 'taichu-info', '.git'), 'gitdir: /elsewhere\n', 'utf8')

    assert.deepEqual(
      await scanWorktreeSlots(workspaceDir, normalizeConfig({})),
      ['taichu-info'],
    )
  })
})
