import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_IMPORTS, sessionIdFor } from '../src/continuation.js'
import { uuidOf } from './fixtures/make-links.js'

// AC-28: the transcript id becomes part of a storage path, so only a lower-case
// uuid gives a Session id. The caller stops on `undefined` before any DSH call.

const ID = uuidOf(1)

test('the first import uses the transcript id, later ones a suffix from 2 to 9', () => {
  assert.equal(sessionIdFor(ID), `claude-${ID}`)
  assert.equal(sessionIdFor(ID, 1), `claude-${ID}`)
  const repeated = Array.from({ length: MAX_IMPORTS - 1 }, (_, i) => sessionIdFor(ID, i + 2))
  assert.deepEqual(repeated, [2, 3, 4, 5, 6, 7, 8, 9].map((n) => `claude-${ID}-${n}`))
})

test('every id fits the charset and length of a Session id', () => {
  for (let n = 1; n <= MAX_IMPORTS; n++) assert.match(sessionIdFor(ID, n), /^[a-z0-9-]{1,64}$/)
})

test('a suffix outside the sequence gives no id', () => {
  for (const n of [0, -1, 10, 1.5, NaN, Infinity, '2', null, {}]) assert.equal(sessionIdFor(ID, n), undefined, String(n))
})

test('hostile transcript ids are refused', () => {
  const hostile = [
    '', '../x', `../${ID}`, `${ID}/..`, `${ID}/../../x`, ID.toUpperCase(), `${ID}\0`, `${ID}\n`, ` ${ID}`, `${ID}-2`, `claude-${ID}`,
    ID.slice(1), 'a'.repeat(100000), ID.replaceAll('-', ''), ID.replace(/.$/, '\u0661'), ID.replace(/.$/, '\uff11'), `${ID}\u202e`,
    null, undefined, 7, {}, [ID], { toString: () => ID },
  ]
  for (const id of hostile) assert.equal(sessionIdFor(id), undefined, JSON.stringify(id)?.slice(0, 60))
})
