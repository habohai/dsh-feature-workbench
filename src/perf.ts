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

import { appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pluginHomeDir } from './plugin-home.js'

/** Keep this many lines; the file is a debugging aid, not a history. */
const MAX_LINES = 200

/** Size at which the file is rewritten; about 240 rows. */
const MAX_BYTES = 32 * 1024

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

/**
 * Append one request's timing to the plugin's own perf file.
 *
 * A first paint that waits is the hardest kind of bug to see from the outside:
 * the surface looks idle while one stage holds the event loop. Every request
 * therefore leaves one line behind, so "why was that slow" is a file read
 * instead of a guessing round.
 *
 * Never throws: a request must not fail because its measurement did.
 * @param what - which surface was measured, such as `panel` or `settings`.
 * @param ms - wall time in milliseconds.
 * @param detail - optional url, Git call count, and stage split.
 */
export async function recordRequest(
  what: string,
  ms: number,
  detail: { url?: string, git?: number, stages?: Record<PerfStage, number> } = {},
): Promise<void> {
  try {
    const dir = pluginHomeDir()
    await mkdir(dir, { recursive: true })
    const entry = {
      at: new Date().toISOString(),
      what,
      ms: Math.round(ms),
      ...(detail.url === undefined ? {} : { url: detail.url }),
      ...(detail.git === undefined ? {} : { git: detail.git }),
      ...(detail.stages === undefined ? {} : { stages: detail.stages }),
    }
    const target = perfFile()
    await appendFile(target, `${JSON.stringify(entry)}\n`, 'utf8')
    // Counting lines means reading the file, so the trim is decided from its
    // size: one stat is cheap, and a timing recorder must stay cheaper than the
    // thing it measures.
    const { size } = await stat(target)
    if (size <= MAX_BYTES) return
    const body = await readFile(target, 'utf8')
    const lines = body.split('\n').filter(line => line !== '')
    if (lines.length > MAX_LINES) {
      await writeFile(target, `${lines.slice(-MAX_LINES).join('\n')}\n`, 'utf8')
    }
  } catch {
    // Measurement is optional; the request is not.
  }
}

/** Stage split of the request currently being answered. */
let pendingStages: Record<PerfStage, number> | undefined

/**
 * Hold one request's stage split for the wrapper to record.
 *
 * Concurrent requests can overwrite each other here. This is a debugging file,
 * so the occasional crossed row is a fair trade for not threading a recorder
 * through every route; the wall time and url on each line stay correct.
 * @param stages - the stage split just produced.
 */
export function noteStages(stages: Record<PerfStage, number>): void {
  pendingStages = stages
}

/**
 * Take the stage split held for the request being finished.
 * @returns the split, or undefined when the route measured none.
 */
export function takeStages(): Record<PerfStage, number> | undefined {
  const stages = pendingStages
  pendingStages = undefined
  return stages
}

/** Absolute path of the timing file inside the plugin's own directory. */
export function perfFile(): string {
  return join(pluginHomeDir(), 'perf.jsonl')
}
