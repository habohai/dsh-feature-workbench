/**
 * The toolchain as a repository asset: the version pins in `mise.toml`, the
 * `engines` floor they must satisfy, and the CI workflow that reads that file
 * instead of naming a toolchain of its own.
 *
 * The failure this guards against is silent drift: node and pnpm used to come
 * from a user-level mise config while CI named its own node and pnpm versions,
 * so "green locally" and "green in CI" could mean two different toolchains.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

/** Repository root, from `.test-build/test/`. */
const root = fileURLToPath(new URL('../..', import.meta.url))

/**
 * Read a tool's pinned version from the repository `mise.toml`.
 * @param tool - tool name under `[tools]`.
 * @returns the pinned version, or undefined when the file has no pin.
 */
function pin(tool: string): string | undefined {
  const source = readFileSync(join(root, 'mise.toml'), 'utf8')
  return new RegExp(`^\\s*${tool}\\s*=\\s*"([^"]+)"`, 'mu').exec(source)?.[1]
}

describe('toolchain pins', () => {
  test('mise.toml pins node and pnpm to concrete versions', () => {
    for (const tool of ['node', 'pnpm']) {
      const version = pin(tool)
      assert.ok(version, `mise.toml has no ${tool} pin`)
      assert.match(version, /^\d+\.\d+\.\d+$/u, `${tool} is not pinned to a concrete version: ${version}`)
    }
  })

  test('the pinned node satisfies the package.json engines floor', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      engines?: { node?: string }
    }
    const node = pin('node')
    assert.ok(node, 'mise.toml has no node pin')
    const floor = /^>=\s*(\d+)/u.exec(manifest.engines?.node ?? '')
    assert.ok(floor, `package.json engines.node is not a >= floor: ${manifest.engines?.node}`)
    assert.ok(
      Number(node.split('.')[0]) >= Number(floor[1]),
      `pinned node ${node} does not satisfy engines.node ${manifest.engines?.node}`,
    )
  })
})

describe('CI reads the pins', () => {
  test('the workflow installs the toolchain from mise.toml and repeats no version', () => {
    const workflow = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')
    assert.match(workflow, /uses:\s*jdx\/mise-action@v\d+/u, 'CI must install node and pnpm from mise.toml')
    assert.doesNotMatch(
      workflow,
      /uses:\s*actions\/setup-node/u,
      'setup-node would be a second node version authority',
    )
    assert.doesNotMatch(
      workflow,
      /uses:\s*pnpm\/action-setup/u,
      'pnpm/action-setup would be a second pnpm version authority',
    )
    assert.doesNotMatch(workflow, /node-version\s*:/u, 'the workflow must not name a node version')
    for (const tool of ['node', 'pnpm']) {
      const version = pin(tool)
      assert.ok(version, `mise.toml has no ${tool} pin`)
      assert.equal(workflow.includes(version), false, `the workflow repeats the ${tool} version ${version}`)
    }
  })

  test('both docs tell developers to install the toolchain first and to use uv venv for Python', () => {
    for (const file of ['README.md', 'docs/USAGE.md']) {
      const text = readFileSync(join(root, file), 'utf8')
      assert.match(text, /mise install/u, `${file} does not say to run mise install`)
      assert.match(text, /mise\.toml/u, `${file} does not name mise.toml as the source of versions`)
      assert.match(text, /uv venv/u, `${file} does not say to create Python environments with uv venv`)
    }
  })
})
