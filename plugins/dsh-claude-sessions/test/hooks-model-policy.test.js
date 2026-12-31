import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makePolicy } from './helpers/policy.js'

// AC-39 (hooks-policy 6.4): a review does not run on a model the owner calls light.

const LIGHT = { 'hooks.modelPolicy.enabled': true, 'hooks.modelPolicy.lightModels': ['light-1', 'Light-2'] }

async function makeGate(t, config = LIGHT) {
  const policy = makePolicy(t, { config })
  const agent = await policy.openImported()
  return { ...policy, delegate: (args, name = 'subagent') => policy.run(agent, name, { description: 'd', provider: 'p', prompt: 'Review this.', ...args }) }
}

test('a review on a light model is denied with fixed text', async (t) => {
  const { delegate, codes } = await makeGate(t)
  const { ran, code, text } = await delegate({ model: 'light-1' })
  assert.deepEqual([ran, code, text], [false, 'hook-model-policy', 'Model policy: choose a stronger model for a review.'])
  assert.deepEqual(codes, ['hook-model-policy'])
  assert.equal((await delegate({ model: ' LIGHT-2 ' })).ran, false)
})

test('another model, another task and an inherited model pass', async (t) => {
  const { delegate } = await makeGate(t)
  for (const args of [{ model: 'strong' }, { model: 'light-1', prompt: 'Write it.' }, {}, { model: 5 }, { model: 'light-1', prompt: 5 }]) assert.equal((await delegate(args)).ran, true, JSON.stringify(args))
})

test('a review word counts as a whole word in any case', async (t) => {
  const { delegate } = await makeGate(t)
  const ran = async (prompt) => (await delegate({ model: 'light-1', prompt })).ran
  for (const prompt of ['REVIEW', 'please audit: x', '(review)', 'a\nreview\nb', 'x_review']) assert.equal(await ran(prompt), false, prompt)
  for (const prompt of ['reviewer', 'preview', 'code-review', 'audits', 'rev iew']) assert.equal(await ran(prompt), true, prompt)
})

test('without light models the gate is on and does nothing', async (t) => {
  const { hooks, delegate } = await makeGate(t, { 'hooks.modelPolicy.enabled': true })
  assert.equal(hooks.gates.modelPolicy, 'on')
  assert.equal((await delegate({ model: 'light-1' })).ran, true)
})

test('only the named tools are covered', async (t) => {
  const { delegate } = await makeGate(t)
  assert.equal((await delegate({ model: 'light-1' }, 'subagent_fork')).ran, true)
})
