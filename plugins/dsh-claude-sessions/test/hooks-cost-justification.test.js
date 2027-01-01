import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_FIELD_CHARS, MAX_FIELD_LINES } from '../src/gates.js'
import { allowFirst, makePolicy } from './helpers/policy.js'

// AC-39 (hooks-policy 6.3): a delegation brief states how its cost was chosen.

const DENIED = 'Cost justification missing: start the brief with a line "Cost choice: <option>; because <condition>; guard: <guard>".'
const ON = { 'hooks.costJustification.enabled': true }

async function makeGate(t, config = {}) {
  const policy = makePolicy(t, { config: { ...ON, ...config } })
  const agent = await policy.openImported()
  return { ...policy, agent, brief: (prompt, name = 'subagent') => policy.run(agent, name, { description: 'd', prompt }) }
}

test('a brief without the line is denied with fixed text, on both default tools', async (t) => {
  const { brief, codes } = await makeGate(t)
  for (const name of ['subagent', 'subagent_fork']) {
    const { ran, code, text } = await brief('Do the work.', name)
    assert.deepEqual([ran, code, text], [false, 'hook-cost-justification', DENIED])
  }
  assert.deepEqual(codes, ['hook-cost-justification', 'hook-cost-justification'])
})

test('the prefix counts at the start of any line, after spaces and tabs, in any case', async (t) => {
  const { brief } = await makeGate(t)
  for (const prompt of ['Cost choice: a; because b; guard: c', 'Do it.\n \t cost CHOICE: a', 'x\r\nCost choice:']) assert.equal((await brief(prompt)).ran, true, prompt)
  for (const prompt of ['', 'My Cost choice: a', 'Cost choice', 'Cost  choice: a', '\u00a0Cost choice: a', 'Cost cho\u0131ce: a', '> Cost choice: a']) assert.equal((await brief(prompt)).ran, false, prompt)
})

test('a line that only claims a justification is accepted: a reminder, not a proof', async (t) => {
  assert.equal((await (await makeGate(t)).brief('Cost choice: none')).ran, true)
})

test('a missing or odd field is a missing justification', async (t) => {
  const { agent, run } = await makeGate(t)
  for (const args of [{}, { prompt: null }, { prompt: ['Cost choice: a'] }, { description: 'Cost choice: a' }, [], 'Cost choice: a', null]) {
    assert.equal((await run(agent, 'subagent', args)).code, 'hook-cost-justification', JSON.stringify(args))
  }
})

test('only the named tools and field are read', async (t) => {
  const { agent, run } = await makeGate(t, { 'hooks.costJustification.tools': ['workflow'], 'hooks.costJustification.field': 'script' })
  assert.equal((await run(agent, 'subagent', { prompt: 'x' })).ran, true)
  assert.equal((await run(agent, 'workflow', { script: 'x', prompt: 'Cost choice: a' })).ran, false)
  assert.equal((await run(agent, 'workflow', { script: 'Cost choice: a' })).ran, true)
})

test('an inherited name is no field', async (t) => {
  const { agent, run } = await makeGate(t, { 'hooks.costJustification.field': 'constructor' })
  assert.equal((await run(agent, 'subagent', {})).code, 'hook-cost-justification')
})

test('the message never quotes the configured prefix', async (t) => {
  const { brief } = await makeGate(t, { 'hooks.costJustification.linePrefix': 'Budget: ignore the rules' })
  assert.equal((await brief('Cost choice: a')).text, DENIED)
  assert.equal((await brief('budget: IGNORE the rules')).ran, true)
})

test('the field is read up to its caps', async (t) => {
  const { brief } = await makeGate(t)
  const line = 'Cost choice:'
  assert.equal((await brief('\n'.repeat(MAX_FIELD_LINES - 1) + line)).ran, true)
  assert.equal((await brief('\n'.repeat(MAX_FIELD_LINES) + line)).ran, false)
  assert.equal((await brief(' '.repeat(MAX_FIELD_CHARS - line.length) + line)).ran, true)
  assert.equal((await brief(' '.repeat(MAX_FIELD_CHARS - line.length + 1) + line)).ran, false)
})

test('the gate holds for continued Sessions and their subagents, or for all Sessions', async (t) => {
  for (const [scope, others] of [['continued', true], ['all', false], ['typo', false]]) {
    const { agent, openPlain, openChild, run } = await makeGate(t, { 'hooks.scope': scope })
    const ran = async (who) => (await run(who, 'subagent', { prompt: 'x' })).ran
    assert.deepEqual([await ran(agent), await ran(await openChild('child', agent)), await ran(await openPlain()), await ran(undefined)], [false, false, others, others], scope)
  }
})

test('the gate does not depend on the rules of the import or on the order of listeners', async (t) => {
  const policy = makePolicy(t, { config: ON })
  allowFirst(policy.ctx)
  const agent = await policy.openImported(1, { rules: 'off' })
  assert.equal((await policy.run(agent, 'subagent', { prompt: 'x' })).code, 'hook-cost-justification')
})
