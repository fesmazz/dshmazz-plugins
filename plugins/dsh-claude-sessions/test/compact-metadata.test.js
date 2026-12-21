import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCompactMetadata } from '../src/format.js'

// Criterion 6: parseCompactMetadata reads the observed keys, survives missing,
// extra and 1 MB arrays, and caps array sizes at 5,000.

const id = (n) => `id-${n}`

test('reads every observed key with the known shape', () => {
  const head = id('head')
  const anchor = id('anchor')
  const tail = id('tail')
  const result = parseCompactMetadata({
    trigger: 'auto',
    preTokens: 1200,
    postTokens: 600,
    durationMs: 12,
    preservedSegment: { headUuid: head, anchorUuid: anchor, tailUuid: tail },
    preservedMessages: { anchorUuid: anchor, uuids: [id('a'), id('b')], allUuids: [id('a'), id('b'), id('c')] },
  })
  assert.equal(result.trigger, 'auto')
  assert.equal(result.preTokens, 1200)
  assert.equal(result.postTokens, 600)
  assert.equal(result.durationMs, 12)
  assert.deepEqual(result.preservedSegment, { headUuid: head, anchorUuid: anchor, tailUuid: tail })
  assert.equal(result.preservedMessages.anchorUuid, anchor)
  assert.deepEqual(result.preservedMessages.uuids, [id('a'), id('b')])
  assert.deepEqual(result.preservedMessages.allUuids, [id('a'), id('b'), id('c')])
})

test('missing keys and non-object input give the default shape without throwing', () => {
  const empty = parseCompactMetadata(null)
  assert.equal(empty.trigger, null)
  assert.equal(empty.preTokens, null)
  assert.equal(empty.postTokens, null)
  assert.equal(empty.durationMs, null)
  assert.deepEqual(empty.preservedSegment, { headUuid: null, anchorUuid: null, tailUuid: null })
  assert.deepEqual(empty.preservedMessages, { anchorUuid: null, uuids: [], allUuids: [] })
  assert.deepEqual(parseCompactMetadata({}), empty)
  assert.deepEqual(parseCompactMetadata('junk'), empty)
})

test('extra keys are ignored and invalid values normalize to null', () => {
  const result = parseCompactMetadata({
    trigger: 42,
    preTokens: -1,
    postTokens: 1.5,
    durationMs: '12',
    preservedSegment: 'not an object',
    preservedMessages: null,
    discoveredTools: ['t'],
    runningTurn: { x: 1 },
  })
  assert.equal(result.trigger, null)
  assert.equal(result.preTokens, null)
  assert.equal(result.postTokens, null)
  assert.equal(result.durationMs, null)
  assert.deepEqual(result.preservedSegment, { headUuid: null, anchorUuid: null, tailUuid: null })
  assert.deepEqual(result.preservedMessages, { anchorUuid: null, uuids: [], allUuids: [] })
  assert.equal('discoveredTools' in result, false)
})

test('a 1 MB id array is capped at 5,000 without hanging', () => {
  const huge = Array.from({ length: 100000 }, (_, i) => id(i))
  assert.ok(huge.length > 5000)
  const result = parseCompactMetadata({ preservedMessages: { uuids: huge, allUuids: huge } })
  assert.equal(result.preservedMessages.uuids.length, 5000)
  assert.equal(result.preservedMessages.allUuids.length, 5000)
  assert.equal(result.preservedMessages.uuids[4999], id(4999))
})

test('invalid ids inside arrays are filtered out', () => {
  const result = parseCompactMetadata({
    preservedMessages: { uuids: [id('ok'), 'has space', 123, null, 'a/b'] },
  })
  assert.deepEqual(result.preservedMessages.uuids, [id('ok')])
})
