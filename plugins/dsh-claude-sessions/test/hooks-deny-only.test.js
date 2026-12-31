import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makePolicy } from './helpers/policy.js'

// AC-37: what this plugin registers can stop a call and never permits one.

const CALLS = [['bash', { command: 'rm x' }], ['bash', { command: 'ls' }], ['read', { file_path: 'a' }], ['write', { file_path: 'a', content: 'x' }], ['subagent', { description: 'd', prompt: 'review' }]]
const EVENTS = ['agent/created', 'agent/turn-stopping', 'tools/post-execute', 'tools/pre-execute']
const GATES = {
  'hooks.costJustification.enabled': true, 'hooks.modelPolicy.enabled': true, 'hooks.modelPolicy.lightModels': ['light'],
  'hooks.stopGate.enabled': true, 'hooks.stopGate.maxAddedLines': 0,
}

test('only the events of the specification are used, and none answers an approval', (t) => {
  const { ctx } = makePolicy(t, { config: GATES })
  assert.deepEqual([...ctx.listeners.keys()].sort(), EVENTS)
})

test('a refusal of another listener or guard stays, for each call and each decision of the rules', async (t) => {
  const refusals = [{ kind: 'deny', reason: 'other' }, { kind: 'cancel' }]
  for (const refusal of refusals) {
    for (const rules of [{}, { deny: ['Bash'] }, { ask: ['Bash', 'Read', 'Write', 'Task'] }]) {
      const { ctx, openImported, run } = makePolicy(t, { rules, config: GATES })
      ctx.on('tools/pre-execute', async () => refusal)
      const agent = await openImported()
      ctx.approval.request = async () => 'allowed-once'
      for (const [name, args] of CALLS) assert.equal((await run(agent, name, args)).ran, false)
    }
  }
  const { ctx, openImported, run } = makePolicy(t, { rules: { ask: ['Bash'] }, config: { 'hooks.modelPolicy.enabled': true } })
  ctx.tools.guard(() => 'other')
  ctx.approval.request = async () => 'allowed-once'
  const agent = await openImported()
  for (const [name, args] of CALLS) assert.equal((await run(agent, name, args)).text, 'other')
})

test('a gate denies after the user allowed the call', async (t) => {
  const { ctx, openImported, run } = makePolicy(t, { rules: { ask: ['Task'] }, config: GATES })
  ctx.approval.enqueue('allowed-once')
  const result = await run(await openImported(), 'subagent', { description: 'd', prompt: 'x' })
  assert.deepEqual([ctx.approval.requests.length, result.ran, result.code], [1, false, 'hook-cost-justification'])
})
