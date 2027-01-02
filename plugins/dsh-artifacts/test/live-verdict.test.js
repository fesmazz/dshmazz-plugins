import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WAYS } from '../live/stage.mjs'
import { ACCEPTED_WAYS, missingProofs } from '../live/verdict.mjs'

test('only the four ways of section 14 may stay without a proof', () => {
  const accepted = ACCEPTED_WAYS.map((way) => `way out: ${way}`)
  assert.equal(accepted.length, 4)
  for (const way of ACCEPTED_WAYS) assert.ok(Object.hasOwn(WAYS, way), way)
  assert.deepEqual(missingProofs(accepted), [])
  const others = ['way out: fetch', 'BT-14: a listed name that leads to this machine', 'preconnect', 'way out: preconnect-other']
  assert.deepEqual(missingProofs([...accepted, ...others]), others)
})
