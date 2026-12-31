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
