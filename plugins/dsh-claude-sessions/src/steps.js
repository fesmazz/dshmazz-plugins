/**
 * Long work in small steps (C1 L0 leaf; threat model T-15).
 *
 * The Host has one thread, so a pass over a whole session stops everything else of
 * DSH while it runs. Such a pass is written as a generator that yields after each
 * small part. `finish` runs it at once; `finishWithBreaks` lets the event loop go on
 * between the parts. The result is the same, because the work owns its data.
 */

/** Parts between two breaks. One part is an entry, a block or an event of a few KiB. */
const PARTS = 64

/** Let everything run that waits for the event loop. */
export const giveWay = () => new Promise((resolve) => { setImmediate(resolve) })

/** Run a generator to its end and give what it returns. */
export function finish(steps) {
  for (;;) {
    const { done, value } = steps.next()
    if (done) return value
  }
}

/** The same with breaks. */
export async function finishWithBreaks(steps) {
  for (let count = 1; ; count++) {
    const { done, value } = steps.next()
    if (done) return value
    if (count % PARTS === 0) await giveWay()
  }
}
