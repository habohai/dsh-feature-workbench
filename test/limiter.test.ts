/**
 * Bounded concurrency helper.
 *
 * The panel runs dozens of Git processes per request; the limiter is what keeps
 * them from all starting at once. These cases pin its contract: at most `limit`
 * tasks run, queued tasks start in submission order as slots free, and the limit
 * can change between tasks.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLimiter } from '../src/async.js'

/** One promise a test settles by hand. */
function deferred(): { promise: Promise<void>, settle: () => void } {
  let settle: () => void = () => {}
  const promise = new Promise<void>((resolve) => {
    settle = resolve
  })
  return { promise, settle }
}

/** Let every already-scheduled microtask run. */
function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

test('runs at most the configured number of tasks at once and starts the rest as slots free', async () => {
  const limiter = createLimiter(2)
  const gates = Array.from({ length: 5 }, deferred)
  const started: number[] = []
  const results = gates.map((gate, index) => limiter.run(async () => {
    started.push(index)
    await gate.promise
    return index
  }))

  await flush()
  assert.equal(limiter.active(), 2, 'two tasks hold the two slots')
  assert.equal(limiter.peak(), 2, 'the peak is the limit, not the queue length')
  assert.deepEqual(started, [0, 1], 'the first two are the ones running')
  assert.deepEqual(await Promise.race([results[2], Promise.resolve('queued')]), 'queued', 'the third waits for a slot')

  gates[0].settle()
  await flush()
  assert.deepEqual(started, [0, 1, 2], 'the freed slot starts the next queued task')
  assert.equal(limiter.active(), 2)

  for (const gate of gates.slice(1)) gate.settle()
  assert.deepEqual(await Promise.all(results), [0, 1, 2, 3, 4])
  assert.equal(limiter.active(), 0)
  assert.equal(limiter.peak(), 2)
})

test('a failing task frees its slot', async () => {
  const limiter = createLimiter(1)
  await assert.rejects(limiter.run(async () => {
    throw new Error('boom')
  }), /boom/u)
  assert.equal(limiter.active(), 0, 'a failed task must not leak its slot')
  assert.equal(await limiter.run(async () => 'next'), 'next')
})

test('raising the limit lets queued work start without waiting for a free slot', async () => {
  const limiter = createLimiter(1)
  const gate = deferred()
  const secondGate = deferred()
  const started: number[] = []
  const running = limiter.run(async () => {
    started.push(0)
    await gate.promise
  })
  const queued = limiter.run(async () => {
    started.push(1)
    await secondGate.promise
  })
  await flush()
  assert.deepEqual(started, [0], 'one slot, so one task runs')
  limiter.setLimit(2)
  await flush()
  assert.deepEqual(started, [0, 1], 'the raised limit admits the queued task')
  assert.equal(limiter.active(), 2)
  gate.settle()
  await flush()
  assert.deepEqual(started, [0, 1], 'no extra task starts while the cap is full')
  secondGate.settle()
  await Promise.all([running, queued])
  assert.equal(limiter.active(), 0)
})

test('a limit below one is treated as one', async () => {
  const limiter = createLimiter(0)
  assert.equal(limiter.limit, 1)
  limiter.setLimit(Number.NaN)
  assert.equal(limiter.limit, 1)
})
