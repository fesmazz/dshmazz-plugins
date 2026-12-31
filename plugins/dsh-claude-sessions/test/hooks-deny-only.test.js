import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makePolicy } from './helpers/policy.js'

// AC-37: what this plugin registers can stop a call and never permits one.

const CALLS = [['bash', { command: 'rm x' }], ['bash', { command: 'ls' }], ['read', { file_path: 'a' }], ['write', { file_path: 'a', content: 'x' }], ['subagent', { description: 'd', prompt: 'review' }]]
const EVENTS = ['agent/created', 'tools/pre-execute']

test('only the events of the specification are used, and none answers an approval', (t) => {
  const { ctx } = makePolicy(t)
  assert.deepEqual([...ctx.listeners.keys()].sort(), EVENTS)
})

test('a refusal of another listener or guard stays, for each call and each decision of the rules', async (t) => {
  const refusals = [{ kind: 'deny', reason: 'other' }, { kind: 'cancel' }]
  for (const refusal of refusals) {
    for (const rules of [{}, { deny: ['Bash'] }, { ask: ['Bash', 'Read', 'Write', 'Task'] }]) {
      const { ctx, openImported, run } = makePolicy(t, { rules })
      ctx.on('tools/pre-execute', async () => refusal)
      const agent = await openImported()
      ctx.approval.request = async () => 'allowed-once'
      for (const [name, args] of CALLS) assert.equal((await run(agent, name, args)).ran, false)
    }
  }
  const { ctx, openImported, run } = makePolicy(t, { rules: { ask: ['Bash'] } })
  ctx.tools.guard(() => 'other')
  ctx.approval.request = async () => 'allowed-once'
  const agent = await openImported()
  for (const [name, args] of CALLS) assert.equal((await run(agent, name, args)).text, 'other')
})
