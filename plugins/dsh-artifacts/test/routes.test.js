import assert from 'node:assert/strict'
import fs from 'node:fs'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { createStatus } from '../src/status.js'
import { readConfig } from '../src/config.js'
import { registerRoutes, ROUTES } from '../src/routes.js'
import { buildPage, NO_PAGE_TEXT, NOT_CHECKED_TEXT } from '../src/page.js'
import { createAgent, createDsh, DSH_VERSIONS } from './fakes/dsh.js'
import { startPlugin } from './helpers/plugin.js'
import { PROOF } from './helpers/proof.js'
import { LIMITS, makeHome, metaBytes, openStore, pageInput, placeArtifact, placeLock, rootOf, treeOf } from './helpers/store.js'

const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'
const ABSENT = 'a'.repeat(16)
const ISO_RE = /^\d{4}-\d\d-\d\dT.*Z$/
const add = async (use, extra) => (await use({ action: 'create', title: 'Sales', html: '<p>one</p>', ...extra })).value.id
const jsonOf = async (response) => ({ status: response.status, body: await response.json() })

for (const version of DSH_VERSIONS) {
  test(`${version}: status and revision`, async (t) => {
    const { get, use } = startPlugin(t, version)
    assert.deepEqual(await jsonOf(await get('status', { 'user-agent': CHROME })), {
      status: 200,
      body: { parts: { artifacts: 'on', browser: 'off', computer: 'off' }, isSwitchedOn: true, browser: null, engine: 'chromium', pageAllowed: false, openWays: [], warnings: [] },
    })
    assert.equal((await jsonOf(await get('status'))).body.engine, 'unknown')
    const numberOf = async () => (await jsonOf(await get('revision'))).body
    const before = await numberOf()
    assert.deepEqual(Object.keys(before), ['revision'])
    await add(use)
    assert.equal((await numberOf()).revision, before.revision + 1)
  })

  test(`${version}: list shows all workspaces, and damaged and newer ones by their id`, async (t) => {
    const elsewhere = join(makeHome(t), 'other project')
    fs.mkdirSync(elsewhere)
    const second = createAgent({ id: 'session-2', cwd: elsewhere })
    const { get, use, home, workspace } = startPlugin(t, version, { agents: [second] })
    assert.deepEqual((await jsonOf(await get('list?session=session-1'))).body, { items: [], totalBytes: 0, maxBytes: LIMITS.storeBytes })
    const mine = await add(use)
    const other = (await use({ action: 'create', title: 'Other', html: 'xx' }, { agent: second })).value.id
    await use({ action: 'update', id: mine, baseVersion: 1, html: '<p>two!</p>' })
    placeArtifact(home, 'b'.repeat(16), '{')
    placeArtifact(home, 'c'.repeat(16), '{"format":2}')
    const { body } = await jsonOf(await get('list?session=session-1'))
    const [first, next, ...unusable] = body.items
    assert.match(first.updatedAt, ISO_RE)
    assert.deepEqual(first, { id: mine, kind: 'page', title: 'Sales', version: 2, versions: 2, bytes: 11, updatedAt: first.updatedAt, here: true, folder: 'project' })
    assert.deepEqual(next, { id: other, kind: 'page', title: 'Other', version: 1, versions: 1, bytes: 2, updatedAt: next.updatedAt, here: false, folder: 'other project' })
    assert.deepEqual(unusable, [{ id: 'b'.repeat(16), damaged: true }, { id: 'c'.repeat(16), newerFormat: true }])
    // The bytes of the two that cannot be used count: each has a page of 4 bytes.
    assert.equal(body.totalBytes, 10 + 11 + 2 + metaBytes(home, mine) + metaBytes(home, other) + 4 + 1 + 4 + 12)
    assert.ok(!JSON.stringify(body).includes(workspace))
  })

  test(`${version}: RT-9: here for a live, an unknown and a directory-less Session`, async (t) => {
    const { get, use, workspace } = startPlugin(t, version, { agents: [createAgent({ id: 'no-folder' }), createAgent({ id: 'gone', cwd: '/gone/folder' })] })
    await add(use)
    const hereOf = async (query) => (await jsonOf(await get(`list${query}`))).body.items[0].here
    assert.equal(await hereOf('?session=session-1'), true)
    for (const query of ['', '?session=', '?session=unknown', '?session=no-folder', '?session=gone', '?session=__proto__', `?session=${'x'.repeat(300)}`]) assert.equal(await hereOf(query), null, query)
    assert.ok(workspace)
  })

  test(`${version}: RT-9: a Session that came through a link is here`, async (t) => {
    const link = join(makeHome(t), 'link')
    const agent = createAgent({ id: 'linked', cwd: link })
    const { get, use, workspace } = startPlugin(t, version, { agents: [agent] })
    fs.symlinkSync(workspace, link)
    await add(use)
    assert.equal((await jsonOf(await get('list?session=linked'))).body.items[0].here, true)
  })

  test(`${version}: meta, source, page and download`, async (t) => {
    const { get, use, post } = startPlugin(t, version)
    const html = '<p title="a&b">é</p>'
    const id = await add(use, { html })
    await use({ action: 'update', id, baseVersion: 1, html: 'two' })
    assert.deepEqual(await jsonOf(await post('restore', { id, version: 1, baseVersion: 2 })), { status: 200, body: { id, version: 3 } })
    const { body } = await jsonOf(await get(`meta?id=${id}`))
    for (const time of [body.createdAt, body.updatedAt, ...body.versions.map(({ createdAt }) => createdAt)]) assert.match(time, ISO_RE)
    const bare = { libraries: [], assets: [], isTimed: true }
    const timeless = body.versions.map(({ createdAt, ...rest }) => ({ ...rest, isTimed: createdAt !== undefined }))
    assert.deepEqual([{ ...body, createdAt: 0, updatedAt: 0, versions: 0 }, timeless], [
      { id, kind: 'page', title: 'Sales', folder: 'project', createdAt: 0, updatedAt: 0, versions: 0 },
      [{ n: 1, bytes: 21, by: 'agent', ...bare }, { n: 2, bytes: 3, by: 'agent', ...bare }, { n: 3, bytes: 21, by: 'user', restoredFrom: 1, ...bare }],
    ])
    assert.equal(await (await get(`source?id=${id}&v=1`)).text(), html)
    assert.equal(await (await get(`source?id=${id}&v=2`)).text(), 'two')
    assert.equal(await (await get(`download?id=${id}&v=1`)).text(), buildPage({ title: 'Sales', html }))
    const page = await get(`page?id=${id}&v=1`, { 'user-agent': CHROME })
    assert.deepEqual([page.status, await page.text()], [200, NOT_CHECKED_TEXT])
  })

  test(`${version}: EN-3: page gives the document only to an engine with a passed proof`, async (t) => {
    const engines = [{ ...PROOF, results: { ...PROOF.results, webrtc: 'OPEN' } }]
    const store = openStore(makeHome(t))
    const { ctx, request } = createDsh(version)
    registerRoutes(ctx, { store, status: createStatus(readConfig({})), sessionOf: () => { throw new Error('/secret') }, maxBytes: 1, engines })
    const { id } = await store.create(pageInput())
    const text = async (headers, path = `/api/dsh-artifacts/page?id=${id}&v=1`) => (await request(path, { headers })).text()
    assert.equal(await text({ 'user-agent': CHROME }), buildPage(pageInput()))
    assert.equal(await text({ 'user-agent': CHROME.replace('141', '140') }), NOT_CHECKED_TEXT)
    assert.equal(await text({}), NOT_CHECKED_TEXT)
    const status = JSON.parse(await text({ 'user-agent': CHROME }, '/api/dsh-artifacts/status'))
    assert.deepEqual([status.pageAllowed, status.openWays], [true, ['webrtc']])
    // A Session service that fails costs only `here`.
    assert.equal(JSON.parse(await text({}, '/api/dsh-artifacts/list?session=s')).items[0].here, null)
  })

  test(`${version}: EN-3, RT-7: a page that cannot be given is a fixed text in both languages with the status of the failure`, async (t) => {
    const home = makeHome(t)
    const store = openStore(home)
    const { ctx, request } = createDsh(version)
    registerRoutes(ctx, { store, status: createStatus(readConfig({})), sessionOf: () => undefined, maxBytes: 1, engines: [PROOF] })
    const { id } = await store.create(pageInput())
    fs.writeFileSync(join(rootOf(home), id, 'v', '1', 'index.html'), 'changed')
    placeArtifact(home, 'c'.repeat(16), '{"format":2}')
    for (const [status, query] of [[409, `id=${id}&v=1`], [404, `id=${id}&v=2`], [404, `id=${ABSENT}&v=1`], [409, `id=${'c'.repeat(16)}&v=1`], [400, `id=${id}`]]) {
      const response = await request(`/api/dsh-artifacts/page?${query}`, { headers: { 'user-agent': CHROME } })
      assert.deepEqual([response.status, response.headers.get('content-type'), await response.text()], [status, 'text/plain; charset=utf-8', NO_PAGE_TEXT], query)
    }
    assert.match(NO_PAGE_TEXT, /^This page cannot be shown.*\nNão é possível mostrar/)
    const broken = createDsh(version)
    registerRoutes(broken.ctx, { store: { ...store, read: () => { throw new Error('/secret') } }, status: createStatus(readConfig({})), sessionOf: () => undefined, maxBytes: 1, engines: [PROOF] })
    const response = await broken.request(`/api/dsh-artifacts/page?id=${id}&v=1`, { headers: { 'user-agent': CHROME } })
    assert.deepEqual([response.status, await response.text()], [500, NO_PAGE_TEXT])
  })

  test(`${version}: delete removes the artifact, also a damaged one, and none of a newer format`, async (t) => {
    const { get, use, post, home } = startPlugin(t, version)
    const id = await add(use)
    placeArtifact(home, 'b'.repeat(16), '{')
    placeArtifact(home, 'c'.repeat(16), '{"format":2}')
    for (const gone of [id, 'b'.repeat(16)]) assert.deepEqual(await jsonOf(await post('delete', { id: gone })), { status: 200, body: { id: gone } })
    assert.equal((await post('delete', { id: 'c'.repeat(16) })).status, 409)
    assert.deepEqual((await jsonOf(await get('list'))).body.items, [{ id: 'c'.repeat(16), newerFormat: true }])
    assert.equal((await get(`source?id=${id}&v=1`)).status, 404)
  })

  test(`${version}: RT-7: the status of each failure`, async (t) => {
    const { get, use, post, home } = startPlugin(t, version, { config: { 'artifacts.maxVersions': 5 } })
    const id = await add(use)
    placeArtifact(home, 'b'.repeat(16), '{')
    placeArtifact(home, 'c'.repeat(16), '{"format":2}')
    const gives = async (status, code, response) => {
      const answer = await jsonOf(await response)
      assert.deepEqual([answer.status, answer.body.code, Object.keys(answer.body)], [status, code, ['code', 'message']])
    }
    for (const route of ['source', 'download']) {
      for (const query of ['', `?id=${id}`, '?v=1', `?id=${id}&v=0`, `?id=${id}&v=1e3`, `?id=${id}&v=01`, `?id=${id}&v=-1`, `?id=${id}&v=`, `?id=${id}&v=1&v=2`, `?id=${id}&id=${id}&v=1`]) await gives(400, 'bad-input', get(route + query))
      for (const query of [`?id=${ABSENT}&v=1`, `?id=${id}&v=2`, '?id=..%2Fx&v=1', '?id=&v=1']) await gives(404, 'not-found', get(route + query))
      await gives(409, 'damaged', get(`${route}?id=${'b'.repeat(16)}&v=1`))
      await gives(409, 'newer-format', get(`${route}?id=${'c'.repeat(16)}&v=1`))
    }
    await gives(400, 'bad-input', get('meta'))
    await gives(404, 'not-found', get(`meta?id=${ABSENT}`))
    await gives(409, 'version-conflict', post('restore', { id, version: 1, baseVersion: 2 }))
    await gives(404, 'not-found', post('restore', { id, version: 2, baseVersion: 1 }))
    await gives(400, 'bad-input', post('restore', { id, version: '1', baseVersion: 1 }))
    for (const wrong of [3, null, ['x']]) await gives(400, 'bad-input', post('delete', { id: wrong }))
    for (let n = 1; n < 5; n++) await use({ action: 'update', id, baseVersion: n, html: `v${n}` })
    await gives(409, 'too-many-versions', post('restore', { id, version: 1, baseVersion: 5 }))
    fs.writeFileSync(join(rootOf(home), id, 'v', '1', 'index.html'), 'changed')
    await gives(409, 'damaged', get(`source?id=${id}&v=1`))
    fs.chmodSync(rootOf(home), 0o755)
    await gives(500, 'store-place-unsafe', get('list'))
  })

  test(`${version}: RT-7: a busy and a full store`, async (t) => {
    const home = makeHome(t)
    const store = openStore(home, { lockWaitMs: 20 })
    const { ctx, request } = createDsh(version)
    const { id } = await store.create(pageInput())
    await store.update({ id, baseVersion: 1, html: 'two' })
    const full = openStore(home, { limits: { ...LIMITS, storeBytes: 1 }, lockWaitMs: 20 })
    registerRoutes(ctx, { store: full, status: createStatus(readConfig({})), sessionOf: () => undefined, maxBytes: 1 })
    const restore = async () => (await request('/api/dsh-artifacts/restore', { method: 'POST', headers: { origin: 'http://dsh.test', 'content-type': 'application/json' }, body: JSON.stringify({ id, version: 1, baseVersion: 2 }) })).status
    assert.equal(await restore(), 507)
    placeLock(home)
    assert.equal(await restore(), 503)
  })

  test(`${version}: RT-2: a GET changes nothing on the disk`, async (t) => {
    const { get, use, home } = startPlugin(t, version)
    const id = await add(use)
    const before = treeOf(rootOf(home))
    for (const { name } of ROUTES.filter(({ method }) => method === 'GET')) assert.equal((await get(`${name}?id=${id}&v=1&session=session-1`)).status, 200, name)
    assert.deepEqual(treeOf(rootOf(home)), before)
  })

  test(`${version}: an error that nobody expected gives no detail`, async () => {
    const { ctx, request } = createDsh(version)
    const store = { revision: () => { throw new Error('/secret/path') } }
    registerRoutes(ctx, { store, status: {}, sessionOf: () => undefined, maxBytes: 1 })
    const response = await request('/api/dsh-artifacts/revision')
    assert.equal(response.status, 500)
    assert.ok(!(await response.text()).includes('secret'))
  })

  test(`${version}: every route asks for the login of DSH`, async (t) => {
    const { request } = startPlugin(t, version)
    for (const { path, method } of ROUTES) assert.equal((await request(path, { method, isSignedIn: false, headers: { origin: 'http://dsh.test' } })).status, 401, path)
  })
}

test('RT-1 and RT-2: the list of the routes', () => {
  assert.deepEqual(ROUTES.map(({ name, method, changes }) => `${name} ${method} ${changes}`), [
    'status GET false', 'revision GET false', 'list GET false', 'meta GET false', 'page GET false', 'source GET false', 'download GET false', 'restore POST true', 'delete POST true',
  ])
  for (const { path, name } of ROUTES) assert.equal(path, `/api/dsh-artifacts/${name}`)
  assert.equal(basename(ROUTES[0].path), 'status')
})
