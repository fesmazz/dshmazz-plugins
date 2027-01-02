import assert from 'node:assert/strict'
import { test } from 'node:test'
import vm from 'node:vm'
import { buildPage, MAX_IMAGE_NOTES, MAX_IMAGE_TEXT } from '../src/page.js'
import { registerRoutes } from '../src/routes.js'
import { createStatus } from '../src/status.js'
import { readConfig } from '../src/config.js'
import { shelf } from '../src/shelf.js'
import { createDsh, DSH_VERSIONS } from './fakes/dsh.js'
import { PROOF } from './helpers/proof.js'
import { image, makeHome, openStore, pageInput } from './helpers/store.js'

const decode = (text) => text.replaceAll('&quot;', '"').replaceAll('&amp;', '&')
const innerOf = (page) => decode(/ srcdoc="([^"]*)"/.exec(page)[1])
const bodyOf = (input) => innerOf(buildPage({ title: 'A', ...input })).replace(/^<!doctype html><script>[^]*?<\/script>/, '')
/** What the page reports as its first errors. */
const notesOf = (input) => JSON.parse(/"notes":(\[.*?\])\}\)<\/script>/.exec(innerOf(buildPage({ title: 'A', ...input })))[1])
const LOGO = { name: 'logo', type: 'png', data: Buffer.from('bytes') }
const DATA = `data:image/png;base64,${LOGO.data.toString('base64')}`

test('PG-13: a library stands before the artifact as one inline script, and its code is the same', () => {
  const chart = shelf.load({ name: 'chart', version: '4.6.4' })
  const body = bodyOf({ html: '<p>mine</p>', libraries: [chart] })
  const [, code] = /^<script>([^]*?)<\/script><p>mine<\/p>$/.exec(body)
  assert.ok(chart.code.includes('sourceMappingURL') && !code.includes('sourceMappingURL'))
  const context = vm.createContext({})
  vm.runInContext(code, context)
  assert.equal(context.Chart.version, '4.6.4')
})

test('PG-13: nothing in a library can end its script or hide the end of it', () => {
  const code = "var a = '</script><p>', b = '</SCRIPT >', c = '<!-- <script>', d = /<\\/script>|<!--/, e = `</ScRiPt`"
  const body = bodyOf({ html: 'mine', libraries: [{ code }] })
  assert.equal(body.match(/<\/script/gi).length, 1)
  assert.ok(!body.includes('<!--') && body.endsWith('</script>mine'))
  const context = vm.createContext({})
  vm.runInContext(body.slice('<script>'.length, -'</script>mine'.length), context)
  assert.deepEqual([context.a, context.b, context.c, context.d.test('<!--'), context.d.test('</script>'), context.e], ['</script><p>', '</SCRIPT >', '<!-- <script>', true, true, '</ScRiPt'])
})

test('PG-12: a name is replaced in quotes and in url(), and nowhere else', () => {
  const same = ['asset:logo', '"asset:other"', '"asset:logo.png"', '" asset:logo"', "'asset:logo\"", '"see asset:logo"', 'src=asset:logo ', 'url(asset:logo', 'url(x asset:logo)', '"asset:LOGO"', '"asset:__proto__"', '"ASSET:logo"']
  for (const html of same) assert.equal(bodyOf({ html, images: [LOGO] }), html, html)
  for (const [html, expected] of [
    ['<img src="asset:logo">', `<img src="${DATA}">`], ["i.src = 'asset:logo'", `i.src = '${DATA}'`], ['url(asset:logo)', `url(${DATA})`], ['URL( asset:logo )', `URL( ${DATA} )`], ['url("asset:logo")', `url("${DATA}")`],
    ['"asset:logo""asset:logo"', `"${DATA}""${DATA}"`],
  ]) assert.equal(bodyOf({ html, images: [LOGO] }), expected, html)
  assert.equal(bodyOf({ html: '"asset:logo"' }), '"asset:logo"', 'without images nothing changes')
})

test('PG-12: escaped quotes in a text of a script, and &quot; in url() of an attribute', () => {
  const script = 'box.innerHTML = "<img src=\\"asset:logo\\">"; other = \'<img src=\\\'asset:logo\\\'>\''
  const body = bodyOf({ html: script, images: [LOGO] })
  const context = vm.createContext({ box: {} })
  vm.runInContext(body, context)
  assert.deepEqual([context.box.innerHTML, context.other], [`<img src="${DATA}">`, `<img src='${DATA}'>`])
  assert.equal(bodyOf({ html: '<p style="background:url( &quot;asset:logo&quot; )">', images: [LOGO] }), `<p style="background:url( &quot;${DATA}&quot; )">`)
  const same = ['"asset:logo\\"', '\\"asset:logo\\\'', '\\\\\\"asset:logo\\\\\\"', '&quot;asset:logo&quot;', 'url(&quot;asset:logo)', 'url(asset:logo&quot;)', 'url(&quot;asset:logo&quot;', 'url(&quot; asset:logo&quot;)']
  for (const html of same) assert.equal(bodyOf({ html, images: [LOGO] }), html, html)
})

test('PG-12: an unknown name is told once as an error of the page, and only the first few', () => {
  assert.deepEqual(notesOf({ html: '"asset:logo" url(asset:logo)', images: [LOGO] }), [])
  const unknown = (name) => `The image ${name} is not one of this version, so asset:${name} shows nothing.`
  assert.deepEqual(notesOf({ html: '"asset:lgo" url(asset:lgo) "asset:b"', images: [LOGO], notes: ['first'] }), ['first', unknown('lgo'), unknown('b')])
  assert.deepEqual(notesOf({ html: '"asset:logo"' }), [unknown('logo')], 'also without any image')
  assert.equal(notesOf({ html: Array.from({ length: 50_000 }, (_, index) => `"asset:n${index}"`).join('') }).length, MAX_IMAGE_NOTES)
})

test('PG-12: each image gets its type, and title and libraries are left alone', () => {
  const page = buildPage({ title: '"asset:logo"', html: '"asset:b"', images: [LOGO, { name: 'b', type: 'webp', data: Buffer.from('b') }], libraries: [{ code: '"asset:logo"' }] })
  assert.ok(innerOf(page).endsWith('<script>"asset:logo"</script>"data:image/webp;base64,Yg=="'))
  assert.ok(!page.includes('image/png'))
})

test('uses of an image that would make the page endless stay as they are', () => {
  const data = Buffer.alloc(1024 * 1024)
  const page = buildPage({ title: 'A', html: '"asset:a"'.repeat(100_000), images: [{ name: 'a', type: 'png', data }] })
  assert.ok(page.length < MAX_IMAGE_TEXT + 3_000_000)
  assert.ok(page.includes('&quot;asset:a&quot;') && page.includes('data:image/png'))
  assert.deepEqual(notesOf({ html: '"asset:a"'.repeat(100), images: [{ name: 'a', type: 'png', data }] }), ['The image a is missing in some places: the page uses its images too often and would become too large.'])
})

test('a page of many starts of url() takes no long time', () => {
  const start = performance.now()
  for (const html of ['url('.repeat(1_000_000), `url(${' '.repeat(4_000_000)}`, '"asset:'.repeat(700_000), `url(asset:a${' '.repeat(4_000_000)}`, '\\'.repeat(4_000_000), 'url(&quot;asset:a'.repeat(200_000)]) buildPage({ title: 'A', html, images: [LOGO] })
  assert.ok(performance.now() - start < 5000)
})

for (const version of DSH_VERSIONS) {
  test(`${version}: page and download hold the same bytes, with the libraries and images of their version`, async (t) => {
    const store = openStore(makeHome(t))
    const { ctx, request } = createDsh(version)
    registerRoutes(ctx, { store, status: createStatus(readConfig({})), sessionOf: () => undefined, maxBytes: 1, engines: [PROOF] })
    const chart = { name: 'chart', version: '4.6.4' }
    const html = '<img src="asset:logo">'
    const { id } = await store.create(pageInput({ html, libraries: [chart, { name: 'gone', version: '1.0' }], assets: [image('logo', 'bytes')] }))
    await store.update({ id, baseVersion: 1, libraries: [], assets: [image('logo', 'other')] })
    const headers = { 'user-agent': 'Chrome/141.0.0.0' }
    const textOf = async (route, v) => (await request(`/api/dsh-artifacts/${route}?id=${id}&v=${v}`, { headers })).text()
    const first = await textOf('page', 1)
    assert.equal(first, await textOf('download', 1))
    const inner = innerOf(first)
    assert.ok(inner.endsWith(`</script><img src="${DATA}">`) && inner.includes('Chart.js v4.6.4'))
    // AS-8: the page is shown without the library that is not there, and says so.
    assert.ok(inner.includes('The library gone cannot be used: version 1.0 is not on the shelf of this plugin.'))
    const second = innerOf(await textOf('page', 2))
    assert.ok(!second.includes('Chart.js') && second.endsWith(`<img src="data:image/png;base64,${Buffer.from('other').toString('base64')}">`))
    assert.equal(await textOf('source', 1), html)
    const { versions } = JSON.parse(await textOf('meta', 1))
    assert.deepEqual(versions.map(({ libraries, assets }) => ({ libraries, assets })), [
      { libraries: [chart, { name: 'gone', version: '1.0' }], assets: [{ name: 'logo', type: 'png', bytes: 5 }] }, { libraries: [], assets: [{ name: 'logo', type: 'png', bytes: 5 }] },
    ])
  })
}
