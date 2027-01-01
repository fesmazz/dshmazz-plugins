import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SEED_EVENT_TYPES, validateSeed } from '../src/seed.js'
import { getCode } from '../src/codes.js'
import { createSessions } from './fakes/dsh.js'

// The plugin's own gate before a write (session-import 4.3 step 4): it accepts a
// well-formed seed and names the broken rule for every mutation.

const text = (value) => ({ type: 'text', text: value })
const user = (id, form, extra = {}) => ({ id, role: 'user', content: [text('hello')], source: { kind: 'claude-sessions', form, ...extra } })
const place = { turn: 1, step: 1 }

/** One turn with one answered call, and the title. */
function makeSeed() {
  const call = { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"file_path":"a"}' }
  const list = [
    ['turn/start', { turn: 1 }],
    ['step/start', { ...place }],
    ['system/message', { ...place, message: { id: 'm-1', role: 'system', content: [], source: { kind: 'system-prompt' } } }],
    ['user/message', user('m-2', 'notice', { summary: 'Imported' })],
    ['user/message', user('m-3', 'recall')],
    ['assistant/message', { ...place, message: { id: 'm-4', role: 'assistant', content: [text('ok'), call], source: { kind: 'model', provider: 'p', model: 'm' } }, stream: [] }],
    ['tool/call', { ...place, callId: 'call-1', name: 'read', arguments: call.arguments }],
    ['tool/result', { ...place, message: { id: 'm-5', role: 'tool', toolCallId: 'call-1', source: { kind: 'tool', callId: 'call-1' }, isError: false, content: [text('body')] } }],
    ['step/end', { ...place }],
    ['turn/end', { turn: 1, reason: { kind: 'completed' } }],
    ['session/title', { title: 'A title', messageSeqs: [], source: { kind: 'user' } }],
  ]
  const surface = new Set(['system/message', 'user/message', 'assistant/message', 'tool/result'])
  const events = list.map(([type, data], seq) => ({ type, seq, time: 1000 + seq, data, ...(surface.has(type) ? { surfaceOp: 'append' } : {}) }))
  events[7].sourceEventSeqs = [6]
  return { header: { version: 4, id: 'claude-demo', createdAt: 1000, cwd: '/work/demo', isSeeded: false }, events }
}

/** Remove the events at `positions` and renumber the rest. */
function without(events, ...positions) {
  const kept = events.filter((_, index) => !positions.includes(index))
  const seqs = new Map(kept.map((event, index) => [event.seq, index]))
  return kept.map((event, seq) => ({ ...event, seq, ...(event.sourceEventSeqs ? { sourceEventSeqs: event.sourceEventSeqs.map((s) => seqs.get(s) ?? 0) } : {}) }))
}

function assertRejected(name, { events, header }, rule, index) {
  const result = validateSeed(events, header)
  assert.equal(result.ok, false, name)
  assert.deepEqual([result.code, result.rule], ['invalid-input', rule], name)
  if (index !== undefined) assert.equal(result.index, index, name)
}

/** Apply `change` to a fresh seed and expect the rule. */
function rejects(name, change, rule, index) {
  const seed = makeSeed()
  assertRejected(name, { ...seed, ...change(seed) }, rule, index)
}

test('a well-formed seed passes, also in the fake DSH', () => {
  const { header, events } = makeSeed()
  assert.deepEqual(validateSeed(events, header), { ok: true, value: true })
  assert.doesNotThrow(() => createSessions().prepare(header.id, { seed: events, meta: { cwd: header.cwd, createdAt: header.createdAt } }))
  assert.equal(getCode('invalid-input')?.kind, 'error')
})

test('the event types are the ten of a plain conversation', () => {
  assert.equal(new Set(SEED_EVENT_TYPES).size, 10)
  for (const type of ['approval/decided', 'approval/policy', 'permission/preset', 'sandbox/mode', 'model/selection', 'hook/invoked', 'agent/inbox/spliced', 'x']) {
    rejects(type, ({ events }) => { events[4].type = type }, 'event-type', 4)
  }
  rejects('an inherited name', ({ events }) => { events[4].type = 'constructor' }, 'event-type', 4)
})

test('the envelope is closed and the sequence has no gap', () => {
  rejects('ignorable', ({ events }) => { events[0].ignorable = true }, 'envelope', 0)
  rejects('extra key', ({ events }) => { events[1].note = 1 }, 'envelope', 1)
  rejects('not an object', ({ events }) => { events[1] = null }, 'envelope', 1)
  rejects('no data', ({ events }) => { events[1].data = null }, 'envelope', 1)
  rejects('gap', ({ events }) => { events[3].seq = 4 }, 'seq', 3)
  rejects('repeated seq', ({ events }) => { events[3].seq = 2 }, 'seq', 3)
})

test('times are safe integers that never decrease', () => {
  for (const time of [999, -1, 1.5, '1000', undefined, 2 ** 60]) {
    const rule = time === undefined ? 'json' : 'time'
    rejects(String(time), ({ events }) => { events[2].time = time }, rule, 2)
  }
})

test('values that JSON would change are refused', () => {
  const cyclic = {}
  cyclic.self = cyclic
  for (const value of [undefined, -0, NaN, Infinity, 1n, new Date(0), new Map(), () => 1, Symbol('x'), cyclic, [undefined], new Array(2), Object.create({ a: 1 })]) {
    rejects(typeof value, ({ events }) => { events[3].data.source.summary = value }, 'json', 3)
  }
})

test('turns and steps are numbered, nested and closed', () => {
  rejects('open turn', ({ events }) => ({ events: without(events, 9, 10) }), 'turn', 9)
  rejects('open step', ({ events }) => ({ events: without(events, 8) }), 'turn', 8)
  rejects('turn number', ({ events }) => { events[0].data.turn = 2 }, 'turn', 0)
  rejects('step number', ({ events }) => { events[1].data.step = 2 }, 'step', 1)
  rejects('no step', ({ events }) => ({ events: without(events, 1) }), 'step', 1)
  rejects('wrong place', ({ events }) => { events[5].data.step = 2 }, 'step', 5)
  rejects('other reason', ({ events }) => { events[9].data.reason = { kind: 'aborted' } }, 'event-data', 9)
  rejects('second assistant message', ({ events }) => {
    const extra = structuredClone(events[5])
    extra.data.message = { ...extra.data.message, id: 'm-9', content: [text('again')] }
    return { events: [...events.slice(0, 8), extra, ...events.slice(8)].map((event, seq) => ({ ...event, seq, time: 1000 + seq })) }
  }, 'step', 8)
  assertRejected('empty', { ...makeSeed(), events: [] }, 'turn', 0)
  assertRejected('no list', { ...makeSeed(), events: undefined }, 'turn', 0)
})

test('every call has exactly one later result', () => {
  rejects('no result', ({ events }) => ({ events: without(events, 7) }), 'call-unanswered', 7)
  rejects('announced only', ({ events }) => ({ events: without(events, 6, 7) }), 'call-unanswered', 6)
  rejects('orphan result', ({ events }) => { events[7].data.message.toolCallId = events[7].data.message.source.callId = 'call-9' }, 'result-orphan', 7)
  rejects('result before the call', ({ events }) => ({ events: without(events, 6) }), 'result-orphan', 6)
  rejects('unannounced call', ({ events }) => { events[6].data.callId = 'call-9' }, 'call-id', 6)
  rejects('duplicate call id', ({ events }) => { events[5].data.message.content.push({ ...events[5].data.message.content[1] }) }, 'call-id', 5)
  rejects('other arguments', ({ events }) => { events[6].data.arguments = '{}' }, 'call-mismatch', 6)
  rejects('other name', ({ events }) => { events[6].data.name = 'bash' }, 'call-mismatch', 6)
  rejects('wrong source seq', ({ events }) => { events[7].sourceEventSeqs = [5] }, 'surface', 7)
  rejects('user message before the result', ({ events }) => {
    const [call, result] = [events[6], events[7]]
    const between = { ...structuredClone(events[4]), data: user('m-9', 'recall') }
    return { events: [...events.slice(0, 6), call, between, result, ...events.slice(8)].map((event, seq) => ({ ...event, seq, time: 1000 + seq })) }
  }, 'call-unanswered', 7)
})

test('messages keep their role, id, source and block types', () => {
  rejects('wrong role', ({ events }) => { events[3].data.role = 'assistant' }, 'message-role', 3)
  rejects('empty id', ({ events }) => { events[3].data.id = '' }, 'message-id', 3)
  rejects('repeated id', ({ events }) => { events[4].data.id = 'm-2' }, 'message-id', 4)
  rejects('no content', ({ events }) => { events[4].data.content = [] }, 'message-content', 4)
  rejects('text in the head', ({ events }) => { events[2].data.message.content = [text('x')] }, 'message-content', 2)
  rejects('a call in a user message', ({ events }) => { events[4].data.content = [events[5].data.message.content[1]] }, 'message-content', 4)
  rejects('an unknown block', ({ events }) => { events[4].data.content = [{ type: 'tool-addition', toolName: 'bash' }] }, 'message-content', 4)
  rejects('a null block', ({ events }) => { events[4].data.content = [null] }, 'message-content', 4)
  rejects('an extra message key', ({ events }) => { events[4].data.authority = 'user' }, 'message-shape', 4)
  rejects('isError as text', ({ events }) => { events[7].data.message.isError = 'no' }, 'message-shape', 7)
  rejects('a stored stream', ({ events }) => { events[5].data.stream = [{}] }, 'event-data', 5)
})

test('no message can pose as the current user', () => {
  const sources = [
    { kind: 'user' }, { kind: 'agent-message', form: 'relay' }, { kind: 'claude-sessions' }, { kind: 'claude-sessions', form: 'instructions' },
    { kind: 'claude-sessions', form: 'notice' }, { kind: 'claude-sessions', form: 'notice', summary: 'x'.repeat(121) }, { kind: 'claude-sessions', form: 'recall', approved: true },
  ]
  for (const source of sources) rejects(JSON.stringify(source).slice(0, 60), ({ events }) => { events[4].data.source = source }, 'message-source', 4)
})

test('the empty system head comes first and once', () => {
  rejects('missing', ({ events }) => ({ events: without(events, 2) }), 'system-head', 2)
  rejects('twice', ({ events }) => {
    const second = structuredClone(events[2])
    second.data.message.id = 'm-9'
    return { events: [...events.slice(0, 3), second, ...events.slice(3)].map((event, seq) => ({ ...event, seq, time: 1000 + seq })) }
  }, 'system-head', 3)
})

test('the surface marker is on messages only', () => {
  rejects('missing', ({ events }) => { delete events[3].surfaceOp }, 'surface', 3)
  rejects('replace', ({ events }) => { events[3].surfaceOp = { op: 'replace', startSeq: 2, endSeq: 2 } }, 'surface', 3)
  rejects('on a boundary', ({ events }) => { events[0].surfaceOp = 'append' }, 'surface', 0)
  rejects('sources on a prompt', ({ events }) => { events[3].sourceEventSeqs = [2] }, 'surface', 3)
})

test('the title is one bounded line between turns', () => {
  for (const title of ['', 'x'.repeat(81), '\u00e9'.repeat(41)]) rejects(title.slice(0, 5), ({ events }) => { events[10].data.title = title }, 'title', 10)
  rejects('inside a turn', ({ events }) => ({ events: [...events.slice(0, 9), events[10], events[9]].map((event, seq) => ({ ...event, seq, time: 1000 + seq })) }), 'title', 9)
  rejects('twice', ({ events }) => { events.push({ ...structuredClone(events[10]), seq: 11 }) }, 'title', 11)
})

test('the header holds the standard fields only', () => {
  const changes = [
    { agentPreset: 'x' }, { parentSession: 'x' }, { origin: 'subagent' }, { sandbox: 'off' }, { version: 3 }, { version: 5 }, { isSeeded: true },
    { id: '../x' }, { id: 'A' }, { id: 'a'.repeat(65) }, { cwd: 'work' }, { cwd: '/a\0' }, { cwd: undefined }, { createdAt: 999 }, { createdAt: -1 },
  ]
  for (const change of changes) rejects(JSON.stringify(change), ({ header }) => ({ header: { ...header, ...change } }), 'header', -1)
  for (const header of [null, undefined, [], {}]) rejects('header', () => ({ header }), 'header', -1)
})

test('a failure names the rule and no content', () => {
  const { events, header } = makeSeed()
  events[4].data.source = { kind: 'user', secret: 'SENTINEL' }
  assert.ok(!JSON.stringify(validateSeed(events, header)).includes('SENTINEL'))
})
