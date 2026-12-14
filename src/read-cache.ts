/**
 * The shared TTL + single-flight read cache.
 *
 * A panel read happens in bursts: two mounted tabs, a tab becoming visible, a
 * card reopened. Each of those asks for the same value, so every read has to
 * answer three questions the same way — how long a value stays fresh, whether a
 * concurrent read of the same key is already running, and what a refresh means.
 * This module is the single answer; the Host's scan and detail caches and the
 * client's batch and detail caches are instances of it.
 *
 * It has no Node or DOM dependency, so both halves of the plugin can use it.
 */

/** One remembered value and when it was produced. */
export interface ReadCacheEntry<T> {
  /** Epoch milliseconds of the read that produced the value. */
  at: number
  value: T
}

/** A TTL + single-flight cache of one value shape. */
export interface ReadCache<T> {
  /** How long a remembered value stays fresh, in milliseconds. */
  readonly ttlMs: number
  /**
   * The remembered entry, whether or not it is still fresh.
   * @param key - request identity.
   * @returns the entry, or undefined on a miss.
   */
  entry(key: string): ReadCacheEntry<T> | undefined
  /**
   * Whether a remembered entry is still inside the freshness window.
   * @param entry - an entry from {@link entry}.
   * @returns whether it can still answer a read.
   */
  fresh(entry: ReadCacheEntry<T>): boolean
  /**
   * The value of one key when it is still fresh.
   * @param key - request identity.
   * @returns the value, or undefined on a miss or an expired entry.
   */
  read(key: string): T | undefined
  /**
   * Serve one read, reusing a fresh value or a concurrent read of the same key.
   * @param key - request identity.
   * @param read - performs the read on a miss.
   * @param options - `refresh: true` bypasses the remembered value and any
   *   in-flight read, then records the new one.
   * @returns the read's value.
   */
  load(key: string, read: () => Promise<T>, options?: { refresh?: boolean }): Promise<T>
  /**
   * Remember a value produced outside {@link load}.
   * @param key - request identity.
   * @param value - value to remember as of now.
   */
  remember(key: string, value: T): void
  /**
   * Forget one key, including a pending read's result.
   * @param key - request identity.
   */
  delete(key: string): void
  /**
   * Forget every key that matches.
   * @param matches - predicate over the keys.
   */
  deleteWhere(matches: (key: string) => boolean): void
  /** Forget every key. */
  clear(): void
}

/**
 * Create one TTL + single-flight cache.
 * @param ttlMs - how long a remembered value stays fresh.
 * @param options - clock override, for tests and deterministic callers.
 * @returns the cache.
 */
export function createReadCache<T>(ttlMs: number, options: { now?: () => number } = {}): ReadCache<T> {
  // Call the clock through a function so a test (or another caller) that
  // replaces Date.now still controls the window.
  const now = options.now ?? (() => Date.now())
  const entries = new Map<string, ReadCacheEntry<T>>()
  const inflight = new Map<string, Promise<T>>()
  const isFresh = (entry: ReadCacheEntry<T>): boolean => now() - entry.at < ttlMs
  const forgetWhere = (matches: (key: string) => boolean): void => {
    for (const key of [...entries.keys()]) if (matches(key)) entries.delete(key)
    for (const key of [...inflight.keys()]) if (matches(key)) inflight.delete(key)
  }
  return {
    ttlMs,
    entry: key => entries.get(key),
    fresh: isFresh,
    read(key) {
      const entry = entries.get(key)
      return entry !== undefined && isFresh(entry) ? entry.value : undefined
    },
    load(key, read, loadOptions = {}) {
      if (loadOptions.refresh !== true) {
        const entry = entries.get(key)
        if (entry !== undefined && isFresh(entry)) return Promise.resolve(entry.value)
        const pending = inflight.get(key)
        if (pending !== undefined) return pending
      }
      const request = read().then((value) => {
        entries.set(key, { at: now(), value })
        return value
      }).finally(() => {
        if (inflight.get(key) === request) inflight.delete(key)
      })
      inflight.set(key, request)
      return request
    },
    remember(key, value) {
      entries.set(key, { at: now(), value })
    },
    delete(key) {
      entries.delete(key)
      inflight.delete(key)
    },
    deleteWhere: forgetWhere,
    clear() {
      entries.clear()
      inflight.clear()
    },
  }
}
