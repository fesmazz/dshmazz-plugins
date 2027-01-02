import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { CODES } from '../src/codes.js'
import { errorOf, openPage } from './helpers/client-errors.js'
import { ID, OTHER_ID, createHost, resultOf, runningCall, start } from './helpers/client-dsh.js'

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const dictionaries = async () => (await start()).dictionaries.get('dsh-artifacts')
const placeholders = (text) => [...text.matchAll(/\{\w+\}/g)].map(([name]) => name).sort()

test('TB-15: both languages have the same texts with the same gaps', async () => {
  const { en, pt, ...others } = await dictionaries()
  assert.deepEqual(others, {})
  assert.deepEqual(Object.keys(pt), Object.keys(en))
  for (const [key, text] of Object.entries(en)) {
    assert.ok(text.length > 0 && pt[key].length > 0, key)
    assert.deepEqual(placeholders(pt[key]), placeholders(text), key)
    if (!['engine.gecko'].includes(key)) assert.notEqual(pt[key], text, key)
  }
})

test('TB-15: every text that the code names exists, and every text is used', async () => {
  const { en } = await dictionaries()
  const code = SOURCE.slice(SOURCE.indexOf('// ---- text from outside ----'))
  const named = [...code.matchAll(/'([a-z]+(?:[.-][a-z-]+)*)'/g)].map(([, key]) => key)
  const families = [...code.matchAll(/`(part|engine|card|error|state|problem)\.\$\{/g)].map(([, family]) => family)
  assert.deepEqual([...new Set(families)].sort(), ['card', 'engine', 'error', 'part', 'problem', 'state'])
  const isUsed = (key) => named.includes(key) || families.includes(key.split('.')[0])
  assert.deepEqual(Object.keys(en).filter((key) => !isUsed(key)), [])
  for (const [, key] of code.matchAll(/\bt\('([^']+)'/g)) assert.ok(Object.hasOwn(en, key), key)
})

test('every code that a route of the tab can give has its own text', async () => {
  const { en } = await dictionaries()
  const byTool = ['bad-input', 'no-workspace', 'text-not-found', 'text-not-unique', 'text-overlap', 'cancelled', 'name-taken', 'part-off', 'asset-refused', 'library-unknown']
  const isOfBrowser = (code) => /^(?:browser|net)-/.test(code)
  for (const code of CODES) assert.equal(Object.hasOwn(en, `error.${code}`), !byTool.includes(code) && !isOfBrowser(code), code)
  // The status names these; the others go only to the agent.
  const byGuard = ['browser-not-ready', 'browser-output-folder', 'browser-tool-denied', 'browser-argument-denied']
  for (const code of CODES) assert.equal(Object.hasOwn(en, `problem.${code}`), (isOfBrowser(code) && !byGuard.includes(code)) || ['part-off', 'store-place-unsafe'].includes(code), code)
})

/** Brings the tab and the card into each state and gives the text of it. */
async function textsOf(language) {
  const texts = {}
  const show = async (name, options, prepare = () => {}, act = async () => {}) => {
    const host = createHost(options)
    prepare(host)
    const dsh = await start({ host, language })
    const tab = await dsh.mountTab()
    await act(tab, host)
    texts[name] = tab.text()
  }
  const add = (host) => host.add(ID, { title: 'X', versions: 2 })
  const open = (tab) => tab.open({ id: ID })
  for (const part of ['off', 'name-taken', 'store-place-unsafe']) await show(part, { part })
  await show('refused', { part: 'off' }, (host) => Object.assign(host.status, { isSwitchedOn: true, warnings: ['a note'] }))
  await show('nothing yet', {})
  await show('only elsewhere', {}, (host) => host.add(OTHER_ID, { here: false }))
  await show('no answer', {}, (host) => { host.isDown = true })
  for (const engine of ['chromium', 'gecko', 'webkit', 'unknown']) await show(`engine ${engine}`, { engine }, add)
  await show('engine, one page', {}, add, open)
  await show('deleted meanwhile', {}, () => {}, open)
  for (const code of ['damaged', 'newer-format']) await show(code, {}, (host) => { host.failures.meta = { code, status: 409 } }, open)
  await show('store full', {}, (host) => { host.totalBytes = host.maxBytes })
  await show('page', { pageAllowed: true, openWays: ['preconnect', 'webrtc'] }, add, open)
  const SHOWN = { allowedPorts: [5173], allowedHosts: [{ host: 'a.example', port: 443 }], decisions: [{ decision: 'refused', host: 'b.example', port: 80, code: 'net-denied' }] }
  await show('browser checking', {}, (host) => host.setBrowser('checking', SHOWN))
  await show('browser on', {}, (host) => host.setBrowser('on', { ...SHOWN, version: 'Chrome 1' }))
  await show('browser on, nothing listed', {}, (host) => host.setBrowser('on'))
  for (const code of [...CODES.filter((code) => code.startsWith('browser-')), 'part-off', 'store-place-unsafe']) {
    // Codes that only the agent gets look like an unknown one here.
    if (['browser-not-ready', 'browser-output-folder', 'browser-tool-denied', 'browser-argument-denied'].includes(code)) continue
    await show(code, {}, (host) => host.setBrowser('refused', { code, message: 'english note' }))
  }
  await show('browser, unknown code', {}, (host) => host.setBrowser('refused', { code: 'x' }))
  for (const code of CODES.filter((code) => code.startsWith('net-'))) await show(code, {}, (host) => host.setBrowser('on', { decisions: [{ decision: 'refused', host: 'b.example', port: 80, code }] }))
  await show('part off, browser too', { part: 'off' }, (host) => host.setBrowser('refused', { code: 'part-off', message: 'english note' }))
  const openCompare = async (tab) => {
    await open(tab)
    await tab.press(language === 'en' ? 'Compare' : 'Comparar')
  }
  const withSources = (one, two) => (host) => { add(host); host.sources = { 1: one, 2: two } }
  await show('compare', {}, withSources('1\n2\n3\n4\n5\n6', '1\n2\n3\n4\n5\n7'), openCompare)
  await show('compare, the same', {}, withSources('a', 'a'), openCompare)
  await show('compare, line ends', {}, withSources('a\r\nb', 'a\nb'), openCompare)
  await show('compare, too long', {}, withSources('a\n'.repeat(20_000), 'b'), openCompare)
  await show('compare, cut', {}, withSources('a'.repeat(300_001), 'b'), openCompare)
  await show('libraries and images', {}, (host) => {
    add(host)
    Object.assign(host.artifacts.get(ID).versions[1], { libraries: [{ name: 'chart', version: '4.6.4' }], assets: [{ name: 'logo', type: 'png', bytes: 2048 }] })
  }, open)
  const word = (en, pt) => (language === 'en' ? en : pt)
  for (const answer of [true, false]) {
    const tab = await openPage({ language, answer })
    await tab.say(errorOf('x'))
    texts.errors = tab.text()
    await tab.press(word('Review errors', 'Ver erros'))
    texts.review = tab.text()
    await tab.press(word('Add to message', 'Adicionar à mensagem'))
    texts[answer ? 'added' : 'refused quote'] = tab.text()
    if (!answer) await tab.press(word('Copy', 'Copiar'))
    if (!answer) texts['not copied'] = tab.text()
  }
  const host = createHost()
  add(host)
  const dsh = await start({ host, language })
  texts.working = dsh.mountCard(runningCall).text()
  texts.created = dsh.mountCard(resultOf({ ok: true, action: 'create', id: ID, version: 1, title: 'X' })).text()
  for (const action of ['preview', 'report']) texts[action] = dsh.mountCard(resultOf({ ok: true, action, id: ID, version: 1 })).text()
  texts.failed = dsh.mountCard(resultOf(undefined, { isError: true, content: [] })).text()
  // A route that never answers: the state while it loads.
  const slow = createHost()
  slow.fetch = () => new Promise(() => {})
  texts.loading = (await (await start({ host: slow, language })).mountTab()).text()
  return texts
}

test('every state has a text in both languages, and no key shows through', async () => {
  const [en, pt] = [await textsOf('en'), await textsOf('pt')]
  for (const [name, text] of Object.entries(en)) {
    assert.ok(text.length > 5, name)
    assert.notEqual(pt[name], text, name)
    for (const shown of [text, pt[name]]) assert.doesNotMatch(shown, /\b(?:part|engine|list|row|errors?|card|page|version|compare|view|problem|state)\.[a-z]|\{\w+\}/, name)
  }
  assert.equal(new Set(Object.values(en)).size, Object.keys(en).length, 'no two states look the same')
})

test('EN-4: both languages say that pages are hidden until the test has passed here, and what is possible meanwhile', async () => {
  const [en, pt] = [await textsOf('en'), await textsOf('pt')]
  assert.match(en['engine webkit'], /hidden here until the safety test has passed for this browser \(Safari.*Meanwhile, you can read the code/s)
  assert.match(en['engine, one page'], /hidden in this browser until the safety test has passed/)
  assert.match(pt['engine, one page'], /oculta neste navegador até que o teste de segurança passe/)
  for (const text of [en['engine, one page'], pt['engine, one page']]) assert.doesNotMatch(text, /Meanwhile|Enquanto isso/, 'the long note is in the list only')
  assert.match(pt['engine webkit'], /continuam ocultas aqui até que o teste de segurança passe neste navegador \(Safari.*Enquanto isso, você pode ler o código/s)
})

test('EN-5: the ways that are open are named', async () => {
  const [en, pt] = [await textsOf('en'), await textsOf('pt')]
  assert.match(en.page, /in these ways: preconnect, webrtc\./)
  assert.match(pt.page, /destas formas: preconnect, webrtc\./)
  const { mountTab } = await start({ host: Object.assign(createHost({ pageAllowed: true })) })
  const tab = await mountTab()
  assert.doesNotMatch(tab.text(), /in these ways/)
})

test('another language gets English', async () => {
  const { tabs } = await start({ language: 'zh' })
  assert.equal(tabs[0].title(), 'Artifacts')
  assert.equal((await start({ language: 'pt' })).tabs[0].title(), 'Artefatos')
})
