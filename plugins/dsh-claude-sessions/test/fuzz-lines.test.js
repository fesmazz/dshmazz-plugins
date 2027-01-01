import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { MARK, check, checkWarnings } from './helpers/fuzz-run.js'

// AC-36: mutated transcripts and instruction files, read by the real modules in a
// process with a small heap. It never crashes, hangs, quotes its input in an error or
// gives an error without a registered code. The seeds and the number of rounds are
// fixed, so a failure names a round that can be run again.

const SCRIPT = fileURLToPath(new URL('./helpers/fuzz-run.js', import.meta.url))
const HEAP_MIB = 64
/** Far above the two seconds of a run: it ends one that hangs. */
const HANG_MS = 60_000

const run = async (options) => {
  const { stdout } = await promisify(execFile)(process.execPath, [`--max-old-space-size=${HEAP_MIB}`, SCRIPT, JSON.stringify(options)], { timeout: HANG_MS })
  return JSON.parse(stdout)
}

test('mutated files give a valid value or a registered code, in a small heap', async () => {
  const rounds = { transcripts: 500, projects: 250 }
  const runs = await Promise.all([1, 2, 3].map((seed) => run({ seed, ...rounds })))
  for (const outcomes of runs) {
    assert.equal(Object.values(outcomes).reduce((sum, count) => sum + count, 0), rounds.transcripts + rounds.projects)
    // Most changes leave something to read, so the later modules see them too.
    assert.ok(outcomes['transcript: ok'] > rounds.transcripts / 2)
    assert.ok(outcomes['transcript: no-conversation'] > 0)
    assert.ok(outcomes['project: ok'] > rounds.projects / 2)
  }
})

test('the same seed gives the same rounds', async () => {
  const options = { seed: 7, transcripts: 60, projects: 30 }
  assert.deepEqual(await run(options), await run(options))
})

test('negative control: the checks refuse an unknown code, a quoted input and a missing answer', () => {
  check({ ok: false, code: 'io-error', message: 'filesystem error' })
  for (const bad of [undefined, {}, { ok: false, code: 'made-up', message: 'x' }, { ok: false, code: 'io-error' }, { ok: false, code: 'io-error', message: `no ${MARK}` }, { ok: false, code: 'io-error', message: 'x', path: `/${MARK}` }]) {
    assert.throws(() => check(bad), JSON.stringify(bad))
  }
  for (const bad of [{ code: 'made-up', count: 1 }, { code: 'chain-break', count: 0 }, { code: 'chain-break' }]) assert.throws(() => checkWarnings([bad]))
})
