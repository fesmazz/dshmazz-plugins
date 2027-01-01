import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeText, sanitizeInput } from '../src/normalize.js'
import { runLines } from './fixtures/golden-harness.js'
import './helpers/umask.js'

// AC-15 (threat model T-16): the sanitizing walk over decoded values. The
// prototype is frozen for the whole module so any attempted pollution writes
// through `__proto__`/`constructor`/`prototype` would throw, not silently pass.

Object.freeze(Object.prototype)

test('sanitizeText removes NUL, normalizes CRLF and repairs lone surrogates', () => {
  assert.equal(sanitizeText('a\u0000b'), 'ab')
  assert.equal(sanitizeText('a\r\nb'), 'a\nb')
  assert.equal(sanitizeText('a\rb'), 'a\nb')
  assert.equal(sanitizeText('a\uD800b'), 'a\uFFFDb') // lone high surrogate
  assert.equal(sanitizeText('a\uDC00b'), 'a\uFFFDb') // lone low surrogate
  assert.equal(sanitizeText('a\uD83D\uDE00b'), 'a\uD83D\uDE00b') // valid pair kept
  assert.equal(sanitizeText(42), '')
})

test('sanitizeInput normalizes -0 and non-finite numbers and skips pollution keys', () => {
  const warnings = new Map()
  const input = JSON.parse('{"__proto__":{"polluted":"yes"},"constructor":{"polluted":"yes"},"prototype":{"x":1},"value":1,"zero":-0,"inf":1e999}')
  const out = sanitizeInput(input, warnings)
  assert.deepEqual(out, { value: 1, zero: 0, inf: null })
  assert.equal(warnings.get('number-normalized'), 1)
  assert.equal(({}).polluted, undefined)
  assert.equal(Object.prototype.polluted, undefined)
})

test('sanitizeInput catches the escaped __proto__ spelling after JSON.parse', () => {
  const warnings = new Map()
  const input = JSON.parse('{"\\u005f\\u005fproto\\u005f\\u005f":{"polluted":"yes"},"a":1}')
  assert.deepEqual(sanitizeInput(input, warnings), { a: 1 })
  assert.equal(({}).polluted, undefined)
})

test('sanitizeInput caps depth and node count with input-too-large', () => {
  const warnings = new Map()
  const deep = JSON.parse(`{"a":${'{"a":'.repeat(100)}${'{}'}${'}'.repeat(100)}}`)
  assert.deepEqual(sanitizeInput(deep, warnings), {})
  assert.equal(warnings.get('input-too-large'), 1)

  const wide = new Array(20000).fill(0)
  assert.deepEqual(sanitizeInput(wide, new Map()), {})
})

test('a hostile tool input through buildModel stays unpolluted (AC-15)', async () => {
  const id = (hex) => `${hex.repeat(8)}-${hex.repeat(4)}-${hex.repeat(4)}-${hex.repeat(4)}-${hex.repeat(12)}`
  const rawInput = JSON.parse('{"__proto__":{"polluted":"yes"},"constructor":{"polluted":"yes"},"value":1}')
  const lines = [
    { type: 'user', uuid: id('1'), parentUuid: null, isMeta: false, isSidechain: false, isCompactSummary: false, timestamp: '2026-01-01T00:00:00.000Z', cwd: '/Users/example/work/demo', version: '2.1.353', origin: { kind: 'human' }, turnOrigin: 'human', promptSource: 'sdk', message: { role: 'user', content: 'do it' } },
    { type: 'assistant', uuid: id('2'), parentUuid: id('1'), isSidechain: false, isApiErrorMessage: false, apiBlockIndex: 0, timestamp: '2026-01-01T00:00:00.001Z', cwd: '/Users/example/work/demo', version: '2.1.353', message: { role: 'assistant', id: id('3'), model: 'neutral-model', content: [{ type: 'tool_use', id: id('4'), name: 'Bash', input: rawInput }] } },
  ]
  const result = await runLines(lines)
  assert.equal(result.ok, true)
  const toolUse = result.value.entries.find((e) => e.kind === 'assistant').blocks.find((b) => b.type === 'tool_use')
  assert.deepEqual(toolUse.input, { value: 1 })
  assert.equal(({}).polluted, undefined)
})

// One odd line must not make a whole session unreadable: it is cleaned or left out, and counted.

const base = { isMeta: false, isSidechain: false, isCompactSummary: false, timestamp: '2026-01-01T00:00:00.000Z', cwd: '/Users/example/work/demo', version: '2.1.353' }
const prompt = (uuid, parentUuid) => ({ ...base, type: 'user', uuid, parentUuid, origin: { kind: 'human' }, turnOrigin: 'human', promptSource: 'sdk', message: { role: 'user', content: 'go' } })
const answer = (uuid, parentUuid, message = {}) => ({ ...base, type: 'assistant', uuid, parentUuid, isApiErrorMessage: false, apiBlockIndex: 0, message: { role: 'assistant', id: `m-${uuid}`, model: 'neutral-model', content: [{ type: 'text', text: 'hi' }], ...message } })
const call = (id, input = {}) => ({ type: 'tool_use', ...(id !== undefined && { id }), name: 'Bash', input })
const resultLine = (uuid, parentUuid, id) => ({ ...base, type: 'user', uuid, parentUuid, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] } })

async function modelOf(lines) {
  const result = await runLines(lines)
  assert.equal(result.ok, true, result.message)
  const { entries, source, diagnostics } = result.value
  return { entries, source, badIds: source.linesSkipped['bad-id'], warnings: Object.fromEntries(diagnostics.warnings.map(({ code, count }) => [code, count])) }
}

test('a message id that is also the uuid of another line gives two entries with ids of their own', async () => {
  for (const id of ['u1', 'u2']) {
    const { entries, badIds } = await modelOf([prompt('u1', null), answer('a1', 'u1', { id }), prompt('u2', 'a1')])
    assert.deepEqual(entries.map(({ kind }) => kind), ['user', 'assistant', 'user'])
    assert.equal(new Set(entries.map((entry) => entry.id)).size, 3)
    assert.equal(badIds, 1)
  }
})

test('half a character or a NUL in a message id is cleaned, and two such ids stay two messages', async () => {
  const { entries, badIds } = await modelOf([prompt('u1', null), answer('a1', 'u1', { id: 'm\ud800' }), answer('a2', 'a1', { id: 'm\ud801' }), answer('a3', 'a2', { id: '\u0000' })])
  assert.deepEqual(entries.map(({ id }) => id), ['u1', 'm\ufffd', 'm\ufffd#2', 'a3'])
  assert.equal(badIds, 4)
})

test('a call without an id is left out and counted, and the rest of its message stays', async () => {
  for (const id of [undefined, null, 7, '', '\u0000']) {
    const content = [{ type: 'text', text: 'first' }, call(id), call('c1')]
    const { entries, badIds } = await modelOf([prompt('u1', null), answer('a1', 'u1', { content }), resultLine('r1', 'a1', 'c1')])
    assert.deepEqual(entries[1].blocks.map(({ type, callId }) => [type, callId]), [['text', undefined], ['tool_use', 'c1']])
    assert.deepEqual([entries[2].callId, entries[2].synthetic, badIds], ['c1', false, 1])
  }
})

test('a call id with a NUL still finds its result', async () => {
  const { entries } = await modelOf([prompt('u1', null), answer('a1', 'u1', { content: [call('c\u00001')] }), resultLine('r1', 'a1', 'c\u00001')])
  assert.deepEqual([entries[1].blocks[0].callId, entries[2].callId, entries[2].synthetic], ['c1', 'c1', false])
})

test('a recorded call id that looks like a renamed one does not collide', async () => {
  const ids = ['x', 'x#2', 'x', 'x#2', 'x']
  const lines = [prompt('u1', null), ...ids.map((id, n) => answer(`a${n + 1}`, n === 0 ? 'u1' : `a${n}`, { content: [call(id)] }))]
  const { entries, warnings } = await modelOf(lines)
  const made = entries.filter(({ kind }) => kind === 'assistant').map(({ blocks }) => blocks[0].callId)
  assert.equal(new Set(made).size, 5)
  assert.equal(warnings['duplicate-call-id'], 3)
})

test('a fraction or a huge number in a tool input keeps its value as text', async () => {
  const input = JSON.parse('{"timeout":1.5,"list":[0.25,3],"huge":1e300,"zero":-0}')
  const { entries, warnings } = await modelOf([prompt('u1', null), answer('a1', 'u1', { content: [call('c1', input)] })])
  assert.deepEqual(entries[1].blocks[0].input, { timeout: '1.5', list: ['0.25', 3], huge: '1e+300', zero: 0 })
  assert.equal(warnings['number-normalized'], 3)
})

test('a NUL in the model, the version, an image type, an attachment type or a compaction trigger is cleaned', async () => {
  const withImage = { ...prompt('u1', 's'), version: '2\u0000', message: { role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image', source: { type: 'base64', media_type: 'image/\u0000png', data: '' } }] } }
  const { entries, source, warnings } = await modelOf([
    { ...base, type: 'system', subtype: 'compact_boundary', uuid: 'b', parentUuid: null, compactMetadata: { trigger: 'man\u0000ual' } },
    { ...prompt('s', null), isCompactSummary: true },
    withImage,
    { ...base, type: 'attachment', uuid: 't', parentUuid: 'u1', attachment: { type: 'a\u0000b' } },
    answer('a1', 't', { model: 'neutral\u0000' }),
  ])
  assert.equal(entries.at(-1).model, 'neutral')
  assert.equal(entries[1].blocks[1].mediaType, 'image/png')
  assert.ok(source.clientVersions.includes('2'))
  assert.equal(warnings['attachment-dropped:ab'], 1)
})
