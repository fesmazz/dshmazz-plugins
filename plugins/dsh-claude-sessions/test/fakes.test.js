import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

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
  createSubagents,
  createSystemPrompt,
  createWorkspaceRegistry,
  interpolatePrompt,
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
  createSessions().prepare(id, { seed, meta })

// ---------------------------------------------------------------------------
// sessions.prepare rejection tests
// ---------------------------------------------------------------------------

test('sessions.prepare accepts a valid seed', () => {
  const session = prepare(validEvents())
  assert.equal(session.id, 'claude-test')
  assert.equal(session.header.cwd, '/Users/example/work/demo-test')
  assert.equal(session.eventAt(0).type, 'turn/start')
  assert.equal(session.snapshotEvents().length, validEvents().length)
})

test('sessions.prepare accepts a balanced tool round', () => {
  assert.equal(prepare(toolEvents()).snapshotEvents().length, toolEvents().length)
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

  const store = createSessions()
  store.prepare('claude-test', { seed: validEvents(), meta: { cwd: '/Users/example/work/demo-test', createdAt: 1000 } })
  assert.throws(() => store.prepare('claude-test', { seed: validEvents(), meta: { cwd: '/Users/example/work/demo-test', createdAt: 1000 } }), /already exists/)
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
  assert.equal((await readHandle.read()).length, 1)
})

test('workspaceRegistry, attachments, seam and ledger dir are in-memory', async () => {
  const registry = createWorkspaceRegistry()
  const workspace = registry.create('/Users/example/work/demo')
  workspace.attachSession('s1')
  assert.equal(registry.create('/Users/example/work/demo'), workspace)
  assert.deepEqual(workspace.members, ['s1'])

  const attachments = createAttachments()
  const ref = await attachments.saveImage({ data: Buffer.from('x'), mediaType: 'image/png', name: 'n.png' })
  assert.equal(ref.mediaType, 'image/png')
  assert.equal(attachments.saved.length, 1)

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
  assert.equal(await approval.request({}), 'allowed-once')
  assert.equal(await approval.request({}), 'rejected')
  assert.equal(await approval.request({}), 'cancelled')
  assert.equal(await approval.request({}), 'unavailable')
  approval.setPolicy('never')
  assert.equal(await approval.request({}), 'rejected')
  assert.equal(approval.requests.length, 5)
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

test('subagents service records provider, activation, message and restriction', async () => {
  const subagents = createSubagents()
  const disposer = subagents.registerProvider({ name: 'claude-import', prepareContinuable: () => ({}) })
  assert.equal(subagents.getProvider('claude-import').name, 'claude-import')
  assert.throws(() => subagents.registerProvider({ name: 'claude-import', start: () => {} }), /already registered/)
  assert.throws(() => subagents.registerProvider({ name: 'noop' }), /start or prepareContinuable/)

  const child = await subagents.startActivation({ provider: 'claude-import', name: 'child', cwd: '/Users/example/work/demo' })
  subagents.setChildMarker('child', 'marker-1')
  assert.equal(child.marker, 'marker-1')
  assert.equal((await subagents.listDescendants('root')).length, 1)

  await subagents.sendMessage('root', 'child', 'hello')
  subagents.restrict({ allow: ['Read'] })
  assert.equal(subagents.messages.length, 1)
  assert.equal(subagents.restrictions.length, 1)

  disposer()
  assert.equal(subagents.getProvider('claude-import'), undefined)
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
  agent.ctx.skills.register('skill', () => {})
  assert.equal(agent.steerLog.length, 1)
  assert.equal(agent.restrictions.length, 1)
  assert.equal(agent.skills.length, 1)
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
