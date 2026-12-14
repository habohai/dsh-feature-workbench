/**
 * Optional stage timing for one panel request.
 *
 * A panel open is four stages: the scan that reads the tree, the Session titles
 * that label the cards, the projection that shapes the scan into the response,
 * and the serialization of the answer. `?perf=1` reports how long each took, so
 * the next regression can be located without guessing.
 *
 * Timings are observation only: a request that does not ask for them runs no
 * clock reads and no extra serialization, and the answer never depends on them.
 */

/** One measured stage of a panel request. */
export type PerfStage = 'scan' | 'titles' | 'projection' | 'serialize'

/** Millisecond durations of one panel request. */
export interface PerfReport {
  /** Wall clock from the start of the request to the finished answer. */
  totalMs: number
  /** Time spent in each stage. `serialize` measures the response body. */
  stagesMs: Record<PerfStage, number>
}

/** Stage recorder for one panel request. */
export interface PerfTimer {
  /** Whether this request asked for timings; a disabled timer does no work. */
  readonly enabled: boolean
  /**
   * Run work as part of one stage.
   * @param stage - stage the work belongs to.
   * @param run - the work, whose result is passed through unchanged.
   * @returns whatever `run` returned.
   */
  time<T>(stage: PerfStage, run: () => T | Promise<T>): Promise<T>
  /**
   * Measure the serialization of the answer and produce the report.
   *
   * The body is stringified once here to time it; the caller then writes the
   * same body with this report attached. The probe costs one extra serialization
   * of the response, which is the price of measuring it at all.
   * @param payload - the envelope about to be written.
   * @returns the durations, ready to be attached to the response.
   */
  report(payload: unknown): PerfReport
}

/** Durations are reported to a tenth of a millisecond. */
function elapsed(from: number): number {
  return Math.round((performance.now() - from) * 10) / 10
}

/**
 * Create the timer for one panel request.
 * @param enabled - whether the request asked for timings (`?perf=1`).
 * @returns a timer that does nothing when disabled.
 */
export function createPerfTimer(enabled: boolean): PerfTimer {
  // A disabled timer must not read the clock even once: the contract above is
  // that a normal request pays nothing for the probe.
  const started = enabled ? performance.now() : 0
  const stagesMs: Record<PerfStage, number> = { scan: 0, titles: 0, projection: 0, serialize: 0 }
  return {
    enabled,
    async time(stage, run) {
      if (!enabled) return await run()
      const begin = performance.now()
      try {
        return await run()
      } finally {
        // Work that throws still spent its time; a failed request stays measurable.
        stagesMs[stage] += elapsed(begin)
      }
    },
    report(payload) {
      if (!enabled) return { totalMs: 0, stagesMs: { ...stagesMs } }
      const begin = performance.now()
      JSON.stringify(payload)
      stagesMs.serialize += elapsed(begin)
      return { totalMs: elapsed(started), stagesMs: { ...stagesMs } }
    },
  }
}
