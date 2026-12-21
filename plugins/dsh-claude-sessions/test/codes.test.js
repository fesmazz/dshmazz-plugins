import { test } from 'node:test'
import assert from 'node:assert/strict'
import { listCodes, getCode, hasCode, registerCodes, baseOf, hasCodeOrDerived } from '../src/codes.js'

const CODE_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/

test('the registry is seeded with the model contract codes', () => {
  assert.equal(getCode('model-version')?.kind, 'error')
  assert.equal(getCode('model-version')?.owner, 'model')
  assert.equal(getCode('model-invalid')?.kind, 'error')
  assert.equal(hasCode('model-version'), true)
  assert.equal(hasCode('model-invalid'), true)
  assert.equal(hasCode('no-such-code'), false)
})

test('every registered code is a lowercase-hyphen string', () => {
  for (const entry of listCodes()) {
    assert.match(entry.code, CODE_RE, `code "${entry.code}" is not lowercase-hyphen`)
  }
})

test('codes are unique: registering a duplicate throws', () => {
  assert.throws(() => registerCodes('another-owner', { 'model-version': 'error' }), /duplicate/)
})

test('codes are stable: entries are frozen and cannot be redefined', () => {
  for (const entry of listCodes()) {
    assert.ok(Object.isFrozen(entry), `entry for "${entry.code}" is not frozen`)
  }
  assert.ok(Object.isFrozen(listCodes()))
  // A redefinition, even with a different kind, is refused.
  assert.throws(() => registerCodes('another-owner', { 'model-version': 'warning' }), /duplicate/)
})

test('registerCodes rejects malformed codes, kinds and owners', () => {
  assert.throws(() => registerCodes('test', { 'Bad_Code': 'error' }), /invalid code/)
  assert.throws(() => registerCodes('test', { 'ok-code': 'bogus' }), /invalid kind/)
  assert.throws(() => registerCodes('Test', { 'ok-code': 'error' }), /owner/)
  assert.throws(() => registerCodes('test', null), /entries/)
})

test('registerCodes appends a new code for a later component', () => {
  registerCodes('test-component', { 'test-append-code': 'warning' })
  const entry = getCode('test-append-code')
  assert.equal(entry?.kind, 'warning')
  assert.equal(entry?.owner, 'test-component')
})

test('derived colon-suffixed keys map to their registered base (C4)', () => {
  assert.equal(hasCode('model-version:reopen'), false)
  assert.equal(hasCode('model-version'), true)
  assert.equal(baseOf('model-version:reopen'), 'model-version')
  assert.equal(baseOf('model-version'), 'model-version')
  assert.equal(hasCodeOrDerived('model-version:reopen'), true)
  assert.equal(hasCodeOrDerived('nope:nope'), false)
})
