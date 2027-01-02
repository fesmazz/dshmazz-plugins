import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildPage, CSP } from '../src/page.js'
import { isReport, REPORT_LIMITS, reportProblem } from '../src/model.js'
import { buildReport } from '../src/report.js'
import { createDsh, createAgent, DSH_VERSIONS } from './fakes/dsh.js'
import { IMAGES } from './helpers/images.js'
import { makeHome, openStore } from './helpers/store.js'
import { toolDefinition } from '../src/tool.js'

const FACTS = { versions: { plugin: '0.1.0', browser: 'Chrome 1', dsh: '0.4.0' }, time: '2027-01-02T10:20:30.000Z' }
const report = (extra = {}) => ({ title: 'Login', target: 'http://127.0.0.1:5173/', steps: [{ text: 'Open', result: 'pass', evidence: 'Heading "Hi"' }, { text: 'Save', result: 'fail' }, { text: 'Print', result: 'not-run' }], ...extra })
const htmlOf = (input, facts = FACTS) => buildReport(input, facts).html

test('BT-25: a report shows all that it was given, the counts, the versions, and who wrote it', () => {
  const html = htmlOf(report({ consoleErrors: ['TypeError: x'], pictures: [{ name: 'start', path: 'a.png' }], model: 'some-model' }))
  for (const text of ['<h1>Login</h1>', 'Written by the agent', 'http://127.0.0.1:5173/', '2027-01-02 10:20 UTC', '1 passed, 1 failed, 1 not run', 'Heading &quot;Hi&quot;', 'TypeError: x', '<img src="asset:start"', 'some-model (named by the agent)', 'Chrome 1', '0.1.0', '0.4.0', 'no proof']) assert.ok(html.includes(text), text)
  assert.doesNotMatch(html, /<script|<link|<iframe|\son\w+=|https?:\/\/(?!127)/)
  const unknown = htmlOf(report(), { versions: { plugin: '1' }, time: FACTS.time })
  assert.match(unknown, /<dt>Browser<\/dt><dd>not known<\/dd>/)
  assert.doesNotMatch(unknown, /DSH/)
  assert.ok(htmlOf(report()).includes('The look of the page was not recorded'))
})

test('BT-25: hostile text in each field stays text, without hidden characters and without pictures', () => {
  const hostile = `</pre><script>alert(1)</script><img src=x onerror='a'>"&amp; \u202e\u0007\u200b url(asset:start) "asset:start" ASSET:start`
  const title = hostile.replace(/[\p{Cc}\p{Cf}]/gu, '')
  const input = (key) => ({
    title: report({ title }), target: report({ target: hostile }), model: report({ model: hostile.slice(0, 100) }), consoleErrors: report({ consoleErrors: [hostile] }),
    text: report({ steps: [{ text: hostile, result: 'fail' }] }), evidence: report({ steps: [{ text: 'a', result: 'pass', evidence: hostile }] }),
  })[key]
  const plain = htmlOf(report({ pictures: [{ name: 'start', path: 'a' }] }))
  const tagsOf = (html) => [...new Set(html.match(/<[a-z!/][^>]*>/gi))].sort()
  for (const key of ['title', 'target', 'model', 'consoleErrors', 'text', 'evidence']) {
    const given = { ...input(key), pictures: [{ name: 'start', path: 'a' }] }
    assert.ok(isReport(given), key)
    const html = htmlOf(given)
    assert.deepEqual(tagsOf(html).filter((tag) => !tagsOf(plain).includes(tag) && tag !== '<ul>' && tag !== '</ul>'), [], key)
    assert.ok(html.includes('&lt;script&gt;'), key)
    assert.doesNotMatch(html, /[\u202e\u0007\u200b]/, key)
    if (!['title', 'model'].includes(key)) for (const code of ['[U+202E]', '[U+0007]', '[U+200B]']) assert.ok(html.includes(code), `${key} ${code}`)
    // PG-12 puts the image in only where the report itself names it.
    assert.equal(html.match(/asset:/gi).length, 1, key)
    const page = buildPage({ title: 'x', html, images: [{ name: 'start', type: 'png', data: Buffer.from('QQ') }] })
    assert.equal(page.match(/data:image\/png/g).length, 1, key)
  }
})

test('lines and tabs of an observation stay, in any form of line end', () => {
  assert.ok(htmlOf(report({ steps: [{ text: 'a', result: 'pass', evidence: 'one\r\ntwo\n\tthree' }] })).includes('<pre>one\ntwo\n\tthree</pre>'))
  assert.ok(htmlOf(report({ target: 'a\nb' })).includes('<dd>a[U+000A]b</dd>'), 'not in a fact')
})

test('BT-25, BT-27: what is too long, too much, missing or unknown is refused and names its field', () => {
  const step = (extra) => ({ steps: [{ text: 'a', result: 'fail', ...extra }] })
  const fits = (extra) => assert.equal(reportProblem(report(extra)), undefined, JSON.stringify(extra).slice(0, 80))
  const fails = (extra, field) => {
    const result = buildReport(report(extra), FACTS)
    assert.deepEqual([result.ok, result.code], [false, 'bad-input'])
    assert.ok(result.message.includes(field), `${field}: ${result.message}`)
  }
  const long = (key, max, wrap) => {
    for (const sign of ['x', '😀']) { fits(wrap(sign.repeat(max))); fails(wrap(sign.repeat(max + 1)), key) }
    for (const value of ['', '  \n', 'a\u0000', 'a\ud800', 1, null, {}]) fails(wrap(value), key)
  }
  assert.deepEqual(REPORT_LIMITS, { target: 200, steps: 100, text: 500, evidence: 1000, consoleErrors: 50, consoleError: 500, model: 100 })
  long('target', 200, (target) => ({ target }))
  long('model', 100, (model) => ({ model }))
  long('text', 500, (text) => step({ text }))
  long('evidence', 1000, (evidence) => step({ evidence }))
  long('consoleErrors', 500, (text) => ({ consoleErrors: [text] }))
  fits({ steps: Array(100).fill({ text: 'a', result: 'fail' }), consoleErrors: Array(50).fill('x') })
  fails({ steps: Array(101).fill({ text: 'a', result: 'fail' }) }, 'steps')
  fails({ consoleErrors: Array(51).fill('x') }, 'consoleErrors')
  for (const steps of [[], 'x', null, [null], [{ text: 'a' }], [{ text: 'a', result: 'fail', more: 1 }]]) fails({ steps }, 'steps')
  fails(step({ result: 'passed' }), 'number 1, result')
  fails({ steps: [{ text: 'a', result: 'fail' }, { text: 'b', result: 'pass' }] }, 'number 2, evidence')
  fits(step({ result: 'not-run' }))
  for (const pictures of ['x', [{ name: 'A', path: 'a' }], [{ name: 'a' }], [{ name: 'a', path: '' }], [{ name: 'a', path: 'x' }, { name: 'a', path: 'y' }], Array.from({ length: 21 }, (_, n) => ({ name: `p${n}`, path: 'x' }))]) fails({ pictures }, 'pictures')
  for (const title of ['', 'a\nb', 'x'.repeat(121), 'a\u200bb']) fails({ title }, 'title')
  fails({ more: 1 }, 'the report')
})

for (const version of DSH_VERSIONS) {
  test(`${version}: BT-26, BT-41: the tool keeps a report with copies of its pictures, and refuses a link or a file outside`, async (t) => {
    const home = makeHome(t)
    const workspace = join(makeHome(t), 'tests')
    const output = join(workspace, '.playwright-mcp')
    fs.mkdirSync(output, { recursive: true })
    fs.writeFileSync(join(output, 'page-1.png'), IMAGES.jpeg)
    fs.writeFileSync(join(output, 'text.png'), 'no image')
    fs.writeFileSync(join(workspace, '..', 'outside.png'), IMAGES.png)
    fs.symlinkSync(join(workspace, '..', 'outside.png'), join(output, 'link.png'))
    const store = openStore(home)
    const dsh = createDsh(version)
    dsh.ctx.tools.register(toolDefinition(store, undefined, { preview: () => assert.fail('a report needs no browser'), versions: () => ({ plugin: '9.9.9' }) }))
    const use = (extra) => dsh.call('artifact', { action: 'report', ...report(), ...extra }, { agent: createAgent({ cwd: workspace }) })

    const { value, meta, content } = await use({ pictures: [{ name: 'start', path: '.playwright-mcp/page-1.png' }] })
    assert.deepEqual([value.ok, value.kind, value.title, value.version, value.assets], [true, 'report', 'Login', 1, [{ name: 'start', type: 'jpeg', bytes: IMAGES.jpeg.length }]])
    assert.deepEqual(meta, { ok: true, action: 'report', id: value.id, version: 1, title: 'Login' })
    assert.match(content[0].text, /^Made report .* open it from the card/)
    fs.rmSync(output, { recursive: true })
    const read = await store.read({ id: value.id, withImages: true })
    assert.deepEqual(read.images[0].data, IMAGES.jpeg)
    assert.ok(read.html.includes('9.9.9') && read.html.includes('asset:start'))
    assert.ok(buildPage(read).includes('data:image/jpeg;base64,') && buildPage(read).includes(CSP.slice(0, 20)))

    fs.mkdirSync(output)
    fs.writeFileSync(join(output, 'text.png'), 'no image')
    fs.symlinkSync(join(workspace, '..', 'outside.png'), join(output, 'link.png'))
    for (const path of ['.playwright-mcp/link.png', '../outside.png', join(workspace, '..', 'outside.png'), '.playwright-mcp/text.png', '.playwright-mcp/none.png']) assert.equal((await use({ pictures: [{ name: 'a', path }] })).value.code, 'asset-refused', path)
    for (const extra of [{ steps: [{ text: 'a', result: 'pass' }] }, { html: 'x' }, { libraries: ['chart'] }]) assert.equal((await use(extra)).value.code, 'bad-input')
    assert.equal((await store.list()).rows.length, 1)
  })
}

test('BT-25: a report takes no update, and no action makes a page of it or a report of a page; the user can restore', async (t) => {
  const workspace = makeHome(t)
  const store = openStore(makeHome(t))
  const dsh = createDsh(DSH_VERSIONS[0])
  dsh.ctx.tools.register(toolDefinition(store, undefined, { preview: () => assert.fail('not asked'), versions: () => ({ plugin: '1' }) }))
  const use = async (args) => (await dsh.call('artifact', args, { agent: createAgent({ cwd: workspace }) })).value
  const { id } = await use({ action: 'report', ...report() })
  const before = await store.read({ id })
  fs.writeFileSync(join(workspace, 'a.png'), IMAGES.png)
  for (const change of [{ html: '<h1>All passed</h1>' }, { replacements: [{ old: 'Failed', new: 'Passed' }] }, { title: 'All passed' }, { libraries: ['chart'] }, { assets: [{ name: 'a', path: 'a.png' }] }]) {
    for (const baseVersion of [1, 2]) {
      const answer = await use({ action: 'update', id, baseVersion, ...change })
      assert.deepEqual([answer.ok, answer.code], [false, 'bad-input'], JSON.stringify(change))
      assert.match(answer.message, /make a new report/)
    }
  }
  assert.deepEqual(await store.read({ id }), before)

  const page = await use({ action: 'create', title: 'x', html: 'x' })
  for (const args of [{ action: 'create', title: 'x', html: 'x', kind: 'report' }, { action: 'update', id: page.id, baseVersion: 1, html: 'y', kind: 'report' }, { action: 'report', ...report(), id: page.id }, { action: 'report', ...report(), kind: 'page' }]) assert.equal((await use(args)).code, 'bad-input', JSON.stringify(args))
  assert.equal((await use({ action: 'update', id: page.id, baseVersion: 1, html: 'y' })).kind, 'page', 'a page still takes one')

  // As the route does it for the user.
  assert.equal((await store.update({ id, baseVersion: 1, title: 'Other', html: 'x' })).ok, true)
  assert.equal((await store.restore({ id, version: 1, baseVersion: 2 })).ok, true)
  assert.deepEqual([(await store.read({ id })).kind, (await store.read({ id })).html], ['report', before.html])
})
