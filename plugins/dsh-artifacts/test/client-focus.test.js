import assert from 'node:assert/strict'
import { test } from 'node:test'
import { errorOf, openPage } from './helpers/client-errors.js'
import { ID, OTHER_ID, createHost, settle, start } from './helpers/client-dsh.js'
import { textOf } from './helpers/client-react.js'

/** A host with one artifact. */
function hostWith(options = {}, artifact = {}) {
  const host = createHost(options)
  host.add(ID, artifact)
  return host
}

/** Holds the answers of a route until `release`, which lets them go one by one from `from`. */
function hold(host, route) {
  const answer = host.fetch
  const held = []
  host.fetch = async (...args) => {
    const result = await answer(...args)
    if (args[0].includes(`/${route}`)) await new Promise((done) => held.push(done))
    return result
  }
  return { count: () => held.length, async release(index) { held[index](); await settle() } }
}

const focusOf = (tab) => {
  const node = tab.root.focused()
  return node === undefined ? undefined : textOf(node)
}

test('a late answer about the same artifact does not take the tab back', async () => {
  const host = hostWith({ pageAllowed: true })
  const meta = hold(host, 'meta')
  const { mountTab, window } = await start({ host })
  const tab = await mountTab({ params: { id: ID } })
  for (let index = 0; index < meta.count(); index++) await meta.release(index)
  assert.match(tab.frame().props.src, /v=1$/)
  const first = meta.count()
  window.fire('focus')
  await settle()
  assert.equal(meta.count(), first + 1, 'the old answer is on its way')
  host.addVersion(ID)
  await tab.open({ id: ID, version: 2 })
  await meta.release(first + 1)
  assert.match(tab.frame().props.src, /v=2$/)
  await meta.release(first)
  assert.match(tab.frame().props.src, /v=2$/)
  assert.equal(tab.find('option').length, 2)
})

/** Fails the next answer of `route` once. */
function failOnce(host, route, failure = { code: 'store-busy', status: 503 }) {
  const answer = host.fetch
  let isDue = true
  host.fetch = (...args) => {
    if (!isDue || !args[0].includes(`/${route}`)) return answer(...args)
    isDue = false
    return Promise.resolve(new Response(JSON.stringify({ code: failure.code, message: 'x' }), { status: failure.status }))
  }
}

test('TB-11: a change whose list, versions or text could not be read is read again with the next number', async () => {
  for (const route of ['list', 'meta', 'source']) {
    const host = hostWith()
    // The browser half keeps the function that it got, so the failures go through this one.
    const inner = { fetch: host.fetch }
    host.fetch = (...args) => inner.fetch(...args)
    const { mountTab, clock } = await start({ host })
    const tab = await mountTab({ isRunning: true, params: { id: ID } })
    host.addVersion(ID)
    failOnce(inner, route)
    await clock.pass(5000)
    await clock.pass(5000)
    assert.equal(textOf(tab.find('pre')[0]), '<p>source 2</p>', route)
    assert.doesNotMatch(tab.text(), /Another change is being saved/, route)
    const before = host.countOf('list')
    await clock.pass(20_000)
    assert.equal(host.countOf('list'), before, `${route}: read only once more`)
  }
})

test('TB-11: an answer that stays the same is not asked again and again', async () => {
  const host = hostWith()
  const { mountTab, clock } = await start({ host })
  await mountTab({ isRunning: true, params: { id: ID } })
  host.failures.meta = { code: 'damaged', status: 409 }
  host.revision++
  await clock.pass(5000)
  const before = host.countOf('list')
  await clock.pass(20_000)
  assert.equal(host.countOf('list'), before)
})

test('a notice about a lost connection has "Try again", which keeps the focus on the screen', async () => {
  const host = hostWith()
  const { mountTab, window } = await start({ host })
  const tab = await mountTab()
  host.isDown = true
  window.fire('focus')
  await settle()
  assert.match(tab.text(), /DSH did not answer/)
  await tab.press('Try again')
  assert.match(tab.text(), /DSH did not answer/, 'still down')
  host.isDown = false
  host.add(OTHER_ID, { title: 'Second' })
  await tab.press('Try again')
  assert.doesNotMatch(tab.text(), /DSH did not answer/)
  assert.ok(tab.has('strong', 'Second'))
  assert.equal(focusOf(tab), 'Artifacts')
})

test('TB-12: a wish for the focus is used at its press or never', async () => {
  const host = hostWith()
  const { mountTab } = await start({ host })
  const tab = await mountTab({ params: { id: ID, version: 1 } })
  tab.root.focus(tab.find('button')[0])
  await tab.open({ id: ID, version: 1 })
  assert.equal(focusOf(tab), 'Plan', 'the artifact was on view already')
  tab.root.unmount()
  const again = await mountTab({ signal: tab.signal, revision: 2, params: { id: ID, version: 1 } })
  assert.equal(again.root.focused(), undefined)

  // A delete that ends while the tab is hidden.
  const held = hostWith()
  const answers = hold(held, 'delete')
  const other = await start({ host: held })
  const hidden = await other.mountTab({ params: { id: ID } })
  await hidden.press('Delete')
  await hidden.press('Delete for good')
  hidden.root.unmount()
  await answers.release(0)
  const shown = await other.mountTab({ signal: hidden.signal, params: { id: ID } })
  assert.match(shown.text(), /Nothing here yet/)
  assert.equal(shown.root.focused(), undefined)
})

test('TB-18: after Cancel the focus is on the button that asked', async () => {
  const host = hostWith({}, { versions: 2 })
  host.broken = [{ id: OTHER_ID, damaged: true }]
  const { mountTab } = await start({ host })
  const tab = await mountTab()
  await tab.press(/^All/)
  await tab.press('Delete')
  assert.equal(tab.root.focused().props.role, 'group')
  await tab.press('Cancel')
  assert.equal(focusOf(tab), 'Delete')
  await tab.press('Plan')
  await tab.choose(1)
  for (const name of ['Restore', 'Delete']) {
    await tab.press(name)
    assert.equal(tab.root.focused().props.role, 'group')
    await tab.press('Cancel')
    assert.equal(focusOf(tab), name)
  }
})

test('TB-18: after a restore, done or refused, the focus is on what came of it', async () => {
  const host = hostWith({}, { versions: 2 })
  const { mountTab } = await start({ host })
  const tab = await mountTab({ params: { id: ID, version: 1 } })
  await tab.press('Restore')
  await tab.press('Restore version 1')
  assert.match(focusOf(tab), /version 3 is the newest now/)
  await tab.choose(2)
  await tab.press('Restore')
  host.failures.restore = { code: 'store-full', status: 507 }
  await tab.press('Restore version 2')
  assert.match(focusOf(tab), /no more space for pages/)
  host.failures.delete = { code: 'store-busy', status: 503 }
  await tab.press('Delete')
  await tab.press('Delete for good')
  assert.match(focusOf(tab), /Another change is being saved/)
})

test('TB-18: the note of Download gets the focus and gives it back', async () => {
  const { mountTab } = await start({ host: hostWith() })
  const tab = await mountTab({ params: { id: ID } })
  await tab.press('Download')
  assert.equal(tab.root.focused().props['aria-label'], 'Download')
  assert.match(focusOf(tab), /fewer protections/)
  await tab.press('Cancel')
  assert.equal(focusOf(tab), 'Download')
  await tab.press('Download')
  await tab.press('Download the file')
  await tab.press('Cancel')
  assert.deepEqual([tab.root.focused().type, focusOf(tab)], ['a', 'Download'])
})

test('TB-18: "Show page", "Show the newest" and "Check again" leave the focus on the screen and outside the page', async () => {
  const host = hostWith({ pageAllowed: true }, { versions: 2 })
  const { mountTab } = await start({ host })
  const tab = await mountTab({ params: { id: ID, version: 1 } })
  await tab.press('Show the newest')
  assert.equal(tab.root.focused().type, 'select')
  await tab.set({ isVisible: false })
  await tab.set({ isVisible: true })
  await tab.press('Show page')
  assert.ok(tab.frame())
  assert.equal(focusOf(tab), 'Page')

  const off = await start({ host: createHost({ part: 'off' }) })
  const offTab = await off.mountTab()
  off.host.status.parts.artifacts = 'on'
  await offTab.press('Check again')
  assert.ok(offTab.root.focused())
})

test('TB-18: "Try again" for the versions and the code leaves the focus on the screen', async () => {
  const host = hostWith()
  host.failures.meta = { code: 'store-busy', status: 503 }
  const { mountTab } = await start({ host })
  const tab = await mountTab({ params: { id: ID } })
  delete host.failures.meta
  host.failures.source = { code: 'store-busy', status: 503 }
  await tab.press('Try again')
  assert.equal(focusOf(tab), 'Plan')
  delete host.failures.source
  await tab.press('Try again')
  assert.ok(tab.find('pre').length === 1)
  assert.equal(focusOf(tab), 'Plan')
})

test('a restore that ends while another artifact is on view says nothing there and leaves its question', async () => {
  const host = hostWith({}, { versions: 2 })
  host.add(OTHER_ID, { title: 'Second' })
  const answers = hold(host, 'restore')
  const { mountTab } = await start({ host })
  const tab = await mountTab({ params: { id: ID, version: 1 } })
  await tab.press('Restore')
  await tab.press('Restore version 1')
  await tab.open({ id: OTHER_ID })
  await tab.press('Delete')
  await answers.release(0)
  assert.equal(host.artifacts.get(ID).versions.length, 3)
  assert.ok(tab.has('h2', 'Second'))
  assert.doesNotMatch(tab.text(), /newest now/)
  assert.ok(tab.buttons().includes('Delete for good'))
  assert.equal(tab.root.focused().props.role, 'group')
})

test('a part that DSH refused gives its notes and not the advice to switch it on', async () => {
  const host = createHost({ part: 'off' })
  const off = await (await start({ host })).mountTab()
  assert.match(off.text(), /set artifacts\.enabled to true/)
  assert.doesNotMatch(off.text(), /Notes from DSH/)
  host.status.isSwitchedOn = true
  host.status.warnings = ['DSH did not accept the routes of the plugin, so the part is off.\u202e', 7]
  const refused = await (await start({ host })).mountTab()
  assert.doesNotMatch(refused.text(), /artifacts\.enabled/)
  assert.match(refused.text(), /Notes from DSH:DSH did not accept the routes of the plugin, so the part is off\.\[U\+202E\]$/)
})

test('a small page is given in bytes', async () => {
  const host = hostWith()
  const { mountTab } = await start({ host })
  for (const [bytes, text] of [[1, '1 byte'], [12, '12 bytes'], [1023, '1023 bytes'], [1024, '1 KB']]) {
    host.artifacts.get(ID).versions[0].bytes = bytes
    assert.ok((await mountTab()).text().includes(` · ${text} · `), text)
  }
})

test('TB-12: a restore or delete that ends late leaves the focus where the user went meanwhile', async () => {
  for (const [route, button, sure] of [['restore', 'Restore', 'Restore version 1'], ['delete', 'Delete', 'Delete for good']]) {
    const host = hostWith({}, { versions: 2 })
    const held = hold(host, route)
    const { mountTab, document } = await start({ host })
    document.body = {}
    const tab = await mountTab({ params: { id: ID, version: 1 } })
    await tab.press(button)
    await tab.press(sure)
    document.activeElement = { name: 'the message box of the chat' }
    await held.release(0)
    assert.equal(focusOf(tab), undefined, route)
    document.activeElement = document.body
    assert.equal(tab.has('button', sure), false)
  }
})

test('an error of the code view stays with its button while the text is asked for again', async () => {
  const host = hostWith()
  const source = hold(host, 'source')
  const { mountTab, clock } = await start({ host })
  const tab = await mountTab({ isRunning: true, params: { id: ID } })
  await source.release(0)
  host.addVersion(ID)
  host.failures.source = { code: 'store-busy', status: 503 }
  await clock.pass(5000)
  await source.release(1)
  assert.equal(tab.has('button', 'Try again'), true)
  await clock.pass(5000)
  await settle()
  assert.equal(source.count(), 3, 'asked again, and the answer is on its way')
  assert.equal(tab.has('button', 'Try again'), true)
})

test('TB-18: the steps of page errors keep the focus on the screen, and a new error does not move it', async () => {
  const tab = await openPage({ answer: false })
  tab.root.focus(tab.find('button', 'Code')[0])
  await tab.say(errorOf('x'))
  assert.equal(textOf(tab.root.focused()), 'Code')
  await tab.press('Review errors')
  assert.equal(tab.root.focused().props['aria-label'], 'Text for the message box')
  await tab.press('Add to message')
  assert.equal(textOf(tab.root.focused()), 'Add to message')
  await tab.press('Close')
  assert.equal(textOf(tab.root.focused()), 'Review errors')
})
