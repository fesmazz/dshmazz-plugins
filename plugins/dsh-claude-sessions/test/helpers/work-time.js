/**
 * The time limit of the tests against quadratic and endless work. It counts the
 * processor time of this process and not the time on the clock: a busy machine
 * stretched the clock twelve times in a measurement. The quadratic work that the
 * tests were written against takes from 27 seconds to hours on their inputs.
 */

import assert from 'node:assert/strict'

/** Far above the work of any of these tests, about 0.4 s on the build machine. */
const LIMIT_MS = 5000

const millisecondsOf = ({ user, system }) => (user + system) / 1000

/** Start to count; the function that it returns fails when the limit was passed since. */
export function startWork(limitMs = LIMIT_MS) {
  const start = process.cpuUsage()
  return (label = 'the work') => {
    const ms = millisecondsOf(process.cpuUsage(start))
    assert.ok(ms < limitMs, `${label} took ${Math.round(ms)} ms of processor time`)
  }
}
