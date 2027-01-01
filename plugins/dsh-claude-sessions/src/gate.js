/**
 * The import gate (C11; session-import.md 4.3 and 4.5; threat model T-36, AC-31).
 *
 * Every preview and every import runs inside `run`, which holds the transcript
 * lock and the memory charges and releases them in one `finally`, after the work
 * has returned. The gate holds ids and numbers only, never text of a transcript.
 *
 * The budget is an admission throttle and no hard memory bound.
 */

import { registerCodes } from './codes.js'
import { err, ok } from './result.js'

// `too-large` belongs to the import and `aborted` to the reader.
registerCodes('gate', { busy: 'error' })

/** Bytes of one node of a scan table, with its entry in the index by uuid, as measured
 * on Node 22 (session-import 4.3). */
export const NODE_BYTES = 320
/** Copies that DSH makes of the selected lines (digest D-S 7). */
export const IMPORT_EXPANSION = 4
const CHARGE_FLOOR = 1024 * 1024

/** The charge for one scan, before anything of the transcript is known. */
export const scanCharge = (config) => config['limits.maxNodes'] * NODE_BYTES

/** The charge for normalizing a transcript with this many selected line bytes. */
export const readCharge = (selectedBytes) => selectedBytes * IMPORT_EXPANSION + CHARGE_FLOOR

/**
 * @param {{budgetBytes: number, unload?: AbortSignal}} options - `unload` aborts
 *   when the plugin is unloaded.
 */
export function createGate({ budgetBytes, unload }) {
  const locks = new Map()
  let used = 0

  /**
   * Run `work` with an admission. The work asks it for the lock and for charges;
   * all that it still holds is released when it has settled.
   * @param {{signal?: AbortSignal}} options
   * @param {(admission: {signal: AbortSignal, lock: Function, reserve: Function}) => Promise<object>} work
   */
  async function run({ signal }, work) {
    const held = new Set()
    let own = 0
    const hold = (undo) => {
      const release = () => {
        if (held.delete(release)) undo()
      }
      held.add(release)
      return release
    }
    const signals = [signal, unload].filter((one) => one !== undefined && one !== null)
    const admission = {
      signal: AbortSignal.any(signals),
      /** Take the lock of a transcript, or `busy`. */
      lock(transcriptId) {
        if (locks.has(transcriptId)) return err('busy', 'This transcript is being read or imported now. Try again when that has ended.')
        locks.set(transcriptId, true)
        return ok(hold(() => locks.delete(transcriptId)))
      },
      /** Take `bytes` of the budget. The value gives them back early. */
      reserve(bytes) {
        // What this work holds already will not come back while it waits.
        if (own + bytes > budgetBytes) return err('too-large', 'The session needs more memory than import.budgetBytes allows. Choose fewer linked sessions or raise import.budgetBytes; a smaller `window` does not help.')
        if (used + bytes > budgetBytes) return err('busy', 'import.budgetBytes has no room for one more session now: by default only one is read at a time. Another preview or import, or a page or search of a linked session, is running. Try again when it has ended.')
        used += bytes
        own += bytes
        return ok(hold(() => {
          used -= bytes
          own -= bytes
        }))
      },
    }
    if (admission.signal.aborted) return err('aborted', 'The request was cancelled. Nothing was written.')
    try {
      return await work(admission)
    } finally {
      for (const release of [...held]) release()
    }
  }

  return Object.freeze({ run, usage: () => ({ locks: locks.size, bytes: used }) })
}
