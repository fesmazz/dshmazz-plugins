import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyReplacements } from '../src/tool.js'
import { DSH_VERSIONS } from './fakes/dsh.js'
import { startPlugin } from './helpers/plugin.js'

const change = (base, ...pairs) => {
  const result = applyReplacements(base, pairs.map(([old, replacement]) => ({ old, new: replacement })))
  return result.ok ? result.html : result
}
const codeOf = (...args) => { const { code, message } = change(...args); return [code, message] }

test('TL-5: all replacements are applied together, in any order', () => {
  assert.equal(change('a b c', ['c', '3'], ['a', '1']), '1 b 3')
  assert.equal(change('abc', ['b', '']), 'ac')
  assert.equal(change('ab', ['a', 'b'], ['b', 'a']), 'ba')
  // Places side by side do not overlap.
  assert.equal(change('abcd', ['ab', '1'], ['cd', '2']), '12')
  assert.equal(change('abc', ['abc', 'x']), 'x')
})

test('TL-5: a text that is missing, there twice or overlapping changes nothing', () => {
  assert.deepEqual(codeOf('abc', ['a', '1'], ['x', '2']), ['text-not-found', 'Replacement 2: the old text is not in the page.'])
  assert.deepEqual(codeOf('abcd', ['abcde', '']), ['text-not-found', 'Replacement 1: the old text is not in the page.'])
  assert.match(codeOf('a b a b a', ['b', '']).join(), /text-not-unique,Replacement 1: the old text occurs 2 times/)
  assert.match(codeOf('aaaa', ['aa', '']).join(), /occurs 3 times/)
  assert.match(codeOf('abababa', ['aba', '']).join(), /occurs 3 times/)
  assert.deepEqual(codeOf('abc', ['bc', ''], ['ab', '']), ['text-overlap', 'Replacements 1 and 2 touch each other. Join them into one.'])
  assert.equal(codeOf('abcd', ['abcd', ''], ['bc', ''])[0], 'text-overlap')
  assert.equal(codeOf('abc', ['b', 'x'], ['b', 'y'])[0], 'text-overlap')
})

test('TL-5: a text that only another replacement brings in is not found', () => {
  assert.deepEqual(codeOf('abc', ['a', 'new'], ['new', 'x'])[0], 'text-not-found')
})

test('TL-5: old and new text are no patterns', () => {
  for (const replacement of ['$&', '$1', '$$', "$'", '$`', '\\n', '$<x>']) assert.equal(change('a.c abc', ['a.c', replacement]), `${replacement} abc`)
  assert.equal(codeOf('abc', ['a.c', ''])[0], 'text-not-found')
  assert.equal(change('x (.*)+ y', ['(.*)+', 'z']), 'x z y')
})

test('the search gives the same places as a slow one', () => {
  const pick = (n, seed) => Array.from({ length: n }, (_, i) => 'ab'[(Math.imul(seed + i * i, 2654435761) >>> 13) & 1]).join('')
  for (let seed = 1; seed < 400; seed++) {
    const base = pick(20, seed)
    const old = pick(1 + (seed % 5), seed * 7)
    const places = [...base].map((_, i) => i).filter((i) => base.startsWith(old, i))
    const result = change(base, [old, 'X'])
    if (places.length === 1) assert.equal(result, base.slice(0, places[0]) + 'X' + base.slice(places[0] + old.length))
    else assert.equal(result.code, places.length === 0 ? 'text-not-found' : 'text-not-unique')
    if (places.length > 1) assert.match(result.message, new RegExp(`occurs ${places.length} times`))
  }
})

test('a text made to slow the search down takes a short time', () => {
  const base = 'a'.repeat(5_000_000)
  const start = performance.now()
  assert.equal(codeOf(base, [`${'a'.repeat(2_500_000)}b`, ''])[0], 'text-not-found')
  assert.equal(codeOf(base, ['a'.repeat(2_500_000), ''])[0], 'text-not-unique')
  assert.ok(performance.now() - start < 5000)
})

for (const version of DSH_VERSIONS) {
  test(`${version}: an update with replacements writes all of them or none`, async (t) => {
    const { use } = startPlugin(t, version)
    const { id } = (await use({ action: 'create', title: 'x', html: 'é😀 $& end' })).value
    const update = (replacements) => use({ action: 'update', id, baseVersion: 1, replacements })
    assert.equal((await update([{ old: 'end', new: '1' }, { old: 'none', new: '2' }])).value.code, 'text-not-found')
    assert.equal((await use({ action: 'read', id })).value.latest, 1)
    assert.equal((await update([{ old: '$&', new: "$'" }, { old: '😀', new: '' }])).value.version, 2)
    assert.equal((await use({ action: 'read', id })).value.text, "é $' end")
  })
}
