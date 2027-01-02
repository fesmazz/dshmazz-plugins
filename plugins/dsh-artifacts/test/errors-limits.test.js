import assert from 'node:assert/strict'
import { test } from 'node:test'
import { errorOf, openPage } from './helpers/client-errors.js'

const bytes = (text) => Buffer.byteLength(text, 'utf8')
const entriesIn = (text) => text.split('\n').filter((line) => /^\d+\. (?:error|rejection|console|blocked)/.test(line))

/** Sends many messages without waiting after each one. */
const flood = (tab, messages) => {
  const source = tab.root.windowIn(tab.frame())
  for (const data of messages) tab.window.fire('message', { source, data })
}

test('ER-4: equal errors become one with a count; the kind counts too', async () => {
  const tab = await openPage()
  flood(tab, [errorOf('a'), errorOf('b'), errorOf('a'), errorOf('a', 'console'), errorOf('a')])
  await tab.press('Review errors')
  assert.match(tab.text(), /Errors on this page: 5/)
  assert.deepEqual(entriesIn(tab.review()), ['1. error (3x): a', '2. error: b', '3. console: a'])
  assert.doesNotMatch(tab.review(), /left out/)
})

test('ER-4: the count stops at 999, and then a message draws nothing', async () => {
  const tab = await openPage()
  flood(tab, Array.from({ length: 999 }, () => errorOf('a')))
  assert.match(tab.text(), /page: 999Review/)
  flood(tab, [errorOf('a')])
  assert.match(tab.text(), /page: 999\+Review/)
  flood(tab, Array.from({ length: 49 }, (_, index) => errorOf(`new ${index}`)))
  const before = tab.root.tree()
  flood(tab, [errorOf('a'), errorOf('new 3')])
  assert.equal(tab.root.tree(), before)
  flood(tab, [errorOf('number 51')])
  const full = tab.root.tree()
  flood(tab, [errorOf('number 51'), errorOf('number 52')])
  assert.equal(tab.root.tree(), full)
  await tab.press('Review errors')
  assert.match(tab.review(), /\n1\. error \(999\+x\): a\n/)
  assert.match(tab.review(), /left out of this text: 41\+\.$/)
})

test('ER-4, ER-7: at most 50 are kept and at most 10 go into the text, which says how many it leaves out', async () => {
  const tab = await openPage()
  flood(tab, Array.from({ length: 60 }, (_, index) => errorOf(`number ${index}`)))
  // Kept ones are counted again, others are not known.
  flood(tab, [errorOf('number 0'), errorOf('number 55')])
  await tab.press('Review errors')
  const text = tab.review()
  assert.equal(entriesIn(text).length, 10)
  assert.match(text, /\n1\. error \(2x\): number 0\n/)
  assert.match(tab.text(), /page: 62/)
  assert.match(text, /\nErrors left out of this text: 51\.$/)
})

test('ER-4: the 51st error does not get a place', async () => {
  const tab = await openPage()
  flood(tab, Array.from({ length: 50 }, (_, index) => errorOf(`number ${index}`)))
  flood(tab, Array.from({ length: 949 }, () => errorOf('the 51st')))
  const before = tab.root.tree()
  flood(tab, [errorOf('the 51st')])
  assert.notEqual(tab.root.tree(), before, 'the thousandth still changes the count')
  const full = tab.root.tree()
  flood(tab, [errorOf('the 51st'), errorOf('the 52nd')])
  assert.equal(tab.root.tree(), full)
})

test('ER-4: an entry has 2 KB, so what differs only after that is the same error', async () => {
  const tab = await openPage()
  flood(tab, ['a', 'b'].map((end) => errorOf('é'.repeat(1500) + end)))
  await tab.press('Review errors')
  assert.equal(entriesIn(tab.review()).length, 1)
  assert.match(tab.review(), /error \(2x\)/)
})

test('ER-7: the line about the rest has its place in the 8 KB, and a long title does not take it', async () => {
  for (let length = 1400; length < 1900; length += 5) {
    const tab = await openPage({ title: '\u200b'.repeat(200) })
    flood(tab, [...[1, 2, 3].map((n) => errorOf(n + 'x'.repeat(2047))), errorOf('y'.repeat(length)), errorOf('z'.repeat(2048))])
    await tab.press('Review errors')
    const text = tab.review()
    assert.ok(bytes(text) <= 8192, `${bytes(text)} bytes`)
    assert.match(text, /left out of this text: [12]\.$/)
    assert.ok(bytes(text.split('\n')[2]) <= 310)
  }
})

test('ER-7: the text has at most 8 KB, also when the page does its worst', async () => {
  for (const text of ['x'.repeat(2048), 'é'.repeat(2048), '\u200b'.repeat(2048), '\ufdfa'.repeat(2048), '\ud800'.repeat(2048), '💥'.repeat(1024), '\n'.repeat(2048), '|>'.repeat(1024), 'system:\n'.repeat(256)]) {
    for (const language of ['en', 'pt']) {
      const tab = await openPage({ title: '\u200b'.repeat(200), language })
      flood(tab, Array.from({ length: 12 }, (_, index) => errorOf(`${index}${text}`.slice(0, 2048))))
      await tab.press(language === 'en' ? 'Review errors' : 'Ver erros')
      const shown = tab.review()
      assert.ok(bytes(shown) <= 8192, `${bytes(shown)} bytes`)
      const count = entriesIn(shown).length
      assert.ok(count >= 3, `${count} entries`)
      assert.ok(shown.endsWith(`: ${12 - count}.`), 'says how many are left out')
      assert.ok(shown.isWellFormed())
      for (const entry of shown.split(/\n(?=\d+\. error)/).slice(1, count)) assert.ok(bytes(entry) <= 2048 + 20, 'each has at most 2 KB')
    }
  }
})
