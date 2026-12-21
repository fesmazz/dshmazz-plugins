import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  KNOWN_TYPES, TYPE_PATTERN, TYPE_MAX_LENGTH, FORBIDDEN_TYPES, ID_PATTERN, UUID_PATTERN,
  sanitizeType, sanitizeId, isUuid, classifyUser, parseCompactMetadata,
} from '../src/format.js'
import { TYPE_NAMES } from './fixtures/make-transcript.js'

// The 29 observed type names -> treatment (transcript-format 1.3), frozen here
// as the contract so a drift in `KNOWN_TYPES` or the generator fails the test.
const EXPECTED_TREATMENTS = {
  user: 'conversation', assistant: 'conversation', system: 'conversation',
  'custom-title': 'metadata', 'agent-name': 'metadata', 'last-prompt': 'metadata',
  relocated: 'metadata', mode: 'metadata', 'permission-mode': 'metadata',
  'continued-in': 'link', 'derived-from': 'link',
  attachment: 'drop', 'queue-operation': 'drop', 'api-request': 'drop',
  'api-request-shape': 'drop', 'api-request-blob': 'drop', 'api-request-route': 'drop',
  'file-history-snapshot': 'drop', 'file-history-delta': 'drop', 'tools-used': 'drop',
  'cost-state': 'drop', 'call-started': 'drop', 'bridge-session': 'drop',
  'atis-latch': 'drop', 'artifact-comment-monitor': 'drop', 'artifact-autoreact-ledger': 'drop',
  'frame-link': 'drop', 'data-flow-incomplete': 'drop', 'data-flow-records': 'drop',
}

test('KNOWN_TYPES holds exactly the 29 observed names with their treatments', () => {
  assert.deepEqual(Object.keys(KNOWN_TYPES).sort(), Object.keys(EXPECTED_TREATMENTS).sort())
  assert.deepEqual(Object.keys(KNOWN_TYPES).sort(), [...TYPE_NAMES].sort())
  for (const [name, entry] of Object.entries(KNOWN_TYPES)) {
    assert.equal(entry.treatment, EXPECTED_TREATMENTS[name], `treatment of "${name}"`)
    assert.ok(Array.isArray(entry.keys), `keys of "${name}" is not an array`)
    assert.ok(entry.keys.every((k) => typeof k === 'string'), `keys of "${name}" must be strings`)
  }
  assert.equal(Object.keys(KNOWN_TYPES).length, 29)
})

test('format.js imports no module and performs no I/O (criterion 1)', () => {
  const src = readFileSync(fileURLToPath(new URL('../src/format.js', import.meta.url)), 'utf8')
  assert.ok(!/^\s*import\s/m.test(src), 'format.js has an import statement')
  assert.ok(!/\brequire\s*\(/.test(src), 'format.js calls require()')
  assert.ok(!/(process\.getBuiltinModule|process\.binding|module\.createRequire|process\.dlopen)/.test(src))
  assert.ok(!/(node:fs|node:path|node:os|node:crypto|node:child_process)/.test(src), 'format.js imports a node builtin')
})

test('sanitizeType accepts valid names and rejects invalid and forbidden ones (3.1)', () => {
  assert.equal(sanitizeType('user'), 'user')
  assert.equal(sanitizeType('a.b:c_d-1'), 'a.b:c_d-1')
  assert.equal(sanitizeType('x'.repeat(TYPE_MAX_LENGTH)), 'x'.repeat(TYPE_MAX_LENGTH))
  assert.equal(sanitizeType('x'.repeat(TYPE_MAX_LENGTH + 1)), null)
  assert.equal(sanitizeType(''), null)
  assert.equal(sanitizeType('has space'), null)
  assert.equal(sanitizeType('has/slash'), null)
  assert.equal(sanitizeType(42), null)
  assert.equal(sanitizeType(null), null)
  assert.equal(sanitizeType(undefined), null)
  for (const name of FORBIDDEN_TYPES) assert.equal(sanitizeType(name), null, `forbidden type ${name}`)
})

test('sanitizeId accepts 1-64 safe characters and treats invalid ids as absent (3.1)', () => {
  assert.equal(sanitizeId('abc-123'), 'abc-123')
  assert.equal(sanitizeId('A'.repeat(64)), 'A'.repeat(64))
  assert.equal(sanitizeId('A'.repeat(65)), null)
  assert.equal(sanitizeId(''), null)
  assert.equal(sanitizeId('has space'), null)
  assert.equal(sanitizeId('a/b'), null)
  assert.equal(sanitizeId(123), null)
  assert.equal(sanitizeId(null), null)
})

test('isUuid accepts only a lower-case 8-4-4-4-12 transcript id', () => {
  const uuid = `${'a'.repeat(8)}-${'b'.repeat(4)}-${'c'.repeat(4)}-${'d'.repeat(4)}-${'e'.repeat(12)}`
  assert.equal(isUuid(uuid), true)
  assert.equal(isUuid(uuid.toUpperCase()), false)
  assert.equal(isUuid('a1b2c3d4'), false)
  assert.equal(isUuid(uuid + 'extra'), false)
  assert.equal(isUuid(123), false)
  assert.equal(UUID_PATTERN.test(uuid), true)
  assert.equal(ID_PATTERN.test('abc-123'), true)
})

test('classifyUser and parseCompactMetadata never throw on unknown keys or block types (criterion 5)', () => {
  const hostile = {
    type: 'user',
    isMeta: false,
    origin: { kind: 'human' },
    turnOrigin: 'human',
    __unknown__: { deep: [1, 2, 3] },
    message: { role: 'user', content: [{ type: 'never-seen-block', wat: 1 }, { type: 'text', text: 'ok' }] },
  }
  assert.deepEqual(classifyUser(hostile), { class: 'other' })
  assert.doesNotThrow(() => classifyUser({ ...hostile, message: { role: 'user', content: 'plain' } }))
  assert.doesNotThrow(() => classifyUser({ type: 'user', message: { content: [{ type: 'text', text: 'x' }] }, 'extra.key': 1 }))
  assert.doesNotThrow(() => parseCompactMetadata({ trigger: 'auto', unknown: { x: 1 } }))
  assert.doesNotThrow(() => parseCompactMetadata(null))
  assert.doesNotThrow(() => classifyUser(null))
  assert.doesNotThrow(() => classifyUser('not an object'))
})
