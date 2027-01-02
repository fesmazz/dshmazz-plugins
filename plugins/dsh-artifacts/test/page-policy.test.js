import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CSP as PROVEN, HEADER_CSP, MODES, outer } from '../../../docs/artifacts/evidence/frame-proof/probe.mjs'
import { buildPage, CSP, PAGE_HEADERS } from '../src/page.js'
import { DSH_VERSIONS } from './fakes/dsh.js'
import { startPlugin } from './helpers/plugin.js'

const PAGE = { title: 'Sales', html: '<h1>one</h1>' }

test('PG-1: the policy is the one of the frame proof', () => {
  assert.equal(CSP, PROVEN)
  for (const rule of ["default-src 'none'", "connect-src 'none'", "frame-src 'none'", "form-action 'none'", "base-uri 'none'"]) assert.ok(CSP.includes(rule), rule)
  assert.ok(MODES.length > 0 && typeof outer === 'function')
})

test('PG-2 to PG-4: the headers', () => {
  assert.deepEqual(PAGE_HEADERS, {
    'content-type': 'text/html; charset=utf-8', 'content-security-policy': `${CSP}; frame-ancestors 'self'; sandbox allow-scripts`, 'connection-allowlist': '()',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store',
  })
  assert.equal(PAGE_HEADERS['content-security-policy'], HEADER_CSP, 'the header of the frame proof')
  assert.ok(!buildPage(PAGE).includes('frame-ancestors'), 'a meta element ignores it')
})

test('PG-5: the policy stands in the document before any script, style or frame', () => {
  const page = buildPage(PAGE)
  const policy = page.indexOf(`<meta http-equiv="Content-Security-Policy" content="${CSP}">`)
  assert.ok(policy > 0)
  for (const tag of ['<script', '<style', '<iframe', '<title']) assert.ok(page.indexOf(tag) > policy, tag)
})

test('PG-6: one frame, and its sandbox allows scripts and nothing else', () => {
  const page = buildPage(PAGE)
  assert.deepEqual([...page.matchAll(/<iframe[^>]*?sandbox="([^"]*)"/g)].map(([, value]) => value), ['allow-scripts'])
  assert.equal(page.match(/<iframe/g).length, 1)
  assert.ok(!/allow-(?!scripts")/.test(page))
})

test('PG-14: the line is outside the frame, before it, and only our script hides it', () => {
  const page = buildPage(PAGE)
  const outside = page.replace(/srcdoc="[^"]*"/, '')
  const line = /<p id="line">(.*?)<\/p>/.exec(outside)[1]
  for (const text of ['Sales', 'Made by the agent. Do not type passwords here.', 'Feito pelo agente. Não digite senhas aqui.']) assert.ok(line.includes(text), text)
  assert.ok(page.indexOf('id="line"') < page.indexOf('<iframe'))
  // Without the script nothing else hides it.
  assert.ok(!/<p id="line"[^>]*(?:hidden|style)/.test(page))
  const [hider, relay, ...more] = [...outside.matchAll(/<script>([^]*?)<\/script>/g)].map(([, code]) => code)
  assert.ok(relay.includes('relayScript') && !relay.includes('hidden') && more.length === 0)
  assert.deepEqual([hider], ["if(window.parent!==window)document.getElementById('line').hidden=true"])
  assert.match(page, /body\{[^}]*overflow:hidden/)
})

test('PG-14: the script hides the line in a frame and leaves it in the top page', () => {
  const [, code] = /<script>(.*?)<\/script>/.exec(buildPage(PAGE))
  const run = (isFramed) => {
    const line = { hidden: false }
    const window = {}
    window.parent = isFramed ? {} : window
    new Function('window', 'document', code)(window, { getElementById: (id) => (id === 'line' ? line : undefined) })
    return line.hidden
  }
  assert.deepEqual([run(true), run(false)], [true, false])
})

test('PG-11: the same input gives the same document', () => {
  assert.equal(buildPage(PAGE), buildPage({ ...PAGE }))
})

for (const version of DSH_VERSIONS) {
  test(`${version}: PG-10: the download is the document of the builder`, async (t) => {
    const { use, get } = startPlugin(t, version)
    const { value } = await use({ action: 'create', ...PAGE })
    const response = await get(`download?id=${value.id}&v=1`)
    assert.equal(await response.text(), buildPage(PAGE))
    for (const [name, header] of Object.entries(PAGE_HEADERS)) assert.equal(response.headers.get(name), header, name)
  })
}
