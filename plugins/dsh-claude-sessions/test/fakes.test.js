import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { visibleTools } from '../src/host.js'
import { validateModel } from '../src/model.js'
import { makeModel, MODEL_NAMES } from './fixtures/make-model.js'
import {
  createAgent,
  createApproval,
  createAttachments,
  createFakeCtx,
  createLedgerDir,
  createSeam,
  createSession,
  createSessionLookup,
  createSessionPersistence,
  createSessions,
  pluginSessions,
  createSystemPrompt,
  createWorkspaceRegistry,
  interpolatePrompt,
  openTurn,
  DIRECTORY_EVENT,
} from './fakes/dsh.js'

// ---------------------------------------------------------------------------
// Seed builders (a valid seed and a valid tool-carrying seed)
// ---------------------------------------------------------------------------

function buildEvents(specs) {
  let seq = 0
  return specs.map(([type, data, extra = {}]) => ({ type, seq: seq++, time: 1000 + seq, data, ...extra }))
}

const text = (t) => ({ type: 'text', text: t })

/** A minimal valid seed: one turn, one step, notice, title. */
function validEvents() {
  return buildEvents([
    ['turn/start', { turn: 1 }],
    ['step/start', { turn: 1, step: 1 }],
    ['system/message', { turn: 1, step: 1, message: { id: 'm-sys', role: 'system', content: [], source: { kind: 'system-prompt' } } }, { surfaceOp: 'append' }],
    ['user/message', { id: 'm-notice', role: 'user', content: [text('seed notice')], source: { kind: 'claude-sessions', form: 'notice', summary: 'notice' } }, { surfaceOp: 'append' }],
    ['step/end', { turn: 1, step: 1 }],
    ['turn/end', { turn: 1, reason: { kind: 'completed' } }],
    ['session/title', { title: 'Frozen session', messageSeqs: [], source: { kind: 'user' } }],
  ])
}

/** A valid seed that carries one balanced tool call round. */
function toolEvents() {
  return buildEvents([
    ['turn/start', { turn: 1 }],
    ['step/start', { turn: 1, step: 1 }],
    ['system/message', { turn: 1, step: 1, message: { id: 'm-sys', role: 'system', content: [], source: { kind: 'system-prompt' } } }, { surfaceOp: 'append' }],
    ['user/message', { id: 'm-user', role: 'user', content: [text('prompt')], source: { kind: 'claude-sessions', form: 'recall' } }, { surfaceOp: 'append' }],
    ['assistant/message', {
      turn: 1, step: 1, stream: [],
      message: { id: 'm-assistant', role: 'assistant', content: [text('doing it'), { type: 'tool-call', id: 'call-1', name: 'Read', arguments: '{}' }], source: { kind: 'model', provider: 'neutral', model: 'neutral' } },
    }, { surfaceOp: 'append' }],
    ['tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'Read', arguments: '{}' }],
    ['tool/result', { turn: 1, step: 1, message: { id: 'm-result', role: 'tool', toolCallId: 'call-1', source: { kind: 'tool', callId: 'call-1' }, content: [text('contents')] } }, { surfaceOp: 'append', sourceEventSeqs: [5] }],
    ['step/end', { turn: 1, step: 1 }],
    ['turn/end', { turn: 1, reason: { kind: 'completed' } }],
  ])
}

const prepare = (seed, id = 'claude-test', meta = { cwd: '/Users/example/work/demo-test', createdAt: 1000 }) =>
  pluginSessions().prepare(id, { seed, meta })

// ---------------------------------------------------------------------------
// sessions.prepare rejection tests
// ---------------------------------------------------------------------------

test('sessions.prepare accepts a valid seed', () => {
  const session = prepare(validEvents())
  assert.equal(session.id, 'claude-test')
  assert.equal(session.header.cwd, '/Users/example/work/demo-test')
  assert.equal(session.eventAt(0).type, 'turn/start')
  // DSH closes the seed of a detached Session with a marker of its own.
  assert.equal(session.snapshotEvents().length, validEvents().length + 1)
  assert.equal(session.snapshotEvents().at(-1).type, 'session/end-seed')
})

test('sessions.prepare accepts a balanced tool round', () => {
  assert.equal(prepare(toolEvents()).snapshotEvents().length, toolEvents().length + 1)
})

test('sessions.prepare rejects a gap in seq', () => {
  const events = structuredClone(validEvents())
  events[4].seq = 6
  assert.throws(() => prepare(events), /contiguous from 0/)
})

test('sessions.prepare rejects an open turn', () => {
  const events = validEvents().filter((event) => event.type !== 'turn/end')
  events.forEach((event, index) => { event.seq = index })
  assert.throws(() => prepare(events), /open turn/)
})

test('sessions.prepare rejects an orphan tool result', () => {
  // Insert a result for a call id that was never announced, after the balanced
  // round has closed call-1.
  const orphan = {
    type: 'tool/result', time: 1004,
    data: { turn: 1, step: 1, message: { id: 'm-ghost', role: 'tool', toolCallId: 'call-ghost', source: { kind: 'tool', callId: 'call-ghost' }, content: [text('x')] } },
    surfaceOp: 'append',
  }
  const events = [...toolEvents().slice(0, 7), orphan, ...toolEvents().slice(7)]
  events.forEach((event, index) => { event.seq = index })
  assert.throws(() => prepare(events), /orphan tool result/)
})

test('sessions.prepare rejects a duplicate call id', () => {
  const events = toolEvents()
  const assistant = events[4]
  assistant.data.message.content.push({ type: 'tool-call', id: 'call-1', name: 'Read', arguments: '{}' })
  assert.throws(() => prepare(events), /duplicate tool call id/)
})

test('sessions.prepare rejects undefined (lossless JSON)', () => {
  const events = structuredClone(validEvents())
  events[0].data.turn = undefined
  assert.throws(() => prepare(events), /losslessly JSON-serializable/)
})

test('sessions.prepare rejects -0, NaN and Infinity (lossless JSON)', () => {
  for (const bad of [-0, NaN, Infinity]) {
    const events = structuredClone(validEvents())
    events[0].time = bad
    assert.throws(() => prepare(events), undefined, `expected ${String(bad)} to be rejected`)
  }
})

test('sessions.prepare rejects an extra envelope key', () => {
  const events = structuredClone(validEvents())
  events[0].extra = true
  assert.throws(() => prepare(events), /invalid event envelope/)
})

test('sessions.prepare rejects an empty message id and a wrong role', () => {
  const emptyId = structuredClone(validEvents())
  emptyId[3].data.id = ''
  assert.throws(() => prepare(emptyId), /lacks an identified message/)

  const wrongRole = structuredClone(validEvents())
  wrongRole[3].data.role = 'assistant'
  assert.throws(() => prepare(wrongRole), /role/)
})

test('sessions.prepare rejects a surface event without a surfaceOp and a non-append surfaceOp', () => {
  const missing = structuredClone(validEvents())
  delete missing[3].surfaceOp
  assert.throws(() => prepare(missing), /surfaceOp/)

  const replacing = structuredClone(validEvents())
  replacing[3].surfaceOp = { op: 'replace', startSeq: 0, endSeq: 1 }
  assert.throws(() => prepare(replacing), /non-append surfaceOp/)
})

test('sessions.prepare rejects a non-absolute header cwd and a duplicate id', () => {
  assert.throws(() => prepare(validEvents(), 'claude-test', { cwd: 'relative/path', createdAt: 1000 }), /absolute path/)

  // `prepare` stores nothing; only an entered Session takes its id.
  const sessions = createSessions()
  const store = { enter: sessions.enter, prepare: pluginSessions(sessions).prepare }
  const options = { seed: validEvents(), meta: { cwd: '/Users/example/work/demo-test', createdAt: 1000 } }
  store.prepare('claude-test', options)
  const leave = store.enter(store.prepare('claude-test', options))
  assert.throws(() => store.prepare('claude-test', options), /already exists/)
  leave()
  assert.doesNotThrow(() => store.prepare('claude-test', options))
})

test('sessions.prepare copies the seed and leaves the caller its own events', () => {
  const events = validEvents()
  const session = prepare(events)
  events[0].data.turn = 7
  assert.equal(session.eventAt(0).data.turn, 1)
  assert.throws(() => { session.eventAt(0).data.turn = 9 }, TypeError)
})

test('sessions.prepare rejects surface metadata in the wrong place and bad source events', () => {
  const marked = validEvents()
  marked[0].surfaceOp = 'append'
  assert.throws(() => prepare(marked), /not surface-eligible/)
  for (const sources of [[], [5, 5], [6], [99], 'x']) {
    const events = toolEvents()
    events[6].sourceEventSeqs = sources
    assert.throws(() => prepare(events), /distinct earlier events/, JSON.stringify(sources))
  }
})

// ---------------------------------------------------------------------------
// Other fakes
// ---------------------------------------------------------------------------

test('sessionPersistence rejects duplicate ids and lists its sessions', async () => {
  const persistence = createSessionPersistence()
  const header = { version: 4, id: 'claude-x', createdAt: 0, isSeeded: false }
  const handle = await persistence.create(header)
  await handle.append([{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }])
  await handle.flush()
  await handle.close()

  await assert.rejects(() => persistence.create(header), /already exists/)
  assert.ok(await persistence.stat('claude-x'))
  assert.equal(await persistence.stat('missing'), undefined)
  assert.equal((await persistence.list()).length, 1)

  const readHandle = await persistence.open('claude-x', 'read')
  const { eventState, events } = await readHandle.read(0, 16)
  assert.deepEqual([eventState, events.length, Object.isFrozen(events[0].data)], ['shared-frozen', 1, true])
  assert.deepEqual(Object.keys(await persistence.stat('claude-x')).sort(), ['eventCount', 'header', 'revision'])
})

test('sessionPersistence handles refuse what DSH refuses', async () => {
  const persistence = createSessionPersistence()
  const header = { version: 4, id: 'claude-x', createdAt: 0, isSeeded: false }
  const event = (seq) => ({ type: 'turn/start', seq, time: 1, data: { turn: 1 } })
  await assert.rejects(() => persistence.create(header, { signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.equal(persistence.store.size, 0)
  const writer = await persistence.create(header)
  await assert.rejects(() => persistence.create(header), { name: 'SessionAlreadyExistsError' })
  await assert.rejects(() => persistence.open('claude-x', 'write'), { name: 'SessionAlreadyOwnedError' })
  await assert.rejects(() => persistence.open('missing', 'read'), { name: 'SessionPersistenceNotFoundError' })
  await assert.rejects(() => writer.append([event(1)]), /seq mismatch/)
  await assert.rejects(() => writer.append([{ ...event(0), data: undefined }]), TypeError)
  const reader = await persistence.open('claude-x', 'read')
  await assert.rejects(() => reader.append([event(0)]), { name: 'SessionReadOnlyError' })
  await writer.append([event(0)])
  await writer.close()
  await writer.close()
  await assert.rejects(() => writer.flush(), { name: 'SessionHandleClosedError' })
  assert.equal((await persistence.open('claude-x', 'write')).access, 'write')
})

test('workspaceRegistry takes existing directories and only their own Sessions', async () => {
  const persistence = createSessionPersistence()
  const registry = createWorkspaceRegistry({ persistence, isDirectory: (path) => path !== '/work/gone' })
  for (const [id, cwd] of [['s1', '/work/a'], ['s2', '/work/a'], ['s3', '/work/b']]) {
    await (await persistence.create({ version: 4, id, createdAt: 0, cwd, isSeeded: false })).close()
  }
  await assert.rejects(() => registry.create('work/a'), TypeError)
  await assert.rejects(() => registry.create('/work/gone'), { code: 'ENOENT' })
  const workspace = await registry.create('/work/a')
  assert.equal(await registry.create('/work/a'), workspace)
  for (const id of ['s1', 's2', 's1']) await workspace.attachSession(id)
  assert.deepEqual(workspace.sessionIds, ['s2', 's1'])
  await assert.rejects(() => workspace.attachSession('missing'), /unknown/)
  await assert.rejects(() => workspace.attachSession('s3'), /does not belong/)
  await workspace.insertSessionBefore('s1', 's2')
  assert.deepEqual(registry.list()[0].sessionIds, ['s1', 's2'])
})

test('attachments, seam and ledger dir are in-memory', async () => {
  const attachments = createAttachments()
  const ref = await attachments.saveImage({ data: Buffer.from('x'), mediaType: 'image/png', name: 'n.png' })
  assert.equal(ref.mediaType, 'image/png')
  assert.equal(attachments.saved.length, 1)
  assert.equal((await attachments.saveImage({ data: Buffer.from('x'), mediaType: 'image/png' })).attachmentId, ref.attachmentId)
  await assert.rejects(() => attachments.saveImage({ data: 'x', mediaType: 'image/png' }), { name: 'AttachmentError' })

  const seam = createSeam({ 'a.txt': 'hello' })
  assert.equal(seam.readFile('a.txt').toString(), 'hello')

  const ledger = createLedgerDir()
  ledger.write('ledger.json', '{}')
  assert.equal(ledger.read('ledger.json'), '{}')
  ledger.rename('ledger.json', 'ledger.json.corrupt')
  assert.ok(ledger.has('ledger.json.corrupt'))
})

test('approval service covers every DSH outcome and the never policy', async () => {
  const approval = createApproval()
  approval.enqueue('allowed-once', 'rejected', 'cancelled')
  const agent = createAgent({ session: openTurn(createSession('s', {}, [])) })
  for (const outcome of ['allowed-once', 'rejected', 'cancelled', 'unavailable']) assert.equal(await approval.request({ agent }), outcome)
  approval.setPolicy('never')
  assert.equal(await approval.request({ agent }), 'rejected')
  assert.equal(approval.requests.length, 5)
})

test('approval needs an open turn and gives cancelled for an aborted signal', async () => {
  const approval = createApproval()
  approval.enqueue('allowed-once', () => new Promise(() => {}))
  const ended = [{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }, { type: 'turn/end', seq: 1, time: 1, data: { turn: 1 } }]
  for (const events of [[], ended]) await assert.rejects(approval.request({ agent: createAgent({ session: createSession('s', {}, events) }) }), /outside an open turn/)
  assert.equal(approval.requests.length, 0)
  const agent = createAgent({ session: openTurn(createSession('s', {}, [])) })
  assert.equal(await approval.request({ agent, signal: AbortSignal.abort() }), 'cancelled')
  assert.equal(await approval.request({ agent }), 'allowed-once', 'an aborted request took no answer')
  const own = new AbortController()
  const open = approval.request({ agent, signal: own.signal })
  own.abort()
  assert.equal(await open, 'cancelled')
})

test('a prepended listener runs before those that were there', async () => {
  const ctx = createFakeCtx()
  const order = []
  ctx.on('e', () => { order.push('first') })
  const dispose = ctx.on('e', () => { order.push('front') }, { prepend: true })
  ctx.on('e', () => { order.push('last') }, { prepend: false })
  await ctx.serial('e')
  dispose()
  ctx.emit('e')
  assert.deepEqual(order, ['front', 'first', 'last', 'first', 'last'])
})

test('systemPrompt runs the DSH interpolation rule and honours interpolate:false', () => {
  const guide = createSystemPrompt()
  guide.section({ name: 'guide', text: 'Provider {{provider}} on {{model}}' })
  assert.equal(guide.render({ variables: { provider: 'neutral', model: 'neutral' } }), 'Provider neutral on neutral')
  assert.throws(() => guide.render({ variables: {} }), /unknown prompt variable/)

  // interpolate: false keeps template text verbatim, never throws.
  const literal = createSystemPrompt()
  literal.section({ name: 'guide', text: 'Keep {{x}}, {{ a }}, ${{ secrets.A }} and {{provider}} verbatim.', interpolate: false })
  assert.equal(literal.render({ variables: {} }), 'Keep {{x}}, {{ a }}, ${{ secrets.A }} and {{provider}} verbatim.')

  // A lone {{ without }} is literal prose; a malformed name throws.
  assert.equal(interpolatePrompt('A lone {{ brace stays.', {}, 'section', 't'), 'A lone {{ brace stays.')
  assert.throws(() => interpolatePrompt('Bad {{ a }} here', {}, 'section', 't'), /malformed prompt variable reference/)
})

test('fake ctx records registrations, guards and listeners', () => {
  const ctx = createFakeCtx()
  ctx.tools.register({ name: 'a' })
  ctx.tools.register({ name: 'b' })
  ctx.commands.register({ name: 'c' })
  ctx.systemPrompt.section({ name: 'guide', text: 'x' })
  ctx.tools.guard(() => {})

  let stopped = 0
  ctx.on('agent/turn-stopping', () => { stopped += 1 })
  ctx.emit('agent/turn-stopping', {})

  assert.equal(ctx.tools.registrations.length, 2)
  assert.equal(ctx.commands.registrations.length, 1)
  assert.equal(ctx.systemPrompt.sections.length, 1)
  assert.equal(ctx.tools.guards.length, 1)
  assert.equal(stopped, 1)
  assert.equal(ctx.get('approval'), ctx.approval)
})

const CHILD_SEED = [{ type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } }, { type: 'turn/end', seq: 1, time: 0, data: { turn: 1, reason: { kind: 'completed' } } }]
const PROVIDER = { name: 'claude-import', capabilities: { depthLimit: true }, prepareContinuable: async () => ({ seed: CHILD_SEED }) }

/** A root agent of a fake context, and a start with the fields DSH needs. */
function subagentSetup() {
  const ctx = createFakeCtx()
  const { subagents } = ctx
  const root = createAgent({ session: createSession('root', { version: 4, id: 'root', createdAt: 0, cwd: '/work/root', isSeeded: false }) })
  const signal = new AbortController().signal
  const start = (change = {}) => subagents.startActivation({
    provider: 'claude-import', name: 'child', label: 'l', cwd: '/work/child', prompt: [{ type: 'text', text: 'go' }], parent: root, delivery: 'caller', signal, ...change,
  })
  return { ctx, subagents, root, signal, start }
}

test('the subagents service refuses what DSH refuses', async () => {
  const { subagents, start } = subagentSetup()
  await assert.rejects(start(), { code: 'NO_PROVIDER' })
  const disposer = subagents.registerProvider(PROVIDER)
  assert.equal(subagents.getProvider('claude-import').name, 'claude-import')
  assert.throws(() => subagents.registerProvider({ name: 'claude-import', start: () => {} }), /already registered/)
  assert.throws(() => subagents.registerProvider({ name: 'noop' }), /start or prepareContinuable/)
  await assert.rejects(start({ prompt: undefined }), TypeError)
  await assert.rejects(start({ agentPreset: 'x' }), { code: 'UNSUPPORTED_CAPABILITY' })
  for (const name of ['lead', 'Child', '', 'a/b', 'x'.repeat(33)]) await assert.rejects(start({ name }), { code: 'INVALID_AGENT_NAME' }, name)
  await assert.rejects(start({ maxDepth: 0 }), { name: 'SubagentDepthError' })
  await assert.rejects(start({ signal: AbortSignal.abort() }), { name: 'AbortError' })
  await start()
  await assert.rejects(start(), { code: 'DUPLICATE_AGENT_NAME' })
  disposer()
  assert.equal(subagents.getProvider('claude-import'), undefined)
})

test('a started child takes a turn at once, unless a listener empties its step', async () => {
  const { ctx, subagents, start } = subagentSetup()
  subagents.registerProvider(PROVIDER)
  const order = []
  ctx.on('agent/created', async ({ source }) => { order.push(source) })
  subagents.turn = async () => { order.push('model') }
  const child = await start()
  assert.equal((await child.result).stopReason, 'completed')
  assert.deepEqual([order, subagents.modelCalls.length, subagents.notices.length], [['startup', 'model'], 1, 0])
  ctx.on('agent/pre-step', async () => ({ kind: 'enter', messages: [] }))
  const quiet = await start({ name: 'quiet', delivery: 'parent' })
  await quiet.result
  assert.deepEqual([subagents.modelCalls.length, subagents.notices.length], [1, 1], 'the notice is that of DSH')
  assert.deepEqual((await subagents.listDescendants('root')).map(({ name, depth }) => [name, depth]), [['child', 1], ['quiet', 1]])
})

test('a child has the header directory of its parent and keeps its own in an event', async () => {
  const { ctx, subagents, root, signal, start } = subagentSetup()
  subagents.registerProvider(PROVIDER)
  const seen = []
  ctx.on('agent/created', async ({ agent, source }) => { seen.push([source, agent]) })
  const { childId, result } = await start()
  await result
  const [[, first]] = seen
  assert.deepEqual([first.session.header.cwd, first.session.header.origin, first.session.header.parentSession], ['/work/root', 'subagent', 'root'])
  const own = first.session.snapshotEvents(first.session.inheritedEventCount)
  assert.equal(own.find(({ type }) => type === DIRECTORY_EVENT).data.cwd, '/work/child')
  await subagents.sendMessage(root, await subagents.resolveName(root, 'child'), [{ type: 'text', text: 'hi' }], { signal })
  await subagents.lastRun
  assert.deepEqual([seen.length, seen[1][0], seen[1][1] !== first, seen[1][1].session.id], [2, 'resume', true, childId])
  await assert.rejects(subagents.sendMessage(root, 'nobody', [], { signal }), { code: 'NOT_RESUMABLE' })
})

test('a restriction follows the rules of DSH', () => {
  const { tools } = createFakeCtx()
  for (const name of ['read', 'bash']) tools.register({ name })
  const agent = createAgent({ tools })
  const names = () => visibleTools(tools, agent).map(({ name }) => name)
  assert.throws(() => agent.ctx.tools.restrict({}), /no-op/)
  assert.throws(() => agent.ctx.tools.restrict({ allow: ['read', 'nothing'] }), /unknown/)
  assert.throws(() => agent.ctx.tools.restrict({ allow: ['run_code'] }), /reserved/)
  assert.deepEqual([names(), agent.restrictions], [['read', 'bash'], []])
  tools.registerFor(agent, { name: 'own' })
  agent.ctx.tools.restrict({ allow: ['read'] })
  assert.deepEqual(names(), ['read', 'own'], 'a tool of the agent itself stays')
  agent.ctx.tools.restrict({ allow: [] })
  assert.deepEqual([names(), tools.get('read', agent), tools.get('read')?.name], [['own'], undefined, 'read'])
})

test('agent exposes session events, a settable marker and steer', () => {
  const session = createSession('s1', { version: 4, id: 's1', createdAt: 0, isSeeded: false }, [{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }])
  const agent = createAgent({ session, marker: 'marker-1' })
  assert.equal(agent.marker, 'marker-1')
  agent.marker = 'marker-2'
  assert.equal(agent.marker, 'marker-2')

  assert.equal(agent.session.eventAt(0).type, 'turn/start')
  assert.equal(agent.session.snapshotEvents().length, 1)
  assert.equal(agent.session.eventAt(9), undefined)

  agent.steer({ id: 'm', role: 'user', content: [], source: { kind: 'system-prompt' } })
  agent.ctx.tools.restrict({ allow: ['Read'] })
  agent.ctx.skills.register({ name: 'skill', description: 'd', content: 'c', source: 'x' })
  assert.throws(() => agent.ctx.skills.register('skill', () => {}))
  assert.equal(agent.steerLog.length, 1)
  assert.equal(agent.restrictions.length, 1)
  assert.deepEqual(agent.skills.map(({ name }) => name), ['skill'])
})

test('session lookup walks the parentSession chain and stops at a cycle', () => {
  const leaf = createSession('leaf', { version: 4, id: 'leaf', createdAt: 0, isSeeded: false }, [])
  const mid = createSession('mid', { version: 4, id: 'mid', createdAt: 0, isSeeded: false, parentSession: 'leaf' }, [])
  const root = createSession('root', { version: 4, id: 'root', createdAt: 0, isSeeded: false, parentSession: 'mid' }, [])
  const lookup = createSessionLookup([root, mid, leaf])
  assert.deepEqual(lookup.parentChain(root).map((session) => session.id), ['root', 'mid', 'leaf'])

  const cycle = createSession('cycle', { version: 4, id: 'cycle', createdAt: 0, isSeeded: false, parentSession: 'cycle' }, [])
  assert.deepEqual(createSessionLookup([cycle]).parentChain(cycle).map((session) => session.id), ['cycle'])
})

// ---------------------------------------------------------------------------
// Frozen models
// ---------------------------------------------------------------------------

test('every frozen model validates and make-model reproduces it byte-for-byte', () => {
  for (const name of MODEL_NAMES) {
    const built = JSON.parse(JSON.stringify(makeModel(name)))
    assert.equal(validateModel(built).ok, true, `${name} should validate`)
    const onDisk = readFileSync(new URL(`./fixtures/models/${name}.json`, import.meta.url), 'utf8')
    assert.equal(`${JSON.stringify(built, null, 2)}\n`, onDisk, `${name} should match the committed fixture`)
  }
})
