/**
 * The placeholder commit identity rule and its two consumers.
 *
 * The pre-commit hook and `pnpm run doctor` must make the same decision from
 * one definition. These tests pin the rule's domain boundary and that both
 * consumers delegate to `scripts/identity.mjs` instead of carrying a copy.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isPlaceholderEmail } from '../scripts/identity.mjs'

/** Repository root, from `test/`. */
const root = fileURLToPath(new URL('..', import.meta.url))

describe('placeholder email rule', () => {
  test('reserved example and test domains are placeholders', () => {
    for (const email of [
      'test@example.com',
      'test@example.net',
      'test@example.org',
      'dev@sub.example.com',
      'dev@staging.invalid',
      'qa@demo.test',
      'qa@demo.example',
      'root@localhost',
      'root@dev.localhost',
      'Test@EXAMPLE.COM',
    ]) {
      assert.equal(isPlaceholderEmail(email), true, `${email} should be a placeholder`)
    }
  })

  test('real addresses that merely contain a reserved word are allowed', () => {
    for (const email of [
      'habo.hai@icloud.com',
      'dev@company.dev',
      'user@myexample.com',
      'user@example-company.com',
      'user@invalid-company.com',
      'user@test.cn',
    ]) {
      assert.equal(isPlaceholderEmail(email), false, `${email} should be allowed`)
    }
  })
})

describe('one rule shared by the gate and doctor', () => {
  test('the hook and doctor both use scripts/identity.mjs', () => {
    const hook = readFileSync(join(root, 'scripts/pre-commit'), 'utf8')
    const doctor = readFileSync(join(root, 'scripts/doctor.mjs'), 'utf8')
    assert.match(hook, /identity\.mjs/u)
    assert.match(doctor, /from '\.\/identity\.mjs'/u)
  })

  test('neither consumer carries its own reserved-domain list', () => {
    for (const file of ['scripts/pre-commit', 'scripts/doctor.mjs']) {
      const source = readFileSync(join(root, file), 'utf8')
      assert.doesNotMatch(source, /example\.com/u, `${file} repeats the placeholder domains`)
      assert.doesNotMatch(source, /['"]invalid['"]|\.invalid/u, `${file} repeats the placeholder domains`)
      assert.doesNotMatch(source, /PLACEHOLDER_DOMAINS/u, `${file} repeats the placeholder domains`)
    }
  })
})
