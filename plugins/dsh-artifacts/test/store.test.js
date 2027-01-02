import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { dataRootOf } from '../src/store.js'
import { image, makeHome, metaBytes, openStore, pageInput, placeArtifact, rootOf, steppedFs, treeOf, WORKSPACE } from './helpers/store.js'

const TIME = Date.parse('2027-01-01T10:00:00.000Z')

test('create makes an artifact with version 1 that can be read and listed', async (t) => {
  const home = makeHome(t)
  const store = openStore(home, { now: () => TIME })
  const html = '\ufeff<h1>é 😀</h1>\r\n\u202e'
  const made = await store.create(pageInput({ html }))
  const bytes = Buffer.byteLength(html)
  assert.match(made.id, /^[a-z2-7]{16}$/)
  assert.deepEqual(made, { ok: true, id: made.id, kind: 'page', title: 'A page', version: 1, bytes, libraries: [], assets: [] })
  assert.deepEqual(await store.read({ id: made.id }), { ok: true, id: made.id, kind: 'page', title: 'A page', version: 1, latest: 1, html, bytes, libraries: [], assets: [] })
  assert.equal(fs.readFileSync(join(rootOf(home), made.id, 'v/1/index.html'), 'utf8'), html)
  const time = new Date(TIME).toISOString()
  assert.deepEqual(await store.list(), { ok: true, rows: [{ id: made.id, kind: 'page', title: 'A page', version: 1, bytes, workspace: WORKSPACE, sessionId: 'session-1', createdAt: time, updatedAt: time, totalBytes: bytes + metaBytes(home, made.id) }] })
  const { meta } = await store.meta({ id: made.id })
  assert.deepEqual(meta, JSON.parse(fs.readFileSync(join(rootOf(home), made.id, 'meta.json'), 'utf8')))
  assert.deepEqual(Object.keys(meta), ['format', 'id', 'title', 'kind', 'workspace', 'sessionId', 'createdAt', 'updatedAt', 'versions'])
})

test('folders are 0700, files 0600, and nothing else is left', async (t) => {
  const home = makeHome(t)
  const store = openStore(home)
  const { id } = await store.create(pageInput({ assets: [image('logo', 'x')] }))
  await store.update({ id, baseVersion: 1, html: 'two' })
  assert.equal((fs.statSync(rootOf(home)).mode & 0o777).toString(8), '700')
  const tree = treeOf(rootOf(home))
  const expected = ['', '/v', '/v/1', '/v/1/assets', '/v/2', '/v/2/assets'].map((path) => `${id}${path}`)
  const files = ['/meta.json', '/v/1/index.html', '/v/1/assets/logo.png', '/v/2/index.html', '/v/2/assets/logo.png'].map((path) => `${id}${path}`)
  assert.deepEqual(Object.keys(tree).sort(), [...expected, ...files].sort())
  for (const path of expected) assert.equal(tree[path], 'folder 700')
  for (const path of files) assert.match(tree[path], /^file 600 /)
})

test('two artifacts can have the same title', async (t) => {
  const store = openStore(makeHome(t))
  const [a, b] = [await store.create(pageInput()), await store.create(pageInput())]
  assert.notEqual(a.id, b.id)
  assert.equal((await store.list()).rows.length, 2)
})

test('update adds a version on the latest one and keeps the old ones as they were', async (t) => {
  const home = makeHome(t)
  const store = openStore(home)
  const { id } = await store.create(pageInput())
  const first = treeOf(join(rootOf(home), id, 'v/1'))
  const second = await store.update({ id, baseVersion: 1, html: 'two', title: 'New title' })
  assert.deepEqual([second.version, second.title, second.bytes, second.unchanged], [2, 'New title', 3, undefined])
  assert.equal((await store.read({ id, version: 1 })).html, '<h1>one</h1>')
  assert.equal((await store.read({ id })).html, 'two')
  assert.deepEqual(treeOf(join(rootOf(home), id, 'v/1')), first)
  for (const baseVersion of [1, 3, 0, NaN]) {
    const refused = await store.update({ id, baseVersion, html: 'x' })
    assert.equal(refused.code, 'version-conflict')
    assert.match(refused.message, /latest version is 2/)
  }
  assert.equal((await store.meta({ id })).meta.versions.length, 2)
})

test('update keeps the images and libraries of the base and replaces the ones given again', async (t) => {
  const home = makeHome(t)
  const store = openStore(home)
  const { id } = await store.create(pageInput({ assets: [image('a', 'one'), image('b', 'two', 'gif')], libraries: [{ name: 'chart.js', version: '4.5.0' }] }))
  const second = await store.update({ id, baseVersion: 1, assets: [image('b', 'three!', 'webp')] })
  assert.deepEqual([second.version, second.bytes], [2, 12 + 3 + 6])
  const { assets, libraries, html } = await store.read({ id })
  assert.deepEqual(assets.map(({ name, type, bytes }) => [name, type, bytes]), [['a', 'png', 3], ['b', 'webp', 6]])
  assert.deepEqual([libraries, html], [[{ name: 'chart.js', version: '4.5.0' }], '<h1>one</h1>'])
  assert.deepEqual(fs.readdirSync(join(rootOf(home), id, 'v/2/assets')).sort(), ['a.png', 'b.webp'])
  assert.equal(fs.readFileSync(join(rootOf(home), id, 'v/2/assets/a.png'), 'utf8'), 'one')
  const third = await store.update({ id, baseVersion: 2, libraries: [] })
  assert.equal(third.version, 3)
  assert.deepEqual((await store.read({ id })).libraries, [])
})

test('a write with the same content writes nothing', async (t) => {
  const home = makeHome(t)
  const store = openStore(home)
  const { id } = await store.create(pageInput({ assets: [image('a', 'one')] }))
  const before = treeOf(home)
  const { revision } = store.revision()
  for (const input of [{ html: '<h1>one</h1>' }, { title: 'A page' }, { assets: [image('a', 'one')] }, { libraries: [] }]) {
    assert.deepEqual(await store.update({ id, baseVersion: 1, ...input }), { ok: true, id, kind: 'page', title: 'A page', version: 1, bytes: 15, libraries: [], assets: [{ name: 'a', type: 'png', bytes: 3 }], unchanged: true })
  }
  assert.equal((await store.restore({ id, version: 1, baseVersion: 1 })).unchanged, true)
  assert.deepEqual(treeOf(home), before)
  assert.equal(store.revision().revision, revision)
})

test('a write with the same content makes a new version when the stored one is damaged', async (t) => {
  for (const spoil of [(folder) => fs.writeFileSync(join(folder, 'index.html'), '<h1>two</h1>'), (folder) => fs.rmSync(join(folder, 'assets/a.png'))]) {
    const home = makeHome(t)
    const store = openStore(home)
    const content = { html: '<h1>one</h1>', assets: [image('a', 'one')] }
    const { id } = await store.create(pageInput(content))
    spoil(join(rootOf(home), id, 'v/1'))
    const before = treeOf(home)
    // What is not given again cannot be taken from a damaged version.
    for (const input of [{ libraries: [] }, { html: content.html, title: 'B' }].slice(0, fs.existsSync(join(rootOf(home), id, 'v/1/assets/a.png')) ? 1 : 2)) {
      const refused = await store.update({ id, baseVersion: 1, ...input })
      assert.equal(refused.code, 'damaged')
      assert.match(refused.message, /Version 1 is damaged.*writes a new version/)
    }
    assert.equal((await store.restore({ id, version: 1, baseVersion: 1 })).code, 'damaged')
    assert.deepEqual(treeOf(home), before)
    assert.equal((await store.update({ id, baseVersion: 1, title: 'Other' })).ok, true)
    const second = await store.update({ id, baseVersion: 1, ...content })
    assert.deepEqual([second.version, second.unchanged], [2, undefined])
    assert.deepEqual([(await store.read({ id })).html, (await store.read({ id })).title], [content.html, 'Other'])
    assert.equal(fs.readFileSync(join(rootOf(home), id, 'v/2/assets/a.png'), 'utf8'), 'one')
    assert.equal((await store.update({ id, baseVersion: 2, ...content })).unchanged, true)
  }
})

test('the bytes of an image count as they are when the call starts', async (t) => {
  const home = makeHome(t)
  const store = openStore(home)
  const given = image('a', 'abc')
  const call = store.create(pageInput({ assets: [given] }))
  given.data.fill(0)
  const { id } = await call
  assert.equal(fs.readFileSync(join(rootOf(home), id, 'v/1/assets/a.png'), 'utf8'), 'abc')
  assert.equal((await store.update({ id, baseVersion: 1, html: 'two' })).version, 2)
})

test('the name of a new store folder is flushed in the data folder', async (t) => {
  const home = makeHome(t)
  const steps = []
  await openStore(home, { backend: steppedFs(({ name, path }) => { steps.push(`${name} ${path}`) }) }).create(pageInput())
  assert.deepEqual(steps.slice(0, 3), [`mkdir ${rootOf(home)}`, `sync ${home}`, `open ${join(rootOf(home), 'lock')}`])
})

test('a changed title alone changes meta.json and adds no version', async (t) => {
  const store = openStore(makeHome(t))
  const { id } = await store.create(pageInput())
  const { revision } = store.revision()
  const answer = await store.update({ id, baseVersion: 1, title: 'Other', html: '<h1>one</h1>' })
  assert.deepEqual(answer, { ok: true, id, kind: 'page', title: 'Other', version: 1, bytes: 12, libraries: [], assets: [] })
  const { meta } = await store.meta({ id })
  assert.deepEqual([meta.title, meta.versions.length], ['Other', 1])
  assert.equal(store.revision().revision, revision + 1)
})

test('restore makes a new version from an old one and says where it is from', async (t) => {
  const home = makeHome(t)
  const store = openStore(home)
  const { id } = await store.create(pageInput({ assets: [image('a', 'one')] }))
  await store.update({ id, baseVersion: 1, html: 'two', assets: [image('a', 'changed')] })
  const restored = await store.restore({ id, version: 1, baseVersion: 2 })
  assert.deepEqual([restored.ok, restored.version, restored.bytes], [true, 3, 15])
  const { meta } = await store.meta({ id })
  assert.deepEqual(meta.versions.map(({ by, restoredFrom }) => [by, restoredFrom]), [['agent', undefined], ['agent', undefined], ['user', 1]])
  assert.equal((await store.read({ id })).html, '<h1>one</h1>')
  assert.equal(fs.readFileSync(join(rootOf(home), id, 'v/3/assets/a.png'), 'utf8'), 'one')
  assert.equal((await store.restore({ id, version: 2, baseVersion: 2 })).code, 'version-conflict')
  assert.equal((await store.restore({ id, version: 9, baseVersion: 3 })).code, 'not-found')
})

test('delete removes the artifact and nothing else', async (t) => {
  const home = makeHome(t)
  const store = openStore(home)
  const [a, b] = [await store.create(pageInput()), await store.create(pageInput({ title: 'Other' }))]
  assert.deepEqual(await store.remove({ id: a.id }), { ok: true, id: a.id })
  assert.deepEqual(fs.readdirSync(rootOf(home)), [b.id])
  for (const call of [store.remove({ id: a.id }), store.read({ id: a.id }), store.meta({ id: a.id }), store.update({ id: a.id, baseVersion: 1, html: 'x' }), store.restore({ id: a.id, version: 1, baseVersion: 1 })]) assert.equal((await call).code, 'not-found')
})

test('the list shows the last change first and can be limited to a workspace', async (t) => {
  const home = makeHome(t)
  let time = TIME
  const store = openStore(home, { now: () => (time += 1000) })
  const a = await store.create(pageInput({ title: 'a' }))
  await store.create(pageInput({ title: 'b', workspace: '/work/two' }))
  await store.create(pageInput({ title: 'c', kind: 'report' }))
  await store.update({ id: a.id, baseVersion: 1, html: 'changed' })
  const titles = async (input) => (await store.list(input)).rows.map(({ title }) => title)
  assert.deepEqual(await titles(), ['a', 'c', 'b'])
  assert.deepEqual(await titles({ workspace: WORKSPACE }), ['a', 'c'])
  assert.deepEqual(await titles({ workspace: '/work' }), [])
  const row = (await store.list()).rows[0]
  assert.deepEqual([row.version, row.bytes, row.totalBytes], [2, 7, 19 + metaBytes(home, a.id)])
})

test('each commit and each delete raises the change number by one; a refusal does not', async (t) => {
  const home = makeHome(t)
  const store = openStore(home)
  const start = store.revision().revision
  const { id } = await store.create(pageInput())
  assert.equal(store.revision().revision, start + 1)
  await store.update({ id, baseVersion: 1, html: 'two' })
  await store.restore({ id, version: 1, baseVersion: 2 })
  assert.equal(store.revision().revision, start + 3)
  await store.update({ id, baseVersion: 1, html: 'x' })
  await store.read({ id })
  assert.equal(store.revision().revision, start + 3)
  await store.remove({ id })
  assert.equal(store.revision().revision, start + 4)
  assert.notEqual(openStore(home).revision().revision, openStore(home).revision().revision)
})

test('an artifact of a newer format is listed and left alone by every function', async (t) => {
  const home = makeHome(t)
  const store = openStore(home)
  const { id: own } = await store.create(pageInput())
  const id = 'aaaaaaaaaaaaaaaa'
  const text = JSON.stringify({ format: 2, anything: 'else' })
  placeArtifact(home, id, text)
  const before = treeOf(join(rootOf(home), id))
  for (const call of [store.read({ id }), store.meta({ id }), store.update({ id, baseVersion: 1, html: 'x' }), store.restore({ id, version: 1, baseVersion: 1 }), store.remove({ id })]) assert.equal((await call).code, 'newer-format')
  assert.deepEqual((await store.list()).rows.slice(1), [{ id, totalBytes: text.length + 4, newerFormat: true }])
  assert.deepEqual((await store.list({ workspace: WORKSPACE })).rows.map((row) => row.id), [own])
  assert.deepEqual(await store.cleanUp(), { ok: true, cleaned: true })
  assert.deepEqual(treeOf(join(rootOf(home), id)), before)
})

test('without a store folder reading answers and makes none', async (t) => {
  const home = makeHome(t)
  const store = openStore(home)
  const id = 'aaaaaaaaaaaaaaaa'
  assert.deepEqual(await store.list(), { ok: true, rows: [] })
  assert.equal((await store.read({ id })).code, 'not-found')
  assert.equal((await store.update({ id, baseVersion: 1, html: 'x' })).code, 'not-found')
  assert.deepEqual(await store.cleanUp(), { ok: true, cleaned: false })
  assert.deepEqual(fs.readdirSync(home), [])
})

test('a call that was stopped writes nothing', async (t) => {
  const home = makeHome(t)
  const store = openStore(home)
  const { id } = await store.create(pageInput())
  const before = treeOf(home)
  const options = { signal: AbortSignal.abort() }
  for (const call of [store.create(pageInput(), options), store.update({ id, baseVersion: 1, html: 'x' }, options), store.update({ id, baseVersion: 1, title: 'x' }, options), store.remove({ id }, options)]) assert.equal((await call).code, 'cancelled')
  assert.deepEqual(treeOf(home), before)
})

test('a stop during a call counts until the commit and not after it', async (t) => {
  const home = makeHome(t)
  const { id } = await openStore(home).create(pageInput())
  /** Update while the call is stopped right before the first step of that name on such a path. */
  const updateStoppedAt = (step, part, baseVersion) => {
    const stop = new AbortController()
    const backend = steppedFs(({ name, path }) => { if (name === step && path.includes(part)) stop.abort() })
    return openStore(home, { backend }).update({ id, baseVersion, html: `${step} ${part}` }, { signal: stop.signal })
  }
  for (const [step, part] of [['mkdir', '.new-'], ['open', '.meta-'], ['sync', '.meta-']]) {
    assert.equal((await updateStoppedAt(step, part, 1)).code, 'cancelled', `${step} ${part}`)
    assert.equal((await openStore(home).read({ id })).latest, 1)
  }
  const late = await updateStoppedAt('unlink', 'lock', 1)
  assert.deepEqual([late.ok, late.version], [true, 2])
})

test('the data folder follows the rule of DSH', () => {
  assert.equal(dataRootOf({}, '/home-of-user'), '/home-of-user/.dsh')
  assert.equal(dataRootOf({ DSH_HOME: '  ' }, '/h'), '/h/.dsh')
  assert.equal(dataRootOf({ DSH_HOME: '/data' }, '/h'), '/data')
  assert.equal(dataRootOf({ DSH_HOME: '~/x' }, '/h'), '/h/x')
  assert.equal(dataRootOf({ DSH_HOME: '~' }, '/h'), '/h')
})
