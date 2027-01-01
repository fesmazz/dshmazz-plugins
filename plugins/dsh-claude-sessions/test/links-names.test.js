import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkLinked } from '../src/continuation.js'
import { teammateNames } from '../src/tree.js'
import { uuidOf } from './fixtures/make-links.js'

// linked-sessions 5.5: a teammate name is a function of the name hint and the
// local id, and always one that DSH accepts (`dsh-subagent/src/names.ts`).

const id = (hex) => `local_${hex.padEnd(12, '0')}`
const nameOf = (nameHint, hex = 'abcdef12') => teammateNames([{ localId: id(hex), nameHint }]).get(id(hex))
const isDshName = (name) => /^[a-z][a-z0-9-]{0,31}$/.test(name) && name !== 'lead'

test('a name is the cleaned hint and six characters of the id', () => {
  assert.equal(nameOf('Fix the Login!'), 'fix-the-login-abcdef')
  assert.equal(nameOf('A__b  C'), 'a-b-c-abcdef')
  assert.equal(nameOf('x'.repeat(60)), `${'x'.repeat(24)}-abcdef`)
})

test('without a usable hint the name comes from the id alone', () => {
  for (const hint of [null, undefined, '', '---', '42', '\u65E5\u672C']) assert.equal(nameOf(hint), 'linked-abcdef12', String(hint))
})

test('no hint gives a name that DSH refuses', () => {
  const hints = ['lead', 'LEAD', '-lead-', '9 lives', 'a/b', '../../etc', 'a\nb', '\u202Eevil', '<system>', '{"a":1}', 'a'.repeat(100_000), `${'-'.repeat(50)}z`, '\u0000', `${'b'.repeat(23)}-c`]
  for (const hint of hints) {
    const name = nameOf(hint)
    assert.ok(isDshName(name), JSON.stringify(name))
    assert.doesNotMatch(name, /--|-$/)
  }
  // The shortest and the longest id that a transcript can hold.
  for (const hex of ['abcdef', 'f'.repeat(64)]) assert.ok(isDshName(teammateNames([{ localId: `local_${hex}`, nameHint: null }]).get(`local_${hex}`)))
})

test('equal names get a number in the order of the ids, whatever the order of the list', () => {
  const nodes = Array.from({ length: 12 }, (_, i) => ({ localId: id(`aaaaaa${i.toString(16)}`), nameHint: 'y'.repeat(30) }))
  const names = teammateNames(nodes)
  assert.deepEqual(teammateNames(nodes.toReversed()), names)
  assert.equal(new Set(names.values()).size, nodes.length)
  assert.ok([...names.values()].every(isDshName))
  assert.deepEqual([0, 1, 11].map((i) => names.get(nodes[i].localId).slice(-9)), ['yy-aaaaaa', 'y-aaaaa-2', 'y-aaaa-12'])
})

test('a name passes the check of the confirmed list', () => {
  const entry = { uuid: uuidOf(1), folderKey: '-work', bytes: 1, head: 'a'.repeat(32), cwd: '/work', role: 'child' }
  for (const hint of ['lead', null, 'x'.repeat(60)]) assert.equal(checkLinked({ [id('abcdef')]: { ...entry, name: nameOf(hint) } }).dropped, 0)
})
