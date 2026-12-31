import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makePolicy } from './helpers/policy.js'

// AC-37 (hooks-policy 6.5): a gate that fails denies its own tools and no others.

const boom = () => { throw new Error('/secret/place') }
const GATES = { 'hooks.costJustification.enabled': true, 'hooks.modelPolicy.enabled': true, 'hooks.modelPolicy.tools': ['workflow'] }
const RULES_OFF = { 'policy.enforceProjectRules': false }

test('a guard that throws denies the tools of its gate only and logs the code once', async (t) => {
  const { openImported, run, codes, logged } = makePolicy(t, { config: { ...GATES, ...RULES_OFF }, hooks: { governedBy: boom } })
  const agent = await openImported()
  const outcome = async (name) => { const { ran, code, text } = await run(agent, name, { prompt: 'Cost choice: a' }); return [ran, code, text] }
  assert.deepEqual(await outcome('subagent'), [false, 'hook-error', 'Hook error (costJustification); action stopped'])
  assert.deepEqual(await outcome('workflow'), [false, 'hook-error', 'Hook error (modelPolicy); action stopped'])
  for (const name of ['bash', 'read', 'write']) assert.equal((await outcome(name))[0], true, name)
  assert.deepEqual([codes, logged], [['hook-error', 'hook-error'], ['claude-sessions: hook-error']])
})

test('arguments that throw on reading are an error of the gate', async (t) => {
  const { openImported, run } = makePolicy(t, { config: { ...GATES, ...RULES_OFF } })
  const result = await run(await openImported(), 'subagent', { get prompt() { return boom() } }, { rawArguments: true })
  assert.deepEqual([result.code, result.text], ['hook-error', 'Hook error (costJustification); action stopped'])
})
