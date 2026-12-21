import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mapFolderName } from '../src/paths.js'
import { mapFolderName as generatorMapFolderName } from './fixtures/make-transcript.js'

// transcript-reader.md 2.2: one output character per UTF-16 code unit, not
// invertible. The reader's `paths.js` definition and the generator's must agree.

test('mapFolderName replaces every non-alphanumeric character with a dash', () => {
  assert.equal(mapFolderName('/Users/example/work/demo-1'), '-Users-example-work-demo-1')
  assert.equal(mapFolderName('a b'), 'a-b')
  assert.equal(mapFolderName('a.b/c'), 'a-b-c')
  assert.equal(mapFolderName('ABCxyz123'), 'ABCxyz123')
  assert.equal(mapFolderName('a_b-c'), 'a-b-c')
})

test('the mapping is one output character per UTF-16 code unit (pins the choice)', () => {
  // A non-ASCII letter is not alphanumeric to `[A-Za-z0-9]`, so each of its
  // UTF-16 code units becomes a dash: `é` is one unit, an astral character is a
  // surrogate pair and becomes two dashes.
  assert.equal(mapFolderName('café'), 'caf-')
  assert.equal(mapFolderName('a😀b'), 'a--b')
})

test('the mapping is not invertible', () => {
  assert.equal(mapFolderName('/a/b-c'), mapFolderName('/a-b/c'))
  assert.equal(mapFolderName('a b'), mapFolderName('a-b'))
})

test('non-string input is safe', () => {
  assert.equal(mapFolderName(null), '')
  assert.equal(mapFolderName(undefined), '')
  assert.equal(mapFolderName(42), '')
})

test('the reader and the generator implement the same mapping', () => {
  for (const p of ['/Users/example/work/demo-1', 'a b', 'a.b/c', 'café', 'a😀b']) {
    assert.equal(mapFolderName(p), generatorMapFolderName(p), `disagreement on ${JSON.stringify(p)}`)
  }
})
