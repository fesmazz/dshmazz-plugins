import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerRoutes, ROUTES } from '../src/routes.js'
import { DSH_VERSIONS } from './fakes/dsh.js'
import { ORIGIN, OWN, startPlugin } from './helpers/plugin.js'
import { rootOf, treeOf } from './helpers/store.js'

const CHANGING = ROUTES.filter(({ changes }) => changes)
const BODIES = { restore: (id) => ({ id, version: 1, baseVersion: 2 }), delete: (id) => ({ id }) }

/** An artifact with two versions, so that each changing route would do something. */
async function prepare(t, version) {
  const plugin = startPlugin(t, version)
  const { id } = (await plugin.use({ action: 'create', title: 'x', html: 'one' })).value
  await plugin.use({ action: 'update', id, baseVersion: 1, html: 'two' })
  return { ...plugin, id, tree: () => treeOf(rootOf(plugin.home)) }
}

test('the list of the changing routes is the one that these tests know', () => {
  assert.deepEqual(CHANGING.map(({ name }) => name), Object.keys(BODIES))
  assert.ok(ROUTES.every(({ method, changes }) => (method === 'POST') === changes))
})

test('RT-3: our own check refuses each foreign Origin, without the one of DSH before it', async () => {
  const routes = new Map()
  let calls = 0
  const changed = async () => { calls += 1; return { ok: true, id: 'x', version: 1 } }
  registerRoutes({ connection: { fetch: { register: (route) => { routes.set(route.path, route); return () => {} } } } }, { store: { restore: changed, remove: changed }, status: {}, sessionOf: () => undefined, maxBytes: 1 })
  const statusOf = async ({ path, name }, headers) => (await routes.get(path).fetch(new Request(`http://dsh.internal${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(BODIES[name]('x')) }))).status
  for (const route of CHANGING) {
    for (const origin of ['null', 'http://other.test', 'http://dsh.test:8080', 'http://sub.dsh.test', 'http://dsh.test.other.test', 'https://dsh.test:80', 'ftp://dsh.test', 'file://', 'http://dsh.test/', 'http://dsh.test/x', `http://a${'@'}dsh.test`, 'dsh.test', '', 'http://dsh.test, http://dsh.test']) {
      assert.equal(await statusOf(route, { host: 'dsh.test', origin }), 403, `${route.name} ${origin}`)
    }
    assert.equal(await statusOf(route, { host: 'dsh.test' }), 403)
    assert.equal(await statusOf(route, { origin: 'http://dsh.test' }), 403, 'no Host')
    assert.equal(calls, 0)
    // A default port may be written in `Host`, and an HTTPS proxy may stand in front.
    for (const [host, origin] of [['dsh.test', 'http://dsh.test'], ['dsh.test:80', 'http://dsh.test'], ['dsh.test', 'https://dsh.test'], ['DSH.test:443', 'https://dsh.test'], ['127.0.0.1:3000', 'http://127.0.0.1:3000'], ['[::1]:3000', 'http://[::1]:3000']]) {
      assert.equal(await statusOf(route, { host, origin }), 200, `${host} ${origin}`)
    }
    calls = 0
  }
})

for (const version of DSH_VERSIONS) {
  for (const { name } of CHANGING) {
    test(`${version}: ${name}: T6: a request that is not from the page of DSH changes nothing`, async (t) => {
      const { post, id, tree, request } = await prepare(t, version)
      const before = tree()
      const body = BODIES[name](id)
      const { origin, ...noOrigin } = OWN
      const refused = [
        ['no Origin', 403, noOrigin], ['null', 403, { ...OWN, origin: 'null' }], ['another port', 403, { ...OWN, origin: `${ORIGIN}:8080` }], ['another site', 403, { ...OWN, origin: 'http://other.test' }],
        ...['cross-site', 'same-site', 'none', ''].map((mark) => [`mark ${mark}`, 403, { ...OWN, 'sec-fetch-site': mark }]),
        ...['application/x-www-form-urlencoded', 'text/plain', 'multipart/form-data; boundary=x', 'text/plain; x=application/json', 'application/json-x', ''].map((type) => [`type ${type}`, 415, { ...OWN, 'content-type': type }]),
      ]
      for (const [what, status, headers] of refused) assert.equal((await post(name, body, headers)).status, status, what)
      assert.equal((await request(`/api/dsh-artifacts/${name}?id=${id}&version=1&baseVersion=2`)).status, 404, 'GET')
      assert.deepEqual(tree(), before)
      assert.ok(origin)
    })

    test(`${version}: ${name}: RT-5: a body of another shape or size changes nothing`, async (t) => {
      const { post, id, tree } = await prepare(t, version)
      const before = tree()
      const body = BODIES[name](id)
      const { id: left, ...withoutId } = body
      for (const wrong of ['', '{', 'null', '[]', '"x"', '3', JSON.stringify({ ...body, more: 1 }), JSON.stringify(withoutId), `{"__proto__":${JSON.stringify(body)}}`, JSON.stringify([body])]) assert.equal((await post(name, wrong)).status, 400, wrong)
      const padded = (size) => JSON.stringify(body).padEnd(size)
      assert.equal((await post(name, padded(4097))).status, 413)
      assert.deepEqual(tree(), before)
      assert.equal((await post(name, padded(4096), { ...OWN, 'content-type': 'Application/JSON; charset=utf-8' })).status, 200)
      assert.notDeepEqual(tree(), before)
      assert.ok(left)
    })

    test(`${version}: ${name}: a browser that sends no mark is accepted`, async (t) => {
      const { post, id } = await prepare(t, version)
      assert.equal((await post(name, BODIES[name](id), { origin: ORIGIN, 'content-type': 'application/json' })).status, 200)
    })
  }
}
