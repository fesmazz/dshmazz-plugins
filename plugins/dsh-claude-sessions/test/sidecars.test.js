import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCustomTitle, findSidecarName } from '../src/format.js'

// transcript-format 3.4: the one sidecar always read is `custom-title.json`
// (one key, `customTitle`); `tool-results/<name>.txt` pointers accept only
// `^[A-Za-z0-9._-]{1,128}\.txt$` and nothing else.

test('parseCustomTitle reads only the customTitle key when it is a string', () => {
  assert.equal(parseCustomTitle('{"customTitle":"My title","other":"ignored"}'), 'My title')
  assert.equal(parseCustomTitle('{ "customTitle": "padded" }'), 'padded')
})

test('parseCustomTitle ignores invalid, non-object and non-string values', () => {
  assert.equal(parseCustomTitle('not json'), null)
  assert.equal(parseCustomTitle('42'), null)
  assert.equal(parseCustomTitle('"a string"'), null)
  assert.equal(parseCustomTitle('[1,2]'), null)
  assert.equal(parseCustomTitle('{}'), null)
  assert.equal(parseCustomTitle('{"customTitle": 42}'), null)
  assert.equal(parseCustomTitle('{"customTitle": null}'), null)
  assert.equal(parseCustomTitle(null), null)
  assert.equal(parseCustomTitle(undefined), null)
})

test('findSidecarName accepts a pointer name matching the pattern only', () => {
  assert.equal(findSidecarName('see tool-results/large-output.txt for detail'), 'large-output.txt')
  assert.equal(findSidecarName('tool-results/a_b-c.d.txt'), 'a_b-c.d.txt')
})

test('findSidecarName refuses traversal, absolute and unlisted shapes', () => {
  assert.equal(findSidecarName('tool-results/../etc/passwd'), null)
  assert.equal(findSidecarName('tool-results/noext'), null)
  assert.equal(findSidecarName('tool-results/name.pdf'), null)
  assert.equal(findSidecarName('/etc/passwd'), null)
  assert.equal(findSidecarName('C:\\Users\\x\\notes.txt'), null)
  assert.equal(findSidecarName('no pointer here'), null)
  assert.equal(findSidecarName(null), null)
  // A name longer than 128 characters is refused.
  assert.equal(findSidecarName(`tool-results/${'a'.repeat(129)}.txt`), null)
  // A name followed by a subpath is refused ("and nothing else").
  assert.equal(findSidecarName('tool-results/x.txt/extra'), null)
})
