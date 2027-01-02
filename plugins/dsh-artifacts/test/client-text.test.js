import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { ID, OTHER_ID, createHost, resultOf, start } from './helpers/client-dsh.js'
import { errorOf, openPage } from './helpers/client-errors.js'
import { textOf } from './helpers/client-react.js'

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const HOSTILE = '<img src=x onerror=alert(1)>{id} \u202eevil\u0007\u2066'
const HOSTILE_SHOWN = '<img src=x onerror=alert(1)>{id} [U+202E]evil[U+0007][U+2066]'
/** What the browser can load or run: only what this plugin wrote itself. */
const KNOWN = new Set(['div', 'span', 'p', 'h2', 'strong', 'bdi', 'ul', 'li', 'button', 'a', 'label', 'select', 'option', 'pre', 'iframe'])

/** Only known elements, and every address is a route of this plugin. */
function assertPlain(view) {
  for (const node of view.all(() => true)) {
    assert.ok(KNOWN.has(node.type), node.type)
    for (const [name, value] of Object.entries(node.props)) {
      assert.notEqual(name, 'dangerouslySetInnerHTML')
      if (name === 'href' || name === 'src') assert.match(value, /^https:\/\/dsh\.example\.test\/api\/dsh-artifacts\/(?:page|download)\?id=[a-z2-7]{16}&v=\d+$/)
      if (typeof value === 'string' && name !== 'style') assert.ok(!value.includes('onerror'), `${name} holds text from outside`)
    }
  }
}

test('TB-3: client.js has no way to write HTML or to run a text', () => {
  assert.doesNotMatch(SOURCE, /innerHTML|InnerHTML|outerHTML|insertAdjacent|srcDoc|srcdoc|document\.write|javascript:|\beval\b|new Function|DOMParser|localStorage/)
  assert.equal(SOURCE.match(/h\('iframe'/g).length, 1)
  assert.equal(SOURCE.match(/fetch\(/g).length, 1)
})

test('TB-3, TB-17, T22: a hostile title, folder and source are shown as text with their hidden characters', async () => {
  for (const pageAllowed of [true, false]) {
    const host = createHost({ pageAllowed, openWays: [HOSTILE] })
    host.add(ID, { title: HOSTILE, folder: HOSTILE, versions: 2 })
    host.sources = { 1: `a\r\n\tb\u202e\rc\u2028d\ufeff\u{e0041}`, 2: HOSTILE }
    const { mountTab } = await start({ host })
    const tab = await mountTab()
    assertPlain(tab)
    assert.ok(tab.has('bdi', HOSTILE_SHOWN))
    await tab.press(/^All/)
    assert.equal(tab.find('bdi', HOSTILE_SHOWN).length, 2, 'title and folder')
    await tab.press(HOSTILE_SHOWN)
    assertPlain(tab)
    assert.ok(tab.has('bdi', HOSTILE_SHOWN))
    if (pageAllowed) await tab.press('Code')
    assert.equal(textOf(tab.find('pre')[0]), HOSTILE_SHOWN)
    await tab.choose(1)
    assert.equal(textOf(tab.find('pre')[0]), 'a\n\tb[U+202E][U+000D]c[U+2028]d[U+FEFF][U+E0041]')
    await tab.press('Restore')
    assertPlain(tab)
    assert.equal(tab.find('strong', HOSTILE_SHOWN).length, 1)
  }
})

test('joiners of scripts and emoji are left alone', async () => {
  const host = createHost()
  const title = 'می\u200cخواهم 👩\u200d💻'
  host.add(ID, { title })
  const { mountTab } = await start({ host })
  assert.ok((await mountTab()).has('bdi', title))
})

test('TB-17: the card shows a hostile title and message as text, cut to size', async () => {
  const { mountCard } = await start()
  const made = mountCard(resultOf({ ok: true, action: 'create', id: ID, version: 1, title: HOSTILE }))
  assertPlain(made)
  assert.ok(made.has('bdi', HOSTILE_SHOWN))
  const failed = mountCard(resultOf(undefined, { isError: true, content: [{ type: 'text', text: HOSTILE + 'x'.repeat(5000) }] }))
  assertPlain(failed)
  assert.ok(failed.text().includes(HOSTILE_SHOWN))
  assert.ok(failed.text().length < 700)
})

test('a code of a route that is no known code never reaches the screen', async () => {
  for (const code of [HOSTILE, 'constructor', '__proto__']) {
    const host = createHost()
    host.failures.list = { code, status: 500 }
    const { mountTab } = await start({ host })
    const tab = await mountTab()
    assert.match(tab.text(), /DSH did not accept this/)
    assert.ok(!tab.text().includes('evil'))
  }
})

test('rows and answers of a wrong shape are left out', async () => {
  const host = createHost()
  host.broken = [null, 'x', { id: '../x', damaged: true }, { id: OTHER_ID, damaged: true }]
  const { mountTab } = await start({ host })
  const tab = await mountTab()
  await tab.press(/^All/)
  assert.equal(tab.find('li').length, 1)
  host.artifacts.set(ID, { id: ID, versions: [] })
  host.failures.list = { code: 'store-busy', status: 503 }
  await tab.open({ id: ID })
  assert.match(tab.text(), /DSH did not accept this/)
})

test('TB-16, T21: title and warning stand above the page, outside the frame, in every state that shows one', async () => {
  const host = createHost({ pageAllowed: true })
  host.add(ID, { title: 'Sign in to DSH', versions: 3 })
  const { mountTab } = await start({ host })
  const tab = await mountTab({ params: { id: ID, version: 1 } })
  const check = (state) => {
    assert.ok(tab.frame(), state)
    const order = tab.all((node) => node.type === 'iframe' || (node.type === 'h2' && textOf(node) === 'Sign in to DSH') || textOf(node) === 'Made by the agent. Do not type passwords here').map(({ type }) => type)
    assert.deepEqual(order, ['h2', 'p', 'iframe'], state)
    assert.equal(tab.frame().children.length, 0)
  }
  check('an older version')
  await tab.press('Restore')
  check('the question before a restore')
  await tab.press('Restore version 1')
  check('after a restore')
  await tab.press('Download')
  check('the note about downloads')
  host.failures.delete = { code: 'store-busy', status: 503 }
  await tab.press('Delete')
  check('the question before a delete')
  await tab.press('Delete for good')
  check('a failure')
  host.isDown = true
  await tab.set({ isRunning: true })
  await tab.set({ isRunning: false })
  check('no connection')
})

test('a long source is cut, and the tab says where the rest is', async () => {
  const host = createHost()
  host.add(ID)
  host.sources = { 1: 'x'.repeat(300_001) }
  const { mountTab } = await start({ host })
  const tab = await mountTab({ params: { id: ID } })
  assert.equal(textOf(tab.find('pre')[0]).length, 300_001, 'with the mark of the cut')
  assert.match(tab.text(), /Only the start is shown/)
})

test('TB-3, T7: errors of a page and the comparison of versions stay text', async () => {
  const tab = await openPage({ title: HOSTILE, answer: false })
  await tab.say(errorOf(HOSTILE, 'console'))
  await tab.press('Review errors')
  await tab.press('Add to message')
  assertPlain(tab)
  assert.ok(tab.review().endsWith(`1. console: ${HOSTILE_SHOWN}\n${tab.review().split('\n').at(-1)}`))
  tab.host.sources = { 1: HOSTILE, 2: 'x' }
  await tab.press('Compare')
  assertPlain(tab)
  assert.ok(tab.find('span').some((node) => textOf(node) === `- ${HOSTILE_SHOWN}`))
})

test('the browser part: hostile hosts, messages and versions are text, and a wrong shape is left out', async () => {
  const host = createHost()
  const refused = (over) => ({ time: 't', decision: 'refused', host: 'b.example', port: 443, code: 'net-denied', ...over })
  host.setBrowser('refused', {
    code: HOSTILE, message: HOSTILE, version: HOSTILE, allowedPorts: [5173, '1', null, 70000, {}], allowedHosts: [{ host: HOSTILE, port: 443 }, null, { host: 1, port: 1 }, { host: 'x' }],
    decisions: [refused({ host: HOSTILE }), refused({ host: `${HOSTILE}2`, port: 0, code: '__proto__' }), refused({ decision: 'allowed', host: 'fine.example' }), null, { decision: 'refused' }, refused({ port: '443' })],
  })
  const { mountTab } = await start({ host })
  const tab = await mountTab()
  assertPlain(tab)
  for (const text of ['5173', `${HOSTILE_SHOWN}:443`, `${HOSTILE_SHOWN}2`]) assert.ok(tab.has('bdi', text), text)
  assert.ok(tab.text().includes('for an unknown reason'))
  assert.doesNotMatch(tab.text(), /fine\.example|b\.example|70000|[\u202e\u0007]/)
  for (const wrong of ['x', 7, [], undefined]) {
    host.status.browser = wrong
    const { mountTab: mountOther } = await start({ host })
    assert.doesNotMatch((await mountOther()).text(), /Browser tests/)
  }
  Object.assign(host.status, { browser: { allowedPorts: 'x', allowedHosts: 7, decisions: {} } })
  assert.match((await (await start({ host })).mountTab()).text(), /Browser tests.*nothing listed/s)
})
