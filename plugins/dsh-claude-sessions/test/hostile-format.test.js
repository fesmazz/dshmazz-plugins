import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeType, countType, MAX_COUNT_KEYS, KNOWN_TYPES } from '../src/format.js'

// Criterion 3 (T-16): a `type` of `__proto__`, `constructor` or `prototype`,
// or 10,000 distinct type names, cannot add a key to any object or more than
// `MAX_COUNT_KEYS` count keys. Counting uses a Map, never a plain object.

test('the forbidden type names are skipped and never used as keys', () => {
  for (const name of ['__proto__', 'constructor', 'prototype']) {
    assert.equal(sanitizeType(name), null)
  }
  // The sanitizer returns null, so the caller never uses the name as a key.
  const target = {}
  const t = sanitizeType('__proto__')
  if (t !== null) target[t] = 1
  assert.equal(Object.hasOwn(target, '__proto__'), false)
  assert.equal(Object.getPrototypeOf(target), Object.prototype)
})

test('10,000 distinct type names never throw and are bounded to 64 keys plus other', () => {
  const counts = new Map()
  for (let i = 0; i < 10000; i++) {
    const name = `type-${i}`
    assert.equal(sanitizeType(name), name)
    countType(counts, name)
  }
  // 64 distinct names plus the reserved `other` overflow bucket.
  assert.equal(counts.size, MAX_COUNT_KEYS + 1)
  assert.equal(counts.get('other'), 10000 - MAX_COUNT_KEYS)
  let total = 0
  for (const n of counts.values()) total += n
  assert.equal(total, 10000)
})

test('counting is a Map and cannot pollute Object.prototype', () => {
  const before = Object.keys({})
  const counts = new Map()
  for (let i = 0; i < 10000; i++) countType(counts, `t${i}`)
  assert.equal(counts.size, MAX_COUNT_KEYS + 1)
  assert.deepEqual(Object.keys({}), before)
  assert.equal(({}).polluted, undefined)
})

test('hostile type names never throw and never become own keys of KNOWN_TYPES', () => {
  const hostile = ['__proto__', 'constructor', 'prototype', '', 'x'.repeat(41), 'a/b', 'a b', '\u0000']
  for (const name of hostile) {
    assert.doesNotThrow(() => sanitizeType(name))
  }
  assert.equal(Object.hasOwn(KNOWN_TYPES, '__proto__'), false)
  assert.equal(Object.hasOwn(KNOWN_TYPES, 'constructor'), false)
  assert.equal(Object.hasOwn(KNOWN_TYPES, 'prototype'), false)
  assert.equal(KNOWN_TYPES['user'].treatment, 'conversation')
})
