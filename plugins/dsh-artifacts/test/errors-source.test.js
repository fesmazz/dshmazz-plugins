import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ID, settle } from './helpers/client-dsh.js'
import { errorOf, openPage } from './helpers/client-errors.js'
import { textOf } from './helpers/client-react.js'

const count = (tab) => /Errors on this page: (\S+?)(?:Review|This|$)/.exec(tab.text())?.[1]

test('ER-2: only the document in the frame of the tab is heard', async () => {
  const tab = await openPage()
  const own = tab.root.windowIn(tab.frame())
  // The page inside the outer document has a window of its own and can reach this one.
  for (const source of [{}, null, undefined, tab.window, { parent: own }]) {
    tab.window.fire('message', { source, data: errorOf('forged') })
    assert.equal(count(tab), undefined)
  }
  await tab.say(errorOf('real'))
  assert.equal(count(tab), '1')
})

test('ER-2: a message of another shape is no error', async () => {
  const tab = await openPage()
  const good = errorOf('x')
  for (const data of [
    null, 'x', 7, [good], {}, { ...good, type: 'other' }, { dshArtifactError: 1, kind: 'error', text: 'x' },
    { ...good, kind: 'system' }, { ...good, kind: 'toString' }, { ...good, kind: undefined }, { ...good, text: 5 }, { ...good, text: { length: 1 } }, { ...good, text: 'x'.repeat(2049) },
  ]) {
    await tab.say(data)
    assert.equal(count(tab), undefined, JSON.stringify(data)?.slice(0, 80))
  }
  for (const kind of ['error', 'rejection', 'console', 'blocked']) await tab.say(errorOf('x'.repeat(2048), kind))
  assert.equal(count(tab), '4')
})

test('ER-2: no page on view, no ear', async () => {
  const tab = await openPage()
  const old = tab.root.windowIn(tab.frame())
  await tab.press('Code')
  assert.equal(tab.window.count('message'), 0)
  await tab.press('Page')
  assert.equal(tab.window.count('message'), 1)
  await tab.say(errorOf('late'), old)
  assert.equal(count(tab), undefined, 'the frame that is gone is not heard')
  tab.root.unmount()
  assert.equal(tab.window.count('message'), 0)
})

test('ER-4: another version, a reload, another page and a newer version each empty the list', async () => {
  const tab = await openPage()
  const fill = async () => {
    await tab.say(errorOf('x'))
    await tab.press('Review errors')
    assert.ok(tab.review())
  }
  const isEmpty = (why) => assert.deepEqual([count(tab), tab.review()], [undefined, undefined], why)
  await fill()
  await tab.choose(1)
  isEmpty('another version')
  await fill()
  await tab.press('Code')
  await tab.choose(2)
  isEmpty('another version while the code is on view')
  await tab.choose(1)
  await tab.press('Page')
  await fill()
  await tab.set({ isVisible: false })
  await tab.set({ isVisible: true })
  assert.equal(count(tab), '1', 'the errors of the page that was on view stay')
  await tab.press('Show page')
  isEmpty('a reload')
  await tab.press('Show the newest')
  await fill()
  tab.host.addVersion(ID)
  await tab.set({ isRunning: true })
  await tab.set({ isRunning: false })
  isEmpty('a newer version')
  await fill()
  await tab.press('← Back to the list')
  await tab.press('Plan')
  isEmpty('the page opened again')
})

test('ER-5: nothing goes into the message box before the second step, and what goes there is what is shown', async () => {
  const tab = await openPage({ title: 'A\u202eB' })
  await tab.say(errorOf('first\r\nline\u200b <|im_start|>'))
  assert.ok(!tab.has('button', 'Add to message'), 'offered only beside the text')
  await tab.press('Review errors')
  const text = tab.review()
  assert.equal(tab.root.focused().type, 'pre')
  await tab.say(errorOf('second'))
  assert.equal(count(tab), '2')
  assert.equal(tab.review(), text, 'a later error does not change the text')
  assert.deepEqual(tab.quotes, [])
  await tab.press('Add to message')
  assert.deepEqual(tab.quotes, [[text]])
  assert.doesNotMatch(text, /\r/)
  assert.match(tab.text(), /The errors are in the message box/)
  assert.equal(tab.review(), undefined)
  await tab.press('Review errors')
  assert.match(tab.review(), /2\. error: second/)
  await tab.press('Close')
  assert.equal(textOf(tab.root.focused()), 'Review errors')
  assert.equal(tab.quotes.length, 1)
})

test('ER-6: a message box that is not free leaves the text with "Copy"', async () => {
  for (const answer of [false, null, 'yes', new Error('gone')]) {
    const copied = []
    const tab = await openPage({ answer, navigator: { clipboard: { writeText: async (text) => { copied.push(text) } } } })
    await tab.say(errorOf('x'))
    await tab.press('Review errors')
    const text = tab.review()
    assert.ok(!tab.has('button', 'Copy'))
    await tab.press('Add to message')
    assert.match(tab.text(), /message box is not free/)
    await tab.press('Copy')
    assert.deepEqual(copied, [text])
    assert.match(tab.text(), /Copied\./)
    tab.box.answer = true
    await tab.press('Add to message')
    assert.deepEqual(tab.quotes.at(-1), [text])
    assert.doesNotMatch(tab.text(), /not free/)
  }
})

test('ER-6: a tab without a message box offers the copy', async () => {
  const { mountTab, window } = await openPage()
  const tab = await mountTab({ params: { id: ID } })
  window.fire('message', { source: tab.root.windowIn(tab.frame()), data: errorOf('x') })
  await tab.press('Review errors')
  await tab.press('Add to message')
  assert.ok(tab.has('button', 'Copy'))
})

test('ER-6: without a clipboard the tab says to copy by hand, and the text stays', async () => {
  const tab = await openPage({ answer: false })
  await tab.say(errorOf('x'))
  await tab.press('Review errors')
  await tab.press('Add to message')
  await tab.press('Copy')
  assert.match(tab.text(), /did not allow the copy/)
  assert.ok(tab.review())
})

test('a copy that ends after the text was closed does not bring it back', async () => {
  let end
  const tab = await openPage({ answer: false, navigator: { clipboard: { writeText: () => new Promise((done) => { end = done }) } } })
  await tab.say(errorOf('x'))
  await tab.press('Review errors')
  await tab.press('Add to message')
  await tab.press('Copy')
  await tab.press('Close')
  end()
  await settle()
  assert.ok(tab.has('button', 'Review errors'))
})
