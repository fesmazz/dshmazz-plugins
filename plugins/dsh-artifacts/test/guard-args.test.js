import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BROWSER_TOOLS, createGuard } from '../src/guard.js'

const guard = createGuard({ mode: 'test', state: () => ({ state: 'on' }), folderOf: () => ({ header: '/t' }), checkFolder: () => ({ ok: true }) })
const P = 'mcp__playwright-mcp__browser_'

test('BT-20: every filename and every path is denied, in every browser tool, and not repeated', () => {
  for (const name of BROWSER_TOOLS) {
    for (const args of [{ filename: 'secret.md' }, { filename: '' }, { filename: null }, { filename: ['secret'] }, { paths: ['/etc/secret'] }, { paths: [''] }, { paths: '/etc/secret' }, { paths: null }, { paths: { length: 0 } }]) {
      const answer = guard({ name, arguments: args })
      assert.match(answer ?? '', /^browser-argument-denied: /, `${name} ${JSON.stringify(args)}`)
      assert.ok(!answer.includes('secret'))
    }
    assert.equal(guard({ name, arguments: { paths: [] } }), undefined)
  }
})

test('BT-20, T18: an address starts with http:// or https://', () => {
  for (const tool of ['navigate', 'tabs']) {
    for (const url of ['http://127.0.0.1:5173/', 'https://example.com']) assert.equal(guard({ name: P + tool, arguments: { url } }), undefined, url)
    for (const url of [
      'file:///etc/passwd', 'FILE:///etc', ' http://x', 'about:blank', 'data:text/html,x', 'javascript:alert(1)', 'chrome://settings', 'view-source:http://x', 'view-source:file:///etc', 'blob:http://x', 'ftp://x', '//x', 'x', '', 'http:/x', 'httpx://x', '\thttps://x', 'x\nhttp://x', 1, null, ['http://x'], {},
    ]) assert.match(guard({ name: P + tool, arguments: { url } }) ?? '', /^browser-argument-denied: /, String(url))
  }
})

test('BT-23: code for the page passes as it is, because it reaches only what the page reaches', () => {
  assert.equal(guard({ name: `${P}evaluate`, arguments: { function: "() => fetch('file:///etc/passwd')" } }), undefined)
})
