import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ID, createHost, settle, start } from './helpers/client-dsh.js'
import { textOf } from './helpers/client-react.js'

/** Opens the comparison of two texts. `ms` is the time of the press, work and drawing. */
async function compare(before, after, options) {
  const host = createHost(options)
  host.add(ID, { versions: 2 })
  const ui = await start({ host })
  host.sources = { 1: before, 2: after }
  const tab = await ui.mountTab({ params: { id: ID } })
  const from = performance.now()
  await tab.press('Compare')
  return { ...tab, host, ms: performance.now() - from }
}

const linesOf = (text) => (text === '' ? [] : text.split('\n'))

/** Plays the marked text against the old one: the result has to be the new one. */
function play(tab, before) {
  const old = linesOf(before)
  const made = []
  let at = 0
  for (const block of tab.find('pre')[0].children) {
    const text = textOf(block)
    const gap = /^… (\d+) equal lines …$/.exec(text)
    if (gap) {
      made.push(...old.slice(at, at + Number(gap[1])))
      at += Number(gap[1])
      continue
    }
    for (const line of text.split('\n')) {
      if (line[0] !== '+') assert.equal(line.slice(2), old[at++])
      if (line[0] !== '-') made.push(line.slice(2))
    }
  }
  assert.ok(old.length - at >= 0)
  return [...made, ...old.slice(at)].join('\n')
}
const counts = (tab) => /: (\d+) lines removed \(-\), (\d+) lines added/.exec(tab.text()).slice(1).map(Number)

/** The smallest number of lines that go or come, by the plain table. */
function fewest(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) next.push(a[i - 1] === b[j - 1] ? row[j - 1] : 1 + Math.min(row[j], next[j - 1]))
    row = next
  }
  return row.at(-1)
}

/** The same numbers in each run. */
function createRandom(seed) {
  let state = seed
  return (limit) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0
    return (state >>> 8) % limit
  }
}

test('a changed line is shown as away and come, with three equal lines around it', async () => {
  const lines = Array.from({ length: 20 }, (_, index) => `line ${index}`)
  const tab = await compare(lines.join('\n'), lines.with(10, 'new').join('\n'))
  assert.equal(textOf(tab.find('pre')[0]), '… 7 equal lines …  line 7\n  line 8\n  line 9- line 10+ new  line 11\n  line 12\n  line 13… 6 equal lines …')
  assert.deepEqual(counts(tab), [1, 1])
  assert.match(tab.text(), /Code of version 1 against version 2/)
})

test('empty texts, equal texts, and texts without a common line', async () => {
  const from = await compare('', 'a\nb')
  assert.deepEqual([counts(from), play(from, '')], [[0, 2], 'a\nb'])
  const to = await compare('a\nb', '')
  assert.deepEqual([counts(to), play(to, 'a\nb')], [[2, 0], ''])
  for (const text of ['', 'a\nb']) assert.match((await compare(text, text)).text(), /code of version 1 and version 2 is the same/)
  const end = await compare('a', 'a\n')
  assert.deepEqual(counts(end), [0, 1], 'a last line break is a change')
  const other = await compare('a\nb\nc', 'd\ne')
  assert.deepEqual([counts(other), play(other, 'a\nb\nc')], [[3, 2], 'd\ne'])
})

test('texts that differ only in their line ends say so, also when they are long', async () => {
  for (const [before, after] of [['a\r\nb\r\n', 'a\nb\n'], ['a\rb', 'a\r\nb'], ['a\n'.repeat(20_000), 'a\r\n'.repeat(20_000)]]) {
    const tab = await compare(before, after)
    assert.match(tab.text(), /Version 1 and version 2 differ only in how their lines end/)
    assert.equal(tab.find('pre').length, 0)
  }
  for (const [before, after] of [['a\r\nb', 'a\nc'], ['a', 'a\r\n']]) assert.doesNotMatch((await compare(before, after)).text(), /how their lines end/)
})

test('with Windows line ends no block shows a code at its end', async () => {
  const tab = await compare('a\r\nb\r\nc\r\nd', 'a\r\nx\r\nc\r\nd')
  assert.doesNotMatch(tab.text(), /U\+000D/)
})

test('random texts: the marks lead from the old text to the new one with the fewest changes', async () => {
  const random = createRandom(7)
  for (let round = 0; round < 60; round++) {
    const make = (length, letters) => Array.from({ length }, () => `l${random(letters)}`)
    const letters = 2 + random(8)
    const before = make(1 + random(30), letters)
    const after = make(1 + random(30), letters)
    if (before.join() === after.join()) continue
    const tab = await compare(before.join('\n'), after.join('\n'))
    assert.equal(play(tab, before.join('\n')), after.join('\n'))
    const [removed, added] = counts(tab)
    assert.equal(removed + added, fewest(before, after))
  }
})

test('too many changes for the short way: the result is still right, and lines that stand once keep their places', async () => {
  const before = Array.from({ length: 6000 }, (_, index) => (index % 3 === 0 ? `once ${index}` : `old ${index}`))
  const after = before.map((line, index) => (index % 3 === 0 ? line : `new ${index}`))
  const tab = await compare(before.join('\n'), after.join('\n'))
  assert.deepEqual(counts(tab), [4000, 4000])
})

test('the worst texts inside the limits end soon', async () => {
  const random = createRandom(3)
  const shuffled = (list) => list.map((line) => [random(1e6), line]).sort(([a], [b]) => a - b).map(([, line]) => line)
  const numbers = Array.from({ length: 10_000 }, (_, index) => `n${index}`)
  const letters = () => Array.from({ length: 10_000 }, () => 'ab'[random(2)])
  const cases = {
    'no common line': [numbers, numbers.map((line) => `x${line}`)],
    'other order': [numbers, shuffled(numbers)],
    reversed: [numbers, [...numbers].reverse()],
    'two lines again and again': [letters(), letters()],
    'one line again and again, moved by one': [Array(10_000).fill('a'), ['b', ...Array(9998).fill('a'), 'c']],
    'two halves that changed places': [[...Array(5000).fill('a'), ...Array(5000).fill('b')], [...Array(5000).fill('b'), ...Array(5000).fill('a')]],
    'every second line': [numbers, numbers.map((line, index) => (index % 2 ? `x${line}` : line))],
    'long lines': [Array.from({ length: 10 }, (_, index) => index + 'x'.repeat(100_000)), Array.from({ length: 10 }, (_, index) => index + 'y'.repeat(100_000))],
  }
  for (const [name, [before, after]] of Object.entries(cases)) {
    const tab = await compare(before.join('\n'), after.join('\n'))
    assert.ok(tab.ms < 3000, `${name}: ${Math.round(tab.ms)} ms`)
    const [removed, added] = counts(tab)
    assert.equal(before.length - removed, after.length - added, name)
    const blocks = tab.find('span').length
    assert.ok(blocks < 2100, `${name}: ${blocks} blocks`)
    assert.ok(textOf(tab.find('pre')[0]).length < 320_000, name)
  }
})

test('a long list of changes is cut, and the tab says so', async () => {
  const before = Array.from({ length: 9000 }, (_, index) => `n${index}`)
  const tab = await compare(before.join('\n'), before.map((line, index) => (index % 4 ? line : 'x')).join('\n'))
  assert.match(tab.text(), /Only the first changes are shown/)
  assert.deepEqual(counts(tab), [2250, 2250], 'the numbers are of all changes')
})

test('above 20,000 lines or 2 MiB together both texts stand there without marks', async () => {
  const at = await compare('a\n'.repeat(9999), 'b\n'.repeat(9999))
  assert.deepEqual(counts(at), [9999, 9999], '20,000 lines together are compared')
  for (const [before, after] of [['a\n'.repeat(10_000), 'b\n'.repeat(9999)], ['x'.repeat(2 * 1024 * 1024), 'y'], ['é'.repeat(1024 * 1024), 'y']]) {
    const tab = await compare(before, after)
    assert.match(tab.text(), /too long to mark the changes/)
    const texts = tab.find('pre').map(textOf)
    assert.equal(texts.length, 2)
    assert.equal(texts[0].slice(0, 1000), before.slice(0, 1000))
    assert.equal(texts[1].slice(0, 1000), after.slice(0, 1000))
    assert.ok(texts[0].length <= 300_001)
  }
})

test('TB-17: hidden characters of a changed line are shown by their code', async () => {
  const tab = await compare('a', '\u202e<b>\u0007')
  assert.equal(textOf(tab.find('pre')[0]), '- a+ [U+202E]<b>[U+0007]')
  assert.equal(tab.find('b').length, 0)
})

test('the other version can be picked, the older one always comes first, and the page stops meanwhile', async () => {
  const host = createHost({ pageAllowed: true })
  host.add(ID, { versions: 4 })
  const { mountTab } = await start({ host })
  const tab = await mountTab({ params: { id: ID } })
  await tab.press('Compare')
  assert.equal(tab.frame(), undefined)
  assert.match(tab.text(), /version 3 against version 4/)
  await tab.choose(1, 1)
  assert.match(tab.text(), /version 1 against version 4/)
  await tab.choose(2)
  assert.match(tab.text(), /version 1 against version 2/)
  await tab.choose(1)
  assert.match(tab.text(), /version 1 against version 2/, 'the one on view is never compared with itself')
  const asked = host.countOf('source')
  await tab.press('Page')
  assert.ok(tab.frame())
  await tab.press('Compare')
  assert.equal(host.countOf('source'), asked, 'not read again')
})

test('one version has nothing to compare with', async () => {
  const host = createHost({ pageAllowed: true })
  host.add(ID)
  const { mountTab } = await start({ host })
  assert.ok(!(await mountTab({ params: { id: ID } })).has('button', 'Compare'))
})

test('a text that could not be read says so and can be asked for again; a late answer is dropped', async () => {
  const host = createHost()
  host.add(ID, { versions: 3 })
  const { mountTab } = await start({ host })
  const tab = await mountTab({ params: { id: ID } })
  host.failures.source = { code: 'store-busy', status: 503 }
  await tab.press('Compare')
  assert.match(tab.text(), /Another change is being saved/)
  host.failures = {}
  await tab.press('Try again')
  assert.match(tab.text(), /version 2 against version 3/)

  const answer = host.fetch
  const waiting = []
  host.fetch = async (...args) => {
    if (args[0].includes('source')) await new Promise((done) => waiting.push(done))
    return answer(...args)
  }
  const other = await (await start({ host })).mountTab({ params: { id: ID } })
  waiting.splice(0).forEach((done) => done())
  await settle()
  await other.press('Compare')
  const first = waiting.splice(0)
  await other.choose(1, 1)
  waiting.splice(0).forEach((done) => done())
  await settle()
  first.forEach((done) => done())
  await settle()
  assert.match(other.text(), /version 1 against version 3/)
})

test('a restore that ends after the user left the comparison asks for no texts', async () => {
  const host = createHost()
  host.add(ID, { versions: 2 })
  const answer = host.fetch
  let end
  host.fetch = async (...args) => {
    if (args[0].includes('restore')) await new Promise((done) => { end = done })
    return answer(...args)
  }
  const other = await (await start({ host })).mountTab({ params: { id: ID, version: 1 } })
  await other.press('Compare')
  await other.press('Restore')
  await other.press('Restore version 1')
  await other.press('← Back to the list')
  const asked = host.countOf('source')
  end()
  await settle()
  assert.ok(other.has('h2', 'Artifacts'))
  assert.equal(host.countOf('source'), asked)
})
