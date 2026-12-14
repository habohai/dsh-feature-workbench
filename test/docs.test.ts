/**
 * The repository table of the generated `WORKSPACE.md`: writing it and reading
 * it back.
 *
 * Generation and parsing live together in `docs.ts` because they are two halves
 * of one format. Keeping a third copy of the shape elsewhere — in the badge
 * derivation or in a fixture — means a change to the heading or a column makes
 * the reader silently wrong instead of failing here.
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  REPOSITORY_TABLE_COLUMNS,
  REPOSITORY_TABLE_HEADING,
  parseRepoTable,
  renderRepositoryTable,
} from '../src/docs.js'

/** One table row, as the generator takes it. */
function row(slot: string, repository = slot, branch = 'feat/demo'): { slot: string, repository: string, branch: string } {
  return { slot, repository, branch }
}

/**
 * A whole index document carrying one repository table.
 * @param rows - table rows to render.
 * @param references - reference-repository slots to list in their own section.
 * @returns the document.
 */
function indexWith(
  rows: Array<{ slot: string, repository: string, branch: string }>,
  references: string[] = [],
): string {
  return `# feat-demo

${REPOSITORY_TABLE_HEADING}

${renderRepositoryTable(rows)}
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

describe('repository table format', () => {
  test('parses back exactly the rows the generator was given', () => {
    const table = parseRepoTable(indexWith([
      row('taichu-info'),
      row('api', 'taichu-info-api', 'feat/demo-api'),
    ]))
    assert.equal(table.present, true)
    assert.deepEqual(table.slots, ['taichu-info', 'api'])
  })

  test('the generated heading and columns are the ones the parser keys on', () => {
    const content = renderRepositoryTable([row('taichu-info')])
    // A round trip is the point: if either side renames a column, this breaks.
    assert.match(content, /^\| Worktree \| 真实仓库 \| 分支 \| 目录 \|$/mu)
    assert.equal(REPOSITORY_TABLE_HEADING, '## 仓库工作树')
    assert.deepEqual([...REPOSITORY_TABLE_COLUMNS], ['Worktree', '真实仓库', '分支', '目录'])
  })

  test('an empty table is present, with no rows', () => {
    const table = parseRepoTable(indexWith([]))
    assert.equal(table.present, true)
    assert.deepEqual(table.slots, [])
  })

  test('a detached worktree keeps its row', () => {
    assert.deepEqual(parseRepoTable(indexWith([row('contract', 'taichu-contract', '')])).slots, ['contract'])
  })

  test('a document without the table is not present', () => {
    const table = parseRepoTable('# feat-demo\n\n## 文档\n\n- [`docs/prd.md`](docs/prd.md)\n')
    assert.equal(table.present, false)
    assert.deepEqual(table.slots, [])
  })

  test('the reference table is not the repository table', () => {
    const table = parseRepoTable(indexWith([row('taichu-info')], ['backend']))
    assert.deepEqual(table.slots, ['taichu-info'])
    // A document that only carries the reference table has no repository table.
    const referencesOnly = `# feat-demo

## 参考仓库（只读）

| Slot | 分支 | 说明 |
| --- | --- | --- |
| \`backend\` | \`dev\` | 只读参考 |
`
    assert.deepEqual(parseRepoTable(referencesOnly), { present: false, slots: [] })
  })
})
