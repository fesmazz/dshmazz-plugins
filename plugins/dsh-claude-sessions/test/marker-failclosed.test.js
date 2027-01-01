import { test } from 'node:test'
import assert from 'node:assert/strict'
import { continuation, governedBy } from '../src/deliver.js'
import { loadPack } from '../src/instructions.js'
import { pluginSessions } from './fakes/dsh.js'
import { importedSession, makeDelivery, plainSession, withNotice } from './helpers/delivery.js'
import { allowFirst, makePolicy } from './helpers/policy.js'

// AC-55, T-62 (session-import 6.1): a marker that cannot be read takes no rule and
// no gate away, and it delivers nothing.

const CONFIG = { 'hooks.costJustification.enabled': true, 'hooks.stopGate.enabled': true, 'hooks.stopGate.maxAddedLines': 2 }
const OPTIONS = { rules: { deny: ['Bash(rm:*)'] }, files: { 'work/app/.claude/rules/r.md': 'Use tabs.' }, config: CONFIG }
const boom = () => { throw new Error('/secret') }

const damaged = (session) => withNotice(session, (text) => text.replace('"v":1', '"v":2'))
const unreadable = (session) => Object.assign(session, { snapshotEvents: boom })
const accessorless = (session) => Object.assign(session, { snapshotEvents: undefined })

/** Which of the rule and the gates stop a call of the agent. */
async function stopped({ run }, agent) {
  const calls = { rule: ['bash', { command: 'rm x' }], cost: ['subagent', { prompt: 'x' }], stop: ['write', { file_path: 'a', content: 'x\n'.repeat(3) }] }
  const names = []
  for (const [name, call] of Object.entries(calls)) if (!(await run(agent, ...call)).ran) names.push(name)
  return names
}

test('unmarked: nothing is delivered and nothing applies', async (t) => {
  const policy = makePolicy(t, OPTIONS)
  const agent = await policy.openPlain()
  assert.deepEqual([continuation(agent), policy.textFor(agent), await stopped(policy, agent)], [undefined, '', []])
})

test('marked: instructions, rules and gates', async (t) => {
  const policy = makePolicy(t, OPTIONS)
  const agent = await policy.openImported()
  assert.equal(continuation(agent).state, 'marked')
  assert.match(policy.textFor(agent), /Use tabs/)
  assert.deepEqual(await stopped(policy, agent), ['rule', 'cost', 'stop'])
})

test('degraded and unreadable from the start: the gates apply, there are no known rules, and the prompt says so', async (t) => {
  for (const [state, change] of [['degraded', damaged], ['unreadable', unreadable], ['unreadable', accessorless]]) {
    const policy = makePolicy(t, OPTIONS)
    const agent = await policy.open(change(importedSession(1, policy.tree.project)))
    const { warnings, rules } = continuation(agent)
    assert.deepEqual([continuation(agent).state, warnings, rules], [state, [{ code: 'marker-degraded', count: 1 }], { deny: [], ask: [] }])
    for (let prompt = 0; prompt < 2; prompt++) assert.match(policy.textFor(agent), /Warning \(marker-degraded\)/)
    assert.doesNotMatch(policy.textFor(agent), /Use tabs/)
    assert.deepEqual(await stopped(policy, agent), ['cost', 'stop'])
    allowFirst(policy.ctx)
    assert.deepEqual(await stopped(policy, agent), ['cost', 'stop'], 'also in the guards alone')
  }
})

test('degraded and unreadable later: the rules that are known stay', async (t) => {
  let isBroken = false
  const policy = makePolicy(t, { ...OPTIONS, services: { loadPack: (...args) => (isBroken ? boom() : loadPack(...args)) } })
  const session = importedSession(1, policy.tree.project)
  await policy.open(session)
  isBroken = true
  assert.deepEqual([continuation(await policy.open(session)).state, await stopped(policy, { session })], ['degraded', ['rule', 'cost', 'stop']])
  unreadable(session)
  const agent = await policy.open(session)
  assert.deepEqual([continuation(agent).state, await stopped(policy, agent)], ['degraded', ['rule', 'cost', 'stop']])
  assert.doesNotMatch(policy.textFor(agent), /Use tabs/)
})

test('a subagent of a damaged Session, and one without a known parent, stay governed', async (t) => {
  const policy = makePolicy(t, OPTIONS)
  const root = await policy.open(damaged(importedSession(1, policy.tree.project)))
  const child = await policy.openChild('child', root)
  assert.deepEqual([governedBy(child).state, await stopped(policy, child)], ['degraded', ['cost', 'stop']])
  const orphan = await policy.open(plainSession('orphan', policy.tree.project, { origin: 'subagent', parentSession: 'gone' }))
  assert.deepEqual([governedBy(orphan).state, await stopped(policy, orphan)], ['unreadable', ['cost', 'stop']])
})

test('the canary at the start reports a missing accessor once', (t) => {
  const { prepare } = pluginSessions()
  const { codes, logged } = makeDelivery(t, { services: { sessions: { get() {}, prepare: (...args) => ({ ...prepare(...args), snapshotEvents: undefined }) } } })
  assert.deepEqual([codes, logged], [['marker-read-canary-failed'], ['claude-sessions: marker-read-canary-failed']])
})
