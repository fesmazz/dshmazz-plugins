import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { readMarker, noticeTextOf } from '../src/continuation.js'
import { createTeammates } from '../src/links-restore.js'
import { validateSeed } from '../src/seed.js'
import { createAgent, createAgents, createSession, createSessions, createSubagents, openTurn } from './fakes/dsh.js'
import { applyPlugin } from './helpers/apply.js'
import { writeTranscript } from './helpers/service.js'
import { localOf, makeRestore, nameOf, statusOf, treeOf, uuidOf } from './helpers/restore.js'

// AC-43, linked-sessions 5.4: a restore starts one idle teammate for each confirmed
// linked session, one after the other, and once.

const all = (setup, status) => setup.imported.confirmedChildren.map(({ localId }) => [localId, status])
/** The seed that DSH got for a child, and its marker. */
function seedOf({ subagents }, name) {
  const { id, events, inherited } = [...subagents.records.values()].find((record) => record.name === name)
  const seed = events.slice(0, inherited)
  return { id, seed, marker: readMarker(noticeTextOf(seed)) }
}

test('every confirmed linked session becomes an idle teammate', async (t) => {
  const setup = await makeRestore(t, { count: 3, children: [1, 2, 3] })
  const done = await setup.restore()
  assert.deepEqual(statusOf(done), all(setup, 'restored'))
  const { activations, modelCalls, notices, messages } = setup.subagents
  assert.deepEqual([activations.length, modelCalls, notices, messages], [3, [], [], []])
  for (const { localId, name, session } of done.children) {
    const spec = activations.find((one) => one.name === name)
    assert.deepEqual({ ...spec, signal: undefined }, {
      provider: 'claude-import', childId: session, name, cwd: setup.tree.project, parent: setup.root, signal: undefined,
      label: `Restored linked session ${localId}`, prompt: [{ type: 'text', text: 'Continue standing by; wait for instructions.' }], delivery: 'caller', maxDepth: 1,
    })
    const { seed, marker } = seedOf(setup, name)
    assert.deepEqual(validateSeed(seed, { version: 4, id: session, createdAt: seed[0].time, cwd: spec.cwd, isSeeded: false }), { ok: true, value: true })
    assert.deepEqual([marker.role, marker.root, marker.rules], ['child', uuidOf(0), 'on'])
  }
  assert.match(done.text, /3 of 3 are teammates/)
  assert.match(done.text, /They are idle/)
})

test('the children start one after the other', async (t) => {
  const log = []
  const setup = await makeRestore(t, { count: 3, children: [1, 2, 3], watchStore: (store) => ({ ...store, readLine: (ref, ...rest) => { log.push(`read ${ref.transcriptId}`); return store.readLine(ref, ...rest) } }) })
  const { startActivation } = setup.subagents
  setup.subagents.startActivation = async (spec) => {
    log.push(`start ${spec.name}`)
    const activation = await startActivation(spec)
    log.push(`started ${spec.name}`)
    return activation
  }
  log.length = 0
  await setup.restore()
  const steps = log.filter((entry, i) => entry !== log[i - 1])
  assert.deepEqual(steps, setup.imported.confirmedChildren.flatMap(({ localId, name }) => [`read ${uuidOf([1, 2, 3].find((n) => localOf(n) === localId))}`, `start ${name}`, `started ${name}`]))
})

test('a named part of the list is restored alone, and the rest later', async (t) => {
  const setup = await makeRestore(t)
  assert.deepEqual(statusOf(await setup.restore({ linkedIds: [localOf(2)] })), [[localOf(2), 'restored']])
  const both = Object.fromEntries(statusOf(await setup.restore()))
  assert.deepEqual(both, { [localOf(1)]: 'restored', [localOf(2)]: 'already-restored' })
  assert.deepEqual(statusOf(await setup.restore()), all(setup, 'already-restored'))
  assert.equal(setup.subagents.activations.length, 2)
})

test('a name that belongs to another teammate is not taken for the child', async (t) => {
  const setup = await makeRestore(t)
  setup.subagents.registerProvider({ name: 'spawn', capabilities: {}, prepareContinuable: async () => ({}) })
  const { result } = await setup.subagents.startActivation({ provider: 'spawn', name: nameOf(setup, 1), label: 'mine', prompt: [], parent: setup.root, delivery: 'caller', signal: new AbortController().signal })
  await result
  const rows = Object.fromEntries(statusOf(await setup.restore()))
  assert.deepEqual(rows, { [localOf(1)]: 'failed:child-failed', [localOf(2)]: 'restored' })
})

test('a child that fails stops no other one', async (t) => {
  const setup = await makeRestore(t, { count: 3, children: [1, 2, 3] })
  rmSync(setup.files[2])
  const { startActivation } = setup.subagents
  setup.subagents.startActivation = async (spec) => {
    if (spec.name === nameOf(setup, 3)) throw new Error('/secret/place')
    return startActivation(spec)
  }
  const done = await setup.restore()
  assert.deepEqual(Object.fromEntries(statusOf(done)), { [localOf(1)]: 'restored', [localOf(2)]: 'failed:child-changed', [localOf(3)]: 'failed:child-failed' })
  assert.ok(!done.text.includes('/secret'))
  setup.subagents.startActivation = startActivation
  assert.equal(Object.fromEntries(statusOf(await setup.restore()))[localOf(3)], 'restored', 'it can be tried again')
})

test('the errors of DSH become codes', async (t) => {
  for (const [subagents, code] of [[{ maxActive: 0 }, 'busy'], [{ maxDepth: 0 }, 'child-failed']]) {
    const setup = await makeRestore(t, { children: [1], subagents })
    assert.deepEqual(statusOf(await setup.restore()), [[localOf(1), `failed:${code}`]])
  }
  const setup = await makeRestore(t, { children: [1] })
  setup.subagents.listDescendants = async () => { throw new Error('/secret/place') }
  const refused = await setup.restore()
  assert.equal(refused.code, 'unsupported-dsh')
  assert.ok(!refused.text.includes('/secret'))
  setup.ctx.subagents = undefined
  assert.equal((await setup.restore()).code, 'unsupported-dsh')
})

test('only the agent of a continued Session can restore', async (t) => {
  const setup = await makeRestore(t, { children: [1] })
  const plain = setup.agentFor('plain')
  assert.equal((await setup.restore({}, { agent: plain })).code, 'not-continued')
  await setup.restore()
  await setup.message(nameOf(setup, 1), async (agent) => {
    assert.equal((await setup.restore({}, { agent })).code, 'caller-not-allowed')
  })
  // Without its origin the child is still no root.
  const { events, header: { origin, ...header } } = setup.subagents.records.values().next().value
  assert.equal(origin, 'subagent')
  assert.equal((await setup.restore({}, { agent: createAgent({ session: openTurn(createSession('x', { ...header, id: 'x' }, [...events])) }) })).code, 'not-continued')
})

test('a Session without a confirmed list has nothing to restore', async (t) => {
  const setup = await makeRestore(t, { children: [] })
  const done = await setup.restore()
  assert.deepEqual([done.ok, done.children], [true, []])
  assert.match(done.text, /No linked session was confirmed/)
  for (const linkedIds of [[], 'x', ['local_zz'], [localOf(1), localOf(1)], ['local_../../x']]) assert.equal((await setup.restore({ linkedIds })).code, 'bad-arguments')
})

test('a linked session off the list is restored only when the user agrees to it alone', async (t) => {
  const setup = await makeRestore(t, { count: 3, children: [1] })
  const { approval } = setup.ctx
  const asked = () => approval.requests.length
  const before = asked()
  assert.equal((await setup.restore({ linkedIds: [localOf(1), localOf(2)] })).code, 'not-on-list')
  assert.equal((await setup.restore({ linkedIds: [localOf(50)] })).code, 'not-on-list')
  assert.equal(asked(), before, 'nobody is asked about these')
  for (const outcome of ['rejected', 'cancelled', 'unavailable']) {
    approval.enqueue(outcome)
    assert.equal((await setup.restore({ linkedIds: [localOf(2)] })).code, 'approval-denied', outcome)
  }
  approval.setPolicy('never')
  assert.equal((await setup.restore({ linkedIds: [localOf(2)] })).code, 'approval-denied')
  approval.setPolicy('ask')
  assert.deepEqual(setup.subagents.activations, [])

  approval.enqueue('allowed-once')
  const done = await setup.restore({ linkedIds: [localOf(2)] })
  assert.deepEqual(statusOf(done), [[localOf(2), 'restored']])
  const { reason, agent, toolName } = approval.requests.at(-1)
  assert.deepEqual([agent, toolName], [setup.root, 'claude_sessions_restore_links'])
  const [route, ...rest] = reason.split('\n')
  assert.equal(route, 'The text will be sent to provider-r/model-r.', 'the route of this Session')
  assert.match(rest.join('\n'), new RegExp(`^This linked session was not in the list.*\nRestore it as the teammate ${done.children[0].name}: from folder ".*", titled .* in "${setup.tree.project}"`))
  assert.ok(!reason.includes(nameOf(setup, 1)))
  assert.deepEqual(statusOf(await setup.restore()), [[localOf(1), 'restored']])
})

test('a transcript that changes while the user is asked is not restored', async (t) => {
  const setup = await makeRestore(t, { children: [1] })
  setup.ctx.approval.enqueue(() => { rmSync(setup.files[2]); return 'allowed-once' })
  assert.equal((await setup.restore({ linkedIds: [localOf(2)] })).ok, false)
  const other = await makeRestore(t, { children: [1] })
  other.ctx.approval.enqueue(() => { other.root.options = { provider: 'provider-z', model: 'model-z' }; return 'allowed-once' })
  assert.equal((await other.restore({ linkedIds: [localOf(2)] })).code, 'stale-preview', 'another model would see the text')
  assert.deepEqual([setup.subagents.activations, other.subagents.activations], [[], []])
})

test('a Session never has more restored children than links.maxChildren', async (t) => {
  const setup = await makeRestore(t, { count: 3, children: [1, 2], config: { 'links.maxChildren': 2 } })
  await setup.restore()
  setup.ctx.approval.enqueue('allowed-once')
  assert.equal((await setup.restore({ linkedIds: [localOf(3)] })).code, 'too-large')
  assert.equal(setup.subagents.activations.length, 2)
})

test('the ledger records each child with its root', async (t) => {
  const setup = await makeRestore(t, { children: [1] })
  const { children: [{ session }] } = await setup.restore()
  const { entries } = JSON.parse(readFileSync(join(setup.tree.root, 'dsh', 'claude-sessions', 'ledger.json'), 'utf8'))
  const { role, root, transcript } = entries.find((entry) => entry.session === session)
  assert.deepEqual([role, root, transcript], ['child', uuidOf(0), uuidOf(1)])
  const listed = await setup.call('list')
  assert.deepEqual(listed.candidates.find(({ transcriptId }) => transcriptId === uuidOf(1)).continued.map(({ role: shown, state }) => [shown, state]), [['child', 'ok']])
})

test('a call that is cancelled starts nothing more', async (t) => {
  const setup = await makeRestore(t, { count: 3, children: [1, 2, 3] })
  const own = new AbortController()
  const { startActivation } = setup.subagents
  setup.subagents.startActivation = async (spec) => {
    const activation = await startActivation(spec)
    own.abort()
    return activation
  }
  const done = await setup.restore({}, { signal: own.signal })
  assert.deepEqual(done.children.map(({ status }) => status), ['restored', 'failed:aborted', 'failed:aborted'])
  assert.equal(setup.subagents.activations.length, 1)
  setup.unload.abort()
  assert.equal((await setup.restore()).code, 'aborted')
})

// ---- the first message ----

/** A teammate service around a DSH that only gives a child the message of the start. */
async function firstStep(extra, { before = () => {} } = {}) {
  const limits = { set() {}, forget() {} }
  let teammates
  let decision
  const agent = { session: { id: 'child' } }
  const entered = (messages) => async () => ({ kind: 'enter', messages: [...messages, { source: { kind: 'runtime-context' }, content: [] }] })
  const subagents = {
    resolveMaxDepth: () => 1,
    async startActivation({ prompt }) {
      const messages = [...extra, { source: { kind: 'user' }, content: prompt }]
      before(teammates)
      decision = await teammates.onPreStep({ agent, messages }, entered(messages))
      return { result: Promise.resolve({ stopReason: 'completed' }) }
    },
  }
  teammates = createTeammates({ subagents, agents: { get() {} }, limits })
  const started = await teammates.start({ childId: 'child', parent: {}, localId: localOf(1), name: 'n', cwd: '/', events: [], allow: ['read'], signal: new AbortController().signal })
  const later = [{ source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue standing by; wait for instructions.' }] }]
  return { started, decision, later: await teammates.onPreStep({ agent, messages: later }, entered(later)) }
}

test('the message of the start costs no model call, and a real one is not lost', async () => {
  const cwdNotice = { source: { kind: 'working-directory' }, content: [{ type: 'text', text: 'changed' }] }
  assert.deepEqual((await firstStep([])).decision, { kind: 'enter', messages: [] })
  assert.deepEqual((await firstStep([cwdNotice])).decision, { kind: 'enter', messages: [] })
  const work = { source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'work' }] }
  const { decision, later } = await firstStep([cwdNotice, work])
  assert.deepEqual(decision.messages.slice(0, 2), [cwdNotice, work])
  assert.ok(!JSON.stringify(decision.messages).includes('standing by'))
  assert.equal(later.messages.length, 2, 'the same words later are an ordinary message')
})

test('a child that takes a turn of its own is reported', async (t) => {
  const setup = await makeRestore(t, { children: [1] })
  // Another plugin in front that never asks the next listener.
  setup.ctx.on('agent/pre-step', async ({ messages }) => ({ kind: 'enter', messages }), { prepend: true })
  const done = await setup.restore()
  assert.equal(done.children[0].status, 'restored')
  assert.ok(done.warnings.some(({ code }) => code === 'child-not-idle'))
  const refused = await makeRestore(t, { children: [1] })
  refused.ctx.on('agent/pre-step', async () => ({ kind: 'reject' }), { prepend: true })
  assert.ok(!(await refused.restore()).warnings.some(({ code }) => code === 'child-not-idle'), 'a refused step is no turn of the model')
})

test('the provider gives a seed to nobody else', async (t) => {
  const setup = await makeRestore(t, { children: [1] })
  const request = { provider: 'claude-import', name: 'x', label: 'l', prompt: [], parent: setup.root, delivery: 'parent', signal: new AbortController().signal }
  await assert.rejects(setup.subagents.startActivation(request), /only a confirmed linked session/)
  await setup.restore()
  await assert.rejects(setup.subagents.startActivation({ ...request, name: 'y' }), /only a confirmed linked session/)
})

test('the plugin as DSH loads it imports, restores and limits', async (t) => {
  const { ctx, tree, live } = applyPlugin(t, { prepare: (_, context) => {
    Object.assign(context, { subagents: createSubagents(), agents: createAgents(), sessions: { ...createSessions() } })
    context.subagents.bind(context)
  } })
  for (const one of treeOf(1)(tree)) writeTranscript(tree.store, one)
  const agentOf = async (session) => {
    const agent = createAgent({ session: openTurn(session), tools: ctx.tools })
    ctx.sessions.enter(session)
    ctx.agents.add(agent)
    await ctx.serial('agent/created', { agent, source: 'resume' })
    return agent
  }
  const call = (agent, name, args) => ctx.tools.get(`claude_sessions_${name}`).execute(args, { agent, callId: 'c', signal: new AbortController().signal })
  const asking = await agentOf(createSession('asking', { id: 'asking' }))
  const { candidates } = await call(asking, 'list', {})
  const options = { session: candidates.find(({ transcriptId }) => transcriptId === uuidOf(0)).reference, children: [localOf(1)] }
  const { previewToken } = await call(asking, 'preview', options)
  ctx.approval.enqueue('allowed-once')
  const { sessionId } = await call(asking, 'import', { ...options, previewToken })
  const { header, events } = ctx.sessionPersistence.store.get(sessionId)
  const root = await agentOf(createSession(sessionId, header, [...events]))
  const { children: [{ name, status, session }] } = await call(root, 'restore_links', {})
  assert.deepEqual([status, ctx.subagents.modelCalls, live.byId.size], ['restored', [], 0])
  let restrictions
  ctx.subagents.turn = async (agent) => { restrictions = agent.restrictions }
  await ctx.subagents.sendMessage(root, session, [{ type: 'text', text: 'hi' }], { signal: new AbortController().signal })
  await ctx.subagents.lastRun
  assert.ok(restrictions[0].allow.includes('bash') && name.startsWith('linked-'))
})
