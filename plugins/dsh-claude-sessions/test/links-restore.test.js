import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { readMarker, noticeTextOf } from '../src/continuation.js'
import { copyOf } from '../src/copy.js'
import { ancestryOf, continuation, governedBy } from '../src/deliver.js'
import { visibleTools } from '../src/host.js'
import { createTeammates } from '../src/links-restore.js'
import { validateSeed } from '../src/seed.js'
import { DIRECTORY_EVENT, createAgent, createAgents, createSession, createSessions, createSubagents, historyOf, isDsh04, openTurn } from './fakes/dsh.js'
import { child, reminderFor } from './fixtures/make-links.js'
import { applyPlugin } from './helpers/apply.js'
import { family, writeTranscript } from './helpers/service.js'
import { importedSession } from './helpers/delivery.js'
import { runTool } from './helpers/policy.js'
import { localOf, makeRestore, nameOf, statusOf, treeOf, uuidOf } from './helpers/restore.js'

// AC-43, linked-sessions 5.4: a restore starts one idle teammate for each confirmed
// linked session, one after the other, and once.

const all = (setup, status) => setup.imported.confirmedChildren.map(({ localId }) => [localId, status])
/** The seed that DSH got for a child, and its marker. */
function seedOf({ subagents }, name) {
  const { id, events, inherited } = [...subagents.records.values()].find((record) => record.name === name)
  const seed = historyOf({ events, inheritedEventCount: inherited })
  return { id, seed, marker: readMarker(noticeTextOf(seed)) }
}

test('every confirmed linked session becomes an idle teammate', async (t) => {
  const setup = await makeRestore(t, { count: 3, children: [1, 2, 3] })
  setup.root.ctx.tools.restrict({ allow: ['read', 'bash', 'send_message'] })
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
  assert.match(done.text, /Those with the status restored are idle/)
  for (const { name } of done.children) {
    const used = []
    await setup.message(name, async (agent) => {
      for (const tool of ['bash', 'read', 'send_message', 'subagent', 'write']) if ((await setup.run(agent, tool)).ran) used.push(tool)
      assert.deepEqual(visibleTools(setup.ctx.tools, agent).map((tool) => tool.name).sort(), ['bash', 'read', 'send_message'])
    })
    assert.deepEqual(used, ['bash', 'read', 'send_message'], 'the tools of the root and no other one')
  }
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

test('a file beside the transcript that changes after the question stops the restore', async (t) => {
  const retitle = ({ files }) => {
    const folder = files[2].replace(/\.jsonl$/, '')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'custom-title.json'), JSON.stringify({ customTitle: 'Other' }))
  }
  const asked = await makeRestore(t, { children: [1] })
  asked.ctx.approval.enqueue(() => { retitle(asked); return 'allowed-once' })
  assert.equal((await asked.restore({ linkedIds: [localOf(2)] })).code, 'stale-preview')
  // While the lines are read for the seed, after the last look at the files.
  let isAllowed = false
  const read = await makeRestore(t, { children: [1], watchStore: (store) => ({ ...store, readLine: async (...args) => {
    if (isAllowed) retitle(read)
    return store.readLine(...args)
  } }) })
  read.ctx.approval.enqueue(() => { isAllowed = true; return 'allowed-once' })
  const done = await read.restore({ linkedIds: [localOf(2)] })
  assert.equal(done.children[0].status === 'restored', false, JSON.stringify(done))
  assert.deepEqual([asked.subagents.activations, read.subagents.activations], [[], []])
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

test('a child whose history cannot be added is reported and keeps its tool limit', { skip: !isDsh04 && 'DSH starts the child with its history' }, async (t) => {
  const breaks = {
    'the log cannot be opened': (ctx) => { ctx.sessionPersistence.open = ((open) => async (id, access, options) => (access === 'write' ? Promise.reject(new Error('/secret/place')) : open(id, access, options)))(ctx.sessionPersistence.open) },
    'another notice of the plugin stands first': (ctx) => { ctx.on('agent/created', async ({ agent: { session } }) => { session.events.push({ type: 'user/message', seq: session.seq, time: 0, data: { role: 'user', source: { kind: 'claude-sessions', form: 'notice' }, content: [{ type: 'text', text: 'Stop gate reached' }] } }) }) },
    'the marker would stand too late': (ctx) => { ctx.on('agent/created', async ({ agent: { session } }) => { for (let i = 0; i < 40; i++) session.events.push({ type: 'note', seq: session.seq, time: 0, data: {} }) }) },
  }
  for (const [name, breakIt] of Object.entries(breaks)) {
    const setup = await makeRestore(t, { children: [1] })
    breakIt(setup.ctx)
    const { children: [child] } = await setup.restore()
    assert.deepEqual([child.status, /its history could not be added/.test(child.message)], ['failed:child-failed', true], name)
    const [record] = setup.subagents.records.values()
    assert.ok(!record.events.some(({ type, data }) => type === 'user/message' && data.content[0].text !== 'Stop gate reached'), `${name}: no part of the history is there`)
    assert.ok(setup.parts.limits.has(record.id), name)
  }
})

test('the history of a child follows its first turn and is there for its work', { skip: !isDsh04 && 'DSH starts the child with its history' }, async (t) => {
  const setup = await makeRestore(t, { children: [1] })
  await setup.restore()
  let seen
  await setup.message(nameOf(setup, 1), async ({ session }) => { seen = session.snapshotEvents() })
  assert.deepEqual(seen.map(({ seq }) => seq), seen.map((_, index) => index))
  const turns = seen.filter(({ type }) => type === 'turn/start').map(({ data }) => data.turn)
  assert.deepEqual(turns, turns.map((_, index) => index + 1))
  assert.equal(readMarker(noticeTextOf(seen)).role, 'child')
})

/** The real `apply` with an imported Session that has one confirmed linked session. */
async function makeApplied(t, before = () => {}) {
  const { ctx, tree, live } = applyPlugin(t, { prepare: (_, context) => {
    Object.assign(context, { subagents: createSubagents(), agents: createAgents(), sessions: { ...createSessions() } })
    context.subagents.bind(context)
    before(context)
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
  return { ctx, tree, live, root, call }
}

test('the plugin as DSH loads it imports, restores and limits', async (t) => {
  const { ctx, live, root, call } = await makeApplied(t)
  const { children: [{ name, status, session }] } = await call(root, 'restore_links', {})
  assert.deepEqual([status, ctx.subagents.modelCalls, live.byId.size], ['restored', [], 0])
  let restrictions
  ctx.subagents.turn = async (agent) => { restrictions = agent.restrictions }
  await ctx.subagents.sendMessage(root, session, [{ type: 'text', text: 'hi' }], { signal: new AbortController().signal })
  await ctx.subagents.lastRun
  assert.ok(restrictions[0].allow.includes('bash') && name.startsWith('linked-'))
})

test('apply puts its step listener first, shows the teammates and lets the user reset the counters', async (t) => {
  const { ctx, root, call } = await makeApplied(t, (context) => {
    // A plugin that was loaded before and never asks the next listener.
    context.on('agent/pre-step', async ({ messages }) => ({ kind: 'enter', messages }))
  })
  assert.match(shownTo({ ctx }, root), /= teammate linked-\S+ \(pending\)/)
  const { children: [{ name, session }], warnings } = await call(root, 'restore_links', {})
  assert.deepEqual([ctx.subagents.modelCalls, warnings.filter(({ code }) => code === 'child-not-idle')], [[], []])
  assert.ok(shownTo({ ctx }, root).includes(`= teammate ${name} (restored)`))
  assert.equal((await runTool(ctx, root, 'send_message', { agent: session, message: 'x' })).ran, true)
  const { result } = await ctx.commands.execute(root, '/claude-sessions links reset')
  assert.match(result.text, /counted 1 messages/)
})

test('apply tells the agent of a stored Session which children it restored before', async (t) => {
  const { ctx, tree, root } = await makeApplied(t)
  const { header, events } = importedSession(2, tree.project, { id: 'restored', role: 'child', root: uuidOf(0), header: { origin: 'subagent', parentSession: root.session.id } })
  ctx.sessionPersistence.store.set('restored', { header, events })
  ctx.subagents.records.set('restored', { id: 'restored', name: 'old-one', label: `Restored linked session ${localOf(2)}`, parentId: root.session.id, header, inherited: events.length, events })
  await ctx.serial('agent/created', { agent: root, source: 'resume' })
  await setTimeout(5)
  assert.ok(shownTo({ ctx }, root).includes(`${localOf(2)} = teammate old-one (pending)`))
})

// ---- a linked session that is on no list ----

const shownTo = ({ ctx }, agent) => ctx.systemPrompt.renderContexts({ agent })

/** Restore session 2, which was not confirmed, and start DSH again. */
async function makeUnlisted(t, options) {
  const setup = await makeRestore(t, { children: [1], ...options })
  setup.ctx.approval.enqueue('allowed-once')
  const { children: [{ name, session }] } = await setup.restore({ linkedIds: [localOf(2)] })
  const ran = async (root) => {
    let answer
    await setup.message(name, async (agent) => { answer = (await setup.run(agent, 'read')).ran }, root)
    return answer
  }
  return { ...setup, name, session, ran, asked: () => setup.ctx.approval.requests.length }
}

test('after a restart a child that was on no list is restored again without a question and without its transcript', async (t) => {
  for (const request of [{ linkedIds: [localOf(2)] }, {}]) {
    const setup = await makeUnlisted(t)
    const before = setup.asked()
    const root = await setup.restart()
    rmSync(setup.files[2])
    assert.equal(await setup.ran(root), false, 'blocked until the restore is run again')
    assert.match(shownTo(setup, root), new RegExp(`${localOf(2)} = teammate ${setup.name} \\(pending\\)`))
    assert.match(shownTo(setup, root), /cannot work until `claude_sessions_restore_links` has restored it/)
    const done = await setup.restore(request, { agent: root })
    assert.deepEqual(done.children.find(({ localId }) => localId === localOf(2)), { localId: localOf(2), name: setup.name, status: 'already-restored', session: setup.session })
    assert.equal(await setup.ran(root), true)
    assert.match(shownTo(setup, root), new RegExp(`${localOf(2)} = teammate ${setup.name} \\(restored\\)`))
    assert.equal(setup.asked(), before)
  }
})

test('a label alone makes no subagent a restored child', async (t) => {
  const setup = await makeRestore(t, { children: [1] })
  setup.subagents.registerProvider({ name: 'spawn', capabilities: {}, prepareContinuable: async () => ({}) })
  await (await setup.subagents.startActivation({ provider: 'spawn', name: 'other', label: `Restored linked session ${localOf(2)}`, prompt: [], parent: setup.root, delivery: 'caller', signal: new AbortController().signal })).result
  const asked = setup.ctx.approval.requests.length
  assert.equal((await setup.restore({ linkedIds: [localOf(2)] })).code, 'approval-denied')
  assert.equal(setup.ctx.approval.requests.length, asked + 1)
})

test('a child of another root is no child of this Session, whatever its label says', async (t) => {
  const setup = await makeUnlisted(t)
  const record = setup.subagents.records.get(setup.session)
  record.events = JSON.parse(JSON.stringify(record.events), (key, value) => (key === 'text' && value.includes('claude-sessions-marker: ') ? value.replace(uuidOf(0), uuidOf(7)) : value))
  const agent = await setup.restart()
  assert.deepEqual(statusOf(await setup.restore({}, { agent })), [[localOf(1), 'restored']])
  const before = setup.asked()
  assert.equal((await setup.restore({ linkedIds: [localOf(2)] }, { agent })).code, 'approval-denied')
  assert.equal(setup.asked(), before + 1)
})

test('the room for one more child is checked before the user is asked', async (t) => {
  const setup = await makeRestore(t, { count: 3, children: [1, 2], config: { 'links.maxChildren': 2 } })
  await setup.restore()
  const asked = setup.ctx.approval.requests.length
  assert.equal((await setup.restore({ linkedIds: [localOf(3)] })).code, 'too-large')
  assert.equal(setup.ctx.approval.requests.length, asked)
  // A lower limit does not keep those blocked that are there.
  const agent = await setup.restart({ 'links.maxChildren': 1 })
  assert.deepEqual(statusOf(await setup.restore({}, { agent })).map(([, status]) => status), ['already-restored', 'already-restored'])
})

test('a refused question says that nothing was restored', async (t) => {
  const setup = await makeRestore(t, { children: [1] })
  setup.ctx.approval.enqueue('rejected')
  const { code, message } = await setup.restore({ linkedIds: [localOf(2)] })
  assert.equal(code, 'approval-denied')
  assert.match(message, /^The restore was not approved, so nothing was restored\./)
})

test('while the user is asked about a linked session no second question about it opens', async (t) => {
  const setup = await makeRestore(t, { children: [1] })
  const asked = setup.ctx.approval.requests.length
  let second
  setup.ctx.approval.enqueue(async () => {
    second = await setup.restore({ linkedIds: [localOf(2)] })
    return 'rejected'
  })
  await setup.restore({ linkedIds: [localOf(2)] })
  assert.deepEqual([second.code, setup.ctx.approval.requests.length], ['busy', asked + 1])
  setup.ctx.approval.enqueue('allowed-once')
  assert.equal((await setup.restore({ linkedIds: [localOf(2)] })).ok, true, 'it can be asked about again')
})

test('the question names the route of the last request and that the rules are off', async (t) => {
  const setup = await makeRestore(t, { children: [1], args: { rules: 'off' } })
  setup.root.session.requestHeader = () => ({ config: { provider: 'provider-now', model: 'model-now' } })
  setup.ctx.approval.enqueue('allowed-once')
  const { children: [{ name }] } = await setup.restore({ linkedIds: [localOf(2)] })
  const { reason } = setup.ctx.approval.requests.at(-1)
  assert.match(reason, /^The text will be sent to provider-now\/model-now\./)
  assert.match(reason, /^ATTENTION: no project rule will be enforced/m)
  assert.equal(seedOf(setup, name).marker.rules, 'off')
})

test('the question names a model that was chosen after the last request, as DSH 0.4 gives it to the child', async (t) => {
  const setup = await makeRestore(t, { children: [1] })
  setup.root.session.requestHeader = () => ({ config: { provider: 'provider-old', model: 'model-old' } })
  setup.root.model = { current: () => ({ provider: 'provider-new', model: 'model-new' }) }
  setup.ctx.approval.enqueue(async () => {
    setup.root.model = { current: () => ({ provider: 'provider-other', model: 'model-new' }) }
    return 'allowed-once'
  })
  assert.equal((await setup.restore({ linkedIds: [localOf(2)] })).code, 'stale-preview')
  assert.match(setup.ctx.approval.requests.at(-1).reason, /will be sent to provider-new\/model-new\./)
})

test('a linked session that cannot be chosen says why, and not that an argument is wrong', async (t) => {
  const setup = await makeRestore(t, { children: [1], transcripts: (at) => {
    const made = family(at.project, 3, { childCwd: (n) => (n === 3 ? '/nowhere/known' : at.project) })
    made.root.reminder(reminderFor(localOf(2), uuidOf(9))).call('SendMessage', { to: localOf(8), message: 'x' })
    return [...made.all, child(uuidOf(9), localOf(2), { cwd: at.project, startMs: 1 })]
  } })
  const cases = { 2: ['ambiguous-link', /Import the original session again with `reimport`, and choose its transcript in `map`/], 3: ['cwd-unmapped', /give its directory in `cwds`/], 8: ['registry-only', /is not known, so it cannot be restored/] }
  for (const [n, [code, message]] of Object.entries(cases)) {
    const refused = await setup.restore({ linkedIds: [localOf(n)] })
    assert.deepEqual([refused.code, refused.child], [code, localOf(n)])
    assert.match(refused.message, message)
  }
})

test('the advice for a changed transcript leads to a restored child', async (t) => {
  const setup = await makeRestore(t, { children: [1] })
  writeFileSync(setup.files[1], readFileSync(setup.files[1], 'utf8').replace('start', 'STArt'))
  const { children: [{ status, message }] } = await setup.restore()
  assert.equal(status, 'failed:child-changed')
  assert.match(message, /confirm it with `reimport`, then restore it in the new Session/)
  assert.match(copyOf('child-changed').recovery, /`reimport`.*in the new Session/)
  assert.equal((await setup.import({ children: [localOf(1)] })).alreadyImported, true, 'without it nothing new is confirmed')
  const again = await setup.import({ children: [localOf(1)], reimport: true })
  assert.notEqual(again.sessionId, setup.imported.sessionId)
  const agent = await setup.open(again.sessionId)
  assert.deepEqual(statusOf(await setup.restore({}, { agent })), [[localOf(1), 'restored']])
})

test('a teammate with the marker of another transcript or another root is not the child', async (t) => {
  for (const change of [(marker) => marker.replace(uuidOf(1), uuidOf(7)), (marker) => marker.replace(uuidOf(0), uuidOf(7))]) {
    const setup = await makeRestore(t, { children: [1] })
    const { children: [{ session }] } = await setup.restore()
    const record = setup.subagents.records.get(session)
    record.events = JSON.parse(JSON.stringify(record.events), (key, value) => (key === 'text' && value.includes('claude-sessions-marker: ') ? change(value) : value))
    const agent = await setup.restart()
    assert.deepEqual(statusOf(await setup.restore({}, { agent })), [[localOf(1), 'failed:child-failed']])
  }
})

test('a child that DSH lists as a diagnostic row is found by its path', async (t) => {
  const setup = await makeRestore(t, { children: [1] })
  const { children: [{ session }] } = await setup.restore()
  setup.subagents.diagnostics.set(session, 'corrupt')
  assert.deepEqual(statusOf(await setup.restore()), [[localOf(1), 'already-restored']])
})

// ---- the directory of a child ----

test('a directory that the child chose in its first turn is not the confirmed one', async (t) => {
  const setup = await makeRestore(t, { children: [1] })
  const { children: [{ session }] } = await setup.restore()
  const record = setup.subagents.records.get(session)
  record.events.push({ type: DIRECTORY_EVENT, seq: record.events.length, time: 0, data: { cwd: setup.tree.nested } })
  const root = await setup.restart()
  await setup.message(nameOf(setup, 1), async (agent) => { assert.equal(continuation(agent).cwdLocal, setup.tree.project) }, root)
})

test('a subagent of a stored child gets the rules of the confirmed directory of that child', async (t) => {
  const args = { cwds: {} }
  const setup = await makeRestore(t, { children: [1], args, subagents: { maxDepth: 2 }, transcripts: (at) => {
    args.cwds[localOf(1)] = at.nested
    return treeOf(1)(at)
  } })
  await setup.restore()
  setup.subagents.registerProvider({ name: 'spawn', capabilities: {}, prepareContinuable: async () => ({}) })
  await setup.message(nameOf(setup, 1), async (parent) => {
    setup.subagents.turn = undefined
    await (await setup.subagents.startActivation({ provider: 'spawn', name: 'helper', label: 'l', prompt: [], parent, delivery: 'caller', signal: new AbortController().signal })).result
  })
  const root = await setup.restart()
  await setup.message(`${nameOf(setup, 1)}/helper`, async (agent) => {
    assert.deepEqual(ancestryOf(agent).map(({ session: { id } }) => id).length, 3)
    assert.ok(setup.tree.nested !== setup.tree.project)
    assert.deepEqual(governedBy(agent).sources.map(({ cwdLocal }) => cwdLocal), [setup.tree.project, setup.tree.nested])
  }, root)
})

// ---- changes while the files are read ----

const besideOf = (file, name) => join(file.replace(/\.jsonl$/, ''), name)
function writeTitle(file, title) {
  mkdirSync(besideOf(file, ''), { recursive: true })
  writeFileSync(besideOf(file, 'custom-title.json'), JSON.stringify({ customTitle: title }))
}
/** Add a line to a transcript without a change of what was there. */
function grow(file) {
  const last = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1))
  appendFileSync(file, `${JSON.stringify({ ...last, uuid: uuidOf(40), parentUuid: last.uuid })}\n`)
}
test('a file beside a confirmed transcript that changes while the restore reads it stops the restore', async (t) => {
  let isArmed = false
  const setup = await makeRestore(t, { children: [1], watchStore: (store) => ({ ...store, async readCustomTitle(ref) {
    const title = await store.readCustomTitle(ref)
    if (isArmed) writeTitle(setup.files[1], 'other')
    isArmed = false
    return title
  } }) })
  writeTitle(setup.files[1], 'shown')
  isArmed = true
  const { children: [row] } = await setup.restore()
  assert.equal(row.status, 'failed:child-changed')
  assert.match(row.message, /^A file beside the transcript .* Restore it again\.$/)
  assert.deepEqual(setup.subagents.activations, [])
  // The advice is true: the list of the import does not hold these files.
  assert.equal((await setup.restore()).children[0].status, 'restored')
})

/** Restore a linked session that is off the list; `act` runs when the first line is read after the answer. */
async function restoreUnlisted(t, act, { prepare = () => {} } = {}) {
  let isArmed = false
  const setup = await makeRestore(t, { children: [1], watchStore: (store) => ({ ...store, readLine: async (...args) => {
    if (isArmed) act(setup)
    isArmed = false
    return store.readLine(...args)
  } }) })
  prepare(setup)
  setup.ctx.approval.enqueue(() => { isArmed = true; return 'allowed-once' })
  const { children: [row] } = await setup.restore({ linkedIds: [localOf(2)] })
  assert.equal(isArmed, false)
  return { setup, row }
}

test('a change after the question about one linked session asks for another restore, not for another import', async (t) => {
  const changes = {
    'the root grew': ({ files }) => grow(files[0]),
    'the linked transcript grew': ({ files }) => grow(files[2]),
    'the linked transcript was replaced': ({ files }) => writeFileSync(files[2], `${readFileSync(files[2], 'utf8').replace('start', 'STArt')}`),
    'a title appeared': ({ files }) => writeTitle(files[2], 'other'),
  }
  for (const [what, act] of Object.entries(changes)) {
    const { setup, row } = await restoreUnlisted(t, act)
    assert.equal(row.status, 'failed:stale-preview', what)
    assert.match(row.message, /Restore it again/)
    assert.doesNotMatch(row.message, /reimport/)
    assert.deepEqual(setup.subagents.activations, [], what)
    setup.ctx.approval.enqueue('allowed-once')
    assert.equal((await setup.restore({ linkedIds: [localOf(2)] })).children[0].status, 'restored', `${what}: the advice is true`)
  }
})

test('a change while the question about one linked session is open asks for another restore too', async (t) => {
  const changes = {
    'the linked transcript grew': ({ files }) => grow(files[2]),
    'a title appeared': ({ files }) => writeTitle(files[2], 'other'),
    'another model': ({ root }) => { root.options = { provider: 'provider-z', model: 'model-z' } },
  }
  for (const [what, act] of Object.entries(changes)) {
    const setup = await makeRestore(t, { children: [1] })
    setup.ctx.approval.enqueue(() => { act(setup); return 'allowed-once' })
    const refused = await setup.restore({ linkedIds: [localOf(2)] })
    assert.equal(refused.code, 'stale-preview', what)
    assert.match(refused.message, /after you were asked.*Restore it again/)
    assert.doesNotMatch(refused.message, /Preview again|options you want/)
    assert.deepEqual(setup.subagents.activations, [], what)
    setup.ctx.approval.enqueue('allowed-once')
    assert.equal((await setup.restore({ linkedIds: [localOf(2)] })).children[0].status, 'restored', `${what}: the advice is true`)
  }
})

test('a folder that is another one only while an unlisted session is read stops its restore', async (t) => {
  let folder
  const swap = (from, to) => { renameSync(folder, `${folder}-${from}`); renameSync(`${folder}-${to}`, folder) }
  const { setup, row } = await restoreUnlisted(t, ({ ctx }) => {
    swap('own', 'other')
    const { prepare } = ctx.sessions
    ctx.sessions.prepare = (...args) => { swap('other', 'own'); return prepare(...args) }
  }, { prepare: ({ files }) => {
    folder = files[2].replace(/\.jsonl$/, '')
    writeTitle(files[2], 'shown')
    writeTitle(`${folder}-other.jsonl`, 'other')
  } })
  assert.deepEqual([row.status, setup.subagents.activations], ['failed:stale-preview', []])
})
