import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CSP } from '../src/page.js'
import { ROUTES } from '../src/routes.js'
import { DSH_VERSIONS } from './fakes/dsh.js'
import { startPlugin } from './helpers/plugin.js'

const headersOf = (response, ...names) => names.map((name) => response.headers.get(name))

for (const version of DSH_VERSIONS) {
  test(`${version}: RT-6 and RT-10: every answer has no-store and nosniff, and none holds a full path`, async (t) => {
    const { get, post, use, workspace, home } = startPlugin(t, version)
    const title = 'Sales\u00e9 "x"; <b>'
    const { id } = (await use({ action: 'create', title, html: '<p>one</p>' })).value
    await use({ action: 'update', id, baseVersion: 1, html: 'two' })
    const answers = [await post('restore', { id, version: 1, baseVersion: 2 }), await post('delete', { id: 'a'.repeat(16) }), await post('delete', 'x'), await post('delete', { id }, {})]
    for (const { name } of ROUTES.filter(({ method }) => method === 'GET')) answers.push(await get(`${name}?id=${id}&v=1&session=session-1`), await get(`${name}?id=..&v=x`))
    assert.ok(answers.length > 15)
    for (const response of answers) {
      assert.deepEqual(headersOf(response, 'cache-control', 'x-content-type-options'), ['no-store', 'nosniff'], response.url)
      const text = await response.text()
      for (const path of [workspace, home]) assert.ok(!text.includes(path))
      if (!response.ok) assert.deepEqual(Object.keys(JSON.parse(text)), ['code', 'message'])
    }
  })

  test(`${version}: source is plain text that a browser shows without any right`, async (t) => {
    const { get, use } = startPlugin(t, version)
    const { id } = (await use({ action: 'create', title: 'x', html: '<script>1</script>' })).value
    assert.deepEqual(headersOf(await get(`source?id=${id}&v=1`), 'content-type', 'content-security-policy'), ['text/plain; charset=utf-8', "sandbox; default-src 'none'"])
    // The short text in place of a page has the same.
    assert.deepEqual(headersOf(await get(`page?id=${id}&v=1`), 'content-type', 'content-security-policy'), ['text/plain; charset=utf-8', "sandbox; default-src 'none'"])
  })

  test(`${version}: RT-8: the download name comes from the id, not from the title`, async (t) => {
    const { get, use } = startPlugin(t, version)
    const { id } = (await use({ action: 'create', title: '../x"; filename=y.exe', html: 'x' })).value
    const response = await get(`download?id=${id}&v=1`)
    assert.deepEqual(headersOf(response, 'content-disposition', 'content-security-policy', 'connection-allowlist', 'referrer-policy'), [`attachment; filename="artifact-${id}-v1.html"`, `${CSP}; frame-ancestors 'self'; sandbox allow-scripts`, '()', 'no-referrer'])
  })
}
