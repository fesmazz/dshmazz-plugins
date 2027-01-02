import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WAYS } from '../live/stage.mjs'
import { ACCEPTED_WAYS, NO_CONTROL, missingProofs } from '../live/verdict.mjs'

test('only the four ways of section 14 may stay without a proof', () => {
  const unproven = (names, detail = NO_CONTROL) => names.map((name) => ({ name, detail }))
  const accepted = ACCEPTED_WAYS.map((way) => `way out: ${way}`)
  assert.equal(accepted.length, 4)
  for (const way of ACCEPTED_WAYS) assert.ok(Object.hasOwn(WAYS, way), way)
  assert.deepEqual(missingProofs(unproven(accepted)), [])
  assert.deepEqual(missingProofs(unproven(accepted, 'a page did not run')), accepted)
  const others = ['way out: fetch', 'BT-14: a listed name that leads to this machine', 'preconnect', 'way out: preconnect-other']
  assert.deepEqual(missingProofs(unproven([...accepted, ...others])), others)
})
