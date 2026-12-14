/**
 * Small concurrency helpers.
 *
 * The panel reads many worktrees in one request; each read is a few Git calls,
 * so running them strictly one-by-one dominates the open latency. A bounded
 * pool keeps the wall time down without spawning unbounded processes.
 */

/** A bounded executor shared by every caller of one scarce resource. */
export interface Limiter {
  /** Current cap on concurrent tasks; never below one. */
  readonly limit: number
  /**
   * Change the cap; queued work starts as soon as slots allow.
   * @param limit - new cap; below one is treated as one.
   */
  setLimit(limit: number): void
  /**
   * Run one task once a slot is free.
   * @param task - work to run while holding a slot.
   * @returns whatever `task` returned.
   */
  run<T>(task: () => Promise<T>): Promise<T>
  /** Tasks currently holding a slot. */
  active(): number
  /** Highest number of tasks that ever held a slot at once. */
  peak(): number
  /** Forget the observed peak. */
  resetPeak(): void
}

/**
 * Normalize a requested concurrency cap.
 * @param limit - requested value.
 * @returns a whole number no smaller than one.
 */
function capOf(limit: number): number {
  return Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 1
}

/**
 * Create a limiter with a slot queue.
 *
 * Callers form a queue instead of spawning everything at once; a freed slot
 * hands off to the oldest waiter, so submission order is preserved.
 * @param initialLimit - starting cap; below one is treated as one.
 * @returns the limiter.
 */
export function createLimiter(initialLimit: number): Limiter {
  let limit = capOf(initialLimit)
  let active = 0
  let peak = 0
  const waiting: Array<() => void> = []
  const admit = (): void => {
    active += 1
    if (active > peak) peak = active
  }
  return {
    get limit() {
      return limit
    },
    setLimit(next) {
      limit = capOf(next)
      while (active < limit && waiting.length > 0) {
        const start = waiting.shift()
        if (start !== undefined) start()
      }
    },
    async run<T>(task: () => Promise<T>): Promise<T> {
      if (active < limit) admit()
      else {
        await new Promise<void>((resolve) => {
          waiting.push(() => {
            admit()
            resolve()
          })
        })
      }
      try {
        return await task()
      } finally {
        active -= 1
        const start = waiting.shift()
        if (start !== undefined && active < limit) start()
      }
    },
    active: () => active,
    peak: () => peak,
    resetPeak: () => {
      peak = active
    },
  }
}

/**
 * Map items through an async function with a concurrency cap.
 * @param items - input values.
 * @param limit - maximum concurrent calls (at least 1).
 * @param map - async transform.
 * @returns results in input order.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  map: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const size = Math.max(1, Math.floor(limit))
  const results: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (true) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await map(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}
