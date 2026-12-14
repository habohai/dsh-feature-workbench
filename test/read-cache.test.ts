/**
 * The shared TTL + single-flight read cache.
 *
 * Every panel read is a burst — two mounted tabs, a tab becoming visible, a card
 * reopened — and each burst asks for the same value. This module is the one
 * implementation of "reuse it for a window, and run at most one read of a key at
 * a time"; these cases pin that contract.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createReadCache } from '../src/read-cache.js'

/** Let every already-scheduled microtask run. */
function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

test('reuses a fresh value without running the read again', async () => {
  const cache = createReadCache<{ n: number }>(30_000)
  let reads = 0
  const read = async (): Promise<{ n: number }> => {
    reads += 1
    return { n: reads }
  }
  assert.deepEqual(await cache.load('a', read), { n: 1 })
  assert.deepEqual(await cache.load('a', read), { n: 1 }, 'inside the window the value is reused')
  assert.equal(reads, 1)
  assert.deepEqual(cache.read('a'), { n: 1 })
  assert.equal(cache.read('b'), undefined, 'another key has its own entry')
})

test('shares one in-flight read of the same key', async () => {
  const cache = createReadCache<number>(30_000)
  let reads = 0
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const read = async (): Promise<number> => {
    reads += 1
    await gate
    return reads
  }
  const first = cache.load('a', read)
  const second = cache.load('a', read)
  await flush()
  assert.equal(reads, 1, 'the second caller joined the first read')
  release()
  assert.deepEqual(await Promise.all([first, second]), [1, 1])
  assert.equal(reads, 1, 'the shared read ran once')
})

test('refresh ignores the remembered value and records the new one', async () => {
  const cache = createReadCache<number>(30_000)
  let reads = 0
  const read = async (): Promise<number> => {
    reads += 1
    return reads
  }
  assert.equal(await cache.load('a', read), 1)
  assert.equal(await cache.load('a', read, { refresh: true }), 2)
  assert.equal(await cache.load('a', read), 2, 'the refreshed value replaced the old one')
})

test('a value older than the window is read again', async () => {
  let clock = 0
  const cache = createReadCache<number>(30_000, { now: () => clock })
  let reads = 0
  const read = async (): Promise<number> => {
    reads += 1
    return reads
  }
  assert.equal(await cache.load('a', read), 1)
  clock = 29_999
  assert.equal(await cache.load('a', read), 1, 'still inside the window')
  clock = 30_000
  assert.equal(await cache.load('a', read), 2, 'the window has passed')
})

test('a failed read is not remembered and does not block the next one', async () => {
  const cache = createReadCache<number>(30_000)
  await assert.rejects(cache.load('a', async () => {
    throw new Error('boom')
  }), /boom/u)
  assert.equal(cache.read('a'), undefined)
  assert.equal(await cache.load('a', async () => 7), 7, 'the next read can run')
})

test('deleting by key drops values and pending reads', async () => {
  const cache = createReadCache<number>(30_000)
  cache.remember('root/a', 1)
  cache.remember('root/b', 2)
  cache.remember('other', 3)
  cache.deleteWhere(key => key.startsWith('root/'))
  assert.equal(cache.read('root/a'), undefined)
  assert.equal(cache.read('root/b'), undefined)
  assert.equal(cache.read('other'), 3)
  cache.delete('other')
  assert.equal(cache.read('other'), undefined)
  cache.remember('root/c', 4)
  cache.clear()
  assert.equal(cache.read('root/c'), undefined)
})
