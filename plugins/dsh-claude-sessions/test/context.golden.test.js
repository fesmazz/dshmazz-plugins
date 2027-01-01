import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildModelForScenario, readGolden, GOLDEN_SCENARIOS } from './fixtures/golden-harness.js'
import './helpers/umask.js'

// context-reconstruction.md 9 rule 7 and section 10: each scenario is one golden
// test; the committed `test/fixtures/golden/<scenario>.model.json` pins the
// full normalized model (order summary/preserved/post, merges, pairing, notices,
// authority, interrupted tail, sanitizing). `--update-golden` rewrites them and
// the diff is read by hand in review; hosted runs never pass that flag.

for (const scenario of GOLDEN_SCENARIOS) {
  test(`golden ${scenario} reproduces the normalized model`, async () => {
    const model = await buildModelForScenario(scenario)
    const golden = readGolden(scenario)
    assert.deepEqual(model, golden)
  })
}

test('every golden model is deterministic across two runs', async () => {
  // The goldens are byte-stable only because mtimeMs is normalized in the
  // harness; build twice and check they are identical.
  for (const scenario of GOLDEN_SCENARIOS) {
    const a = await buildModelForScenario(scenario)
    const b = await buildModelForScenario(scenario)
    assert.deepEqual(a, b, `${scenario}: two builds differ`)
  }
})
