/**
 * In-process change notifications for the Web panel.
 *
 * Mutations (bind, assign, release, docs, config) publish here; the panel route
 * streams them to the browser over Server-Sent Events, so the client refreshes
 * when something actually changed instead of polling on a timer.
 */

/** What changed, and for which project when it is known. */
export interface WorkbenchChange {
  kind: 'panel' | 'pulls'
  /** Canonical project root, or undefined for a global change. */
  root?: string
}

type Listener = (change: WorkbenchChange) => void

const listeners = new Set<Listener>()

/**
 * Subscribe a listener to panel changes.
 * @param listener - callback invoked for every change.
 * @returns disposer that removes the listener.
 */
export function onWorkbenchChange(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Publish one change to every listener.
 * @param change - what changed.
 */
export function publishWorkbenchChange(change: WorkbenchChange): void {
  for (const listener of listeners) {
    try {
      listener(change)
    } catch {
      // A broken stream must not stop the others.
    }
  }
}
