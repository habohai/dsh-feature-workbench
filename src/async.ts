/**
 * Small concurrency helper.
 *
 * The panel reads many worktrees in one request; each read is a few Git calls,
 * so running them strictly one-by-one dominates the open latency. A bounded
 * pool keeps the wall time down without spawning unbounded processes.
 */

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
