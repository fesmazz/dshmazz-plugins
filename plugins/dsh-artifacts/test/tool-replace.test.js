import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyReplacements } from '../src/tool.js'
import { DSH_VERSIONS } from './fakes/dsh.js'
import { startPlugin } from './helpers/plugin.js'

const change = async (base, ...pairs) => {
  const result = await applyReplacements(base, pairs.map(([old, replacement]) => ({ old, new: replacement })))
  return result.ok ? result.html : result
}
const codeOf = async (...args) => { const { code, message } = await change(...args); return [code, message] }

test('TL-5: all replacements are applied together, in any order', async () => {
  assert.equal(await change('a b c', ['c', '3'], ['a', '1']), '1 b 3')
  assert.equal(await change('abc', ['b', '']), 'ac')
  assert.equal(await change('ab', ['a', 'b'], ['b', 'a']), 'ba')
  // Places side by side do not overlap.
  assert.equal(await change('abcd', ['ab', '1'], ['cd', '2']), '12')
  assert.equal(await change('abc', ['abc', 'x']), 'x')
})

test('TL-5: a text that is missing, there twice or overlapping changes nothing', async () => {
  assert.deepEqual(await codeOf('abc', ['a', '1'], ['x', '2']), ['text-not-found', 'Replacement 2: the old text is not in the page. Read the page and copy the text exactly, line breaks included.'])
  assert.deepEqual(await codeOf('abcd', ['abcde', '']), ['text-not-found', 'Replacement 1: the old text is not in the page. Read the page and copy the text exactly, line breaks included.'])
  assert.match((await codeOf('a b a b a', ['b', ''])).join(), /text-not-unique,Replacement 1: the old text occurs 2 times/)
  assert.match((await codeOf('aaaa', ['aa', ''])).join(), /occurs 3 times/)
  assert.match((await codeOf('abababa', ['aba', ''])).join(), /occurs 3 times/)
  assert.deepEqual(await codeOf('abc', ['bc', ''], ['ab', '']), ['text-overlap', 'Replacements 1 and 2 touch each other. Join them into one.'])
  assert.equal((await codeOf('abcd', ['abcd', ''], ['bc', '']))[0], 'text-overlap')
  assert.equal((await codeOf('abc', ['b', 'x'], ['b', 'y']))[0], 'text-overlap')
})

test('TL-5: a text that only another replacement brings in is not found', async () => {
  assert.deepEqual((await codeOf('abc', ['a', 'new'], ['new', 'x']))[0], 'text-not-found')
})

test('TL-5: old and new text are no patterns', async () => {
  for (const replacement of ['$&', '$1', '$$', "$'", '$`', '\\n', '$<x>']) assert.equal(await change('a.c abc', ['a.c', replacement]), `${replacement} abc`)
  assert.equal((await codeOf('abc', ['a.c', '']))[0], 'text-not-found')
  assert.equal(await change('x (.*)+ y', ['(.*)+', 'z']), 'x z y')
})

test('the search gives the same places as a slow one', async () => {
  const pick = (n, seed) => Array.from({ length: n }, (_, i) => 'ab'[(Math.imul(seed + i * i, 2654435761) >>> 13) & 1]).join('')
  for (let seed = 1; seed < 400; seed++) {
    const base = pick(20, seed)
    const old = pick(1 + (seed % 5), seed * 7)
    const places = [...base].map((_, i) => i).filter((i) => base.startsWith(old, i))
    const result = await change(base, [old, 'X'])
    if (places.length === 1) assert.equal(result, base.slice(0, places[0]) + 'X' + base.slice(places[0] + old.length))
    else assert.equal(result.code, places.length === 0 ? 'text-not-found' : 'text-not-unique')
    if (places.length > 1) assert.match(result.message, new RegExp(`occurs ${places.length} times`))
  }
})

test('a text made to slow the search down takes a short time', async () => {
  const base = 'a'.repeat(5_000_000)
  const start = performance.now()
  assert.equal((await codeOf(base, [`${'a'.repeat(2_500_000)}b`, '']))[0], 'text-not-found')
  assert.equal((await codeOf(base, ['a'.repeat(2_500_000), '']))[0], 'text-not-unique')
  assert.ok(performance.now() - start < 5000)
})

test('a stop is seen between two replacements, and DSH gets its turn there', async () => {
  const stop = new AbortController()
  let turns = 0
  const count = () => { turns += 1; if (turns < 20) setImmediate(count) }
  setImmediate(count)
  const pairs = [...'abcdef'].map((old) => ({ old, new: '' }))
  assert.equal((await applyReplacements('abcdef', pairs, stop.signal)).html, '')
  assert.ok(turns >= 5, `${turns} turns`)
  setImmediate(() => stop.abort())
  assert.equal((await applyReplacements('abcdef', pairs, stop.signal)).code, 'cancelled')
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
