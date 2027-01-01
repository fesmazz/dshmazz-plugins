import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { image, makeHome, openStore, pageInput, placeArtifact, rootOf, steppedFs, treeOf, WORKSPACE } from './helpers/store.js'

const ID = 'aaaaaaaaaaaaaaaa'

/** A store with one artifact and, beside it, a private file that must stay as it is. */
async function makeStore(t) {
  const home = makeHome(t)
  const outside = join(home, 'outside')
  fs.mkdirSync(join(outside, 'v/1'), { recursive: true })
  fs.writeFileSync(join(outside, 'secret'), 'secret')
  fs.writeFileSync(join(outside, 'v/1/index.html'), '<h1>one</h1>')
  const store = openStore(home)
  const { id } = await store.create(pageInput())
  fs.copyFileSync(join(rootOf(home), id, 'meta.json'), join(outside, 'meta.json'))
  return { home, outside, store, id, folder: join(rootOf(home), id) }
}

/** No message may hold a path or text of a page (ST-19). */
function assertQuiet(answer, home) {
  assert.equal(answer.ok, false)
  assert.deepEqual(Object.keys(answer), ['ok', 'code', 'message'])
  assert.ok(!answer.message.includes(home) && !answer.message.includes('secret') && !answer.message.includes('<'), answer.message)
}

test('an id that is none never reaches a path', async (t) => {
  const { home, store } = await makeStore(t)
  const before = treeOf(home)
  for (const id of ['../x', '..', '.', '', '/', '1e3', '__proto__', 'constructor', 'lock', 'run', '../outside', `${ID}/`, `${ID}\0`, 'AAAAAAAAAAAAAAAA', `${ID}a`]) {
    for (const answer of [await store.read({ id }), await store.meta({ id }), await store.update({ id, baseVersion: 1, html: 'x' }), await store.restore({ id, version: 1, baseVersion: 1 }), await store.remove({ id })]) {
      assertQuiet(answer, home)
      assert.equal(answer.code, 'not-found', JSON.stringify(id))
    }
  }
  for (const id of [undefined, null, 1, {}, [ID], { toString: () => ID }]) assert.equal((await store.remove({ id })).code, 'bad-input')
  assert.deepEqual(treeOf(home), before)
})

test('a version that is none reads nothing', async (t) => {
  const { store, id } = await makeStore(t)
  for (const version of [0, -1, 1.5, 2, NaN, Infinity, 2 ** 53]) {
    assert.equal((await store.read({ id, version })).code, 'not-found', String(version))
    assert.equal((await store.restore({ id, version, baseVersion: 1 })).code, 'not-found', String(version))
  }
  for (const version of ['1', '1e3', '../1', '__proto__', null, {}, [1], 1n]) {
    assert.equal((await store.read({ id, version })).code, 'bad-input', String(version))
    assert.equal((await store.restore({ id, version, baseVersion: 1 })).code, 'bad-input')
    assert.equal((await store.update({ id, baseVersion: version, html: 'x' })).code, 'bad-input')
  }
})

test('wrong input is refused by field and writes nothing', async (t) => {
  const { home, store, id } = await makeStore(t)
  const before = treeOf(home)
  const wrong = {
    title: ['', 'a\nb', 'x'.repeat(121), 'a\u202eb', 5, undefined], html: ['a\0b', '\ud800', 7, null, undefined], workspace: ['work', '', undefined, '/a\0'], sessionId: ['', 'a\nb', undefined],
    kind: ['deck', '__proto__', null], libraries: ['x', [{ name: 'a' }], null], assets: ['x', null, [null], [{ name: '../x', type: 'png', data: Buffer.from('') }], [{ ...image('a', 'x'), type: 'svg' }], [{ ...image('a', 'x'), data: 'x' }], [image('a', 'x'), image('a', 'y')]],
  }
  for (const [field, values] of Object.entries(wrong)) {
    for (const value of values) {
      const answer = await store.create(pageInput({ [field]: value }))
      assertQuiet(answer, home)
      assert.deepEqual([answer.code, answer.message.includes(field)], ['bad-input', true], `${field} ${JSON.stringify(value)}`)
    }
  }
  for (const input of [undefined, null, 'x', { id, baseVersion: 1 }, { id, baseVersion: 1, html: 'a\0' }, { id, baseVersion: 1, title: '' }]) assert.equal((await store.update(input)).code, 'bad-input')
  for (const call of [store.create(null), store.restore(), store.remove(), store.read(), store.meta(null), store.list(null), store.list({ workspace: 'x' })]) assert.equal((await call).code, 'bad-input')
  assert.deepEqual(treeOf(home), before)
})

test('a link in the place of any part is not followed', async (t) => {
  // What is replaced by a link, and where the link leads.
  const cases = [
    ['', 'outside'], ['meta.json', 'outside/meta.json'], ['v', 'outside/v'], ['v/1', 'outside/v/1'], ['v/1/index.html', 'outside/v/1/index.html'],
  ]
  for (const [part, target] of cases) {
    const { home, outside, store, id, folder } = await makeStore(t)
    const untouched = treeOf(outside)
    fs.rmSync(join(folder, part), { recursive: true })
    fs.symlinkSync(join(home, target), join(folder, part).replace(/\/$/, ''))
    const read = await store.read({ id })
    assertQuiet(read, home)
    assert.equal(read.code, 'damaged', part)
    assert.equal((await store.restore({ id, version: 1, baseVersion: 1 })).code, 'damaged', part)
    const update = await store.update({ id, baseVersion: 1, html: 'changed' })
    // With a whole meta.json and a real folder `v`, a new version can still be added.
    assert.equal(update.code, part === 'v/1' || part === 'v/1/index.html' ? undefined : 'damaged', part)
    await store.cleanUp()
    assert.deepEqual(treeOf(outside), untouched, part)
    assert.equal((await store.remove({ id })).ok, true)
    assert.deepEqual(treeOf(outside), untouched, part)
    assert.deepEqual(fs.readdirSync(rootOf(home)), [])
  }
})

test('an image folder or file that is a link is not followed', async (t) => {
  for (const part of ['v/1/assets', 'v/1/assets/logo.png']) {
    const { home, outside, store } = await makeStore(t)
    const { id } = await store.create(pageInput({ assets: [image('logo', 'secret')] }))
    await store.update({ id, baseVersion: 1, assets: [image('logo', 'other')] })
    fs.writeFileSync(join(outside, 'logo.png'), 'secret')
    fs.rmSync(join(rootOf(home), id, part), { recursive: true })
    fs.symlinkSync(part.endsWith('.png') ? join(outside, 'logo.png') : outside, join(rootOf(home), id, part))
    assert.equal((await store.restore({ id, version: 1, baseVersion: 2 })).code, 'damaged')
    assert.equal((await store.meta({ id })).meta.versions.length, 2)
  }
})

test('leftovers that are links are removed without what they point to', async (t) => {
  const { home, outside, store, folder } = await makeStore(t)
  const untouched = treeOf(outside)
  for (const name of ['.new-0123456789abcdef', `.trash-${ID}-0123456789abcdef`, '.lock-0123456789abcdef']) fs.symlinkSync(outside, join(rootOf(home), name))
  fs.symlinkSync(outside, join(folder, 'v/2'))
  fs.symlinkSync(outside, join(folder, '.new-0123456789abcdef'))
  assert.equal((await store.cleanUp()).cleaned, true)
  assert.deepEqual(fs.readdirSync(rootOf(home)).length, 1)
  assert.deepEqual(fs.readdirSync(join(folder, 'v')), ['1'])
  assert.deepEqual(treeOf(outside), untouched)
})

test('a page that is no regular file, or not the one that was stored, is not given out', async (t) => {
  const { store, id, folder } = await makeStore(t)
  const page = join(folder, 'v/1/index.html')
  for (const text of ['<h1>two</h1>', '<h1>one</h1> and more', '']) {
    fs.writeFileSync(page, text)
    assert.equal((await store.read({ id })).code, 'damaged')
  }
  fs.rmSync(page)
  assert.equal((await store.read({ id })).code, 'damaged')
  execFileSync('mkfifo', [page])
  assert.equal((await store.read({ id })).code, 'damaged')
  fs.rmSync(join(folder, 'meta.json'))
  execFileSync('mkfifo', [join(folder, 'meta.json')])
  assert.equal((await store.list()).rows[0].damaged, true)
})

test('a store folder that is unsafe is refused by every function and not changed', async (t) => {
  const unsafe = {
    'open to the group': ({ home }) => fs.chmodSync(rootOf(home), 0o750),
    'open to others': ({ home }) => fs.chmodSync(rootOf(home), 0o701),
    'a link': ({ home }) => { fs.renameSync(rootOf(home), join(home, 'moved')); fs.symlinkSync(join(home, 'moved'), rootOf(home)) },
    'a file': ({ home }) => { fs.rmSync(rootOf(home), { recursive: true }); fs.writeFileSync(rootOf(home), '') },
    'in a folder that all can change': ({ home }) => fs.chmodSync(home, 0o777),
  }
  for (const [what, spoil] of Object.entries(unsafe)) {
    const made = await makeStore(t)
    spoil(made)
    await assertRefusedEverywhere(made, what)
  }
})

async function assertRefusedEverywhere({ home, store, id }, what) {
  const before = treeOf(home)
  for (const call of [store.create(pageInput()), store.update({ id, baseVersion: 1, html: 'x' }), store.restore({ id, version: 1, baseVersion: 1 }), store.remove({ id }), store.read({ id }), store.meta({ id }), store.list(), store.cleanUp()]) {
    const answer = await call
    assertQuiet(answer, home)
    assert.equal(answer.code, 'store-place-unsafe', what)
  }
  assert.deepEqual(treeOf(home), before, what)
}

test('a data folder that another user owns is refused, one of the system is not', async (t) => {
  const { home, id } = await makeStore(t)
  /** The data folder as it looks when that user owns it. */
  const storeOwnedBy = (uid) => openStore(home, { backend: steppedFs(() => {}, { stat: async (path) => Object.assign(await fs.promises.stat(path), { uid }) }) })
  assert.equal((await storeOwnedBy(0).list()).ok, true)
  await assertRefusedEverywhere({ home, id, store: storeOwnedBy(process.getuid() + 1) }, 'foreign data folder')
})

test('a data folder that all can change is taken when its sticky bit is set', async (t) => {
  const { home, store } = await makeStore(t)
  fs.chmodSync(home, 0o1777)
  assert.equal((await store.create(pageInput())).ok, true)
  assert.equal((await store.list()).rows.length, 2)
})

test('the size of a damaged artifact does not follow links', async (t) => {
  const { home, outside, store } = await makeStore(t)
  fs.writeFileSync(join(outside, 'large'), 'x'.repeat(5000))
  const folder = placeArtifact(home, ID, '{')
  for (const [name, target] of [['to-file', 'large'], ['to-folder', '.']]) fs.symlinkSync(join(outside, target), join(folder, name))
  const links = ['to-file', 'to-folder'].reduce((sum, name) => sum + fs.lstatSync(join(folder, name)).size, 0)
  assert.equal((await store.list()).rows.at(-1).totalBytes, 1 + 4 + links)
})

test('a store folder of another user is refused', async (t) => {
  const { home, id } = await makeStore(t)
  const lstat = async (path) => {
    const stats = await fs.promises.lstat(path)
    if (path === rootOf(home)) stats.uid += 1
    return stats
  }
  await assertRefusedEverywhere({ home, id, store: openStore(home, { backend: steppedFs(() => {}, { lstat }) }) }, 'foreign')
})

test('without a data folder of DSH nothing is made', async (t) => {
  const home = makeHome(t)
  for (const dataRoot of [join(home, 'missing'), 'relative', '', undefined, `${home}\0`]) {
    const store = openStore(home, { dataRoot })
    for (const call of [store.create(pageInput()), store.list(), store.cleanUp()]) assert.equal((await call).code, 'store-place-unsafe')
  }
  assert.deepEqual(fs.readdirSync(home), [])
})

test('a data folder that is itself a link works', async (t) => {
  const home = makeHome(t)
  fs.mkdirSync(join(home, 'real'))
  fs.symlinkSync(join(home, 'real'), join(home, 'link'))
  assert.equal((await openStore(join(home, 'link')).create(pageInput())).ok, true)
  assert.equal(fs.readdirSync(join(home, 'real/dsh-artifacts')).length, 1)
})

test('a damaged meta.json gives one row, is never changed and can be deleted', async (t) => {
  const { home, store, id: own } = await makeStore(t)
  const good = fs.readFileSync(join(rootOf(home), own, 'meta.json'), 'utf8')
  const texts = [undefined, '', '{', 'null', good, good.replace(own, ID).replace('"n":1', '"n":2'), good.replace(own, ID).replace('"format":1', '"format":"1"'), `{"__proto__":{"format":2},${good.slice(1)}`, 'x'.repeat(9 * 1024 * 1024)]
  for (const text of texts) {
    placeArtifact(home, ID, text)
    const before = treeOf(join(rootOf(home), ID))
    const rows = (await store.list()).rows
    assert.deepEqual(rows.map(({ id }) => id), [own, ID])
    assert.deepEqual(rows[1], { id: ID, totalBytes: (text ?? '').length + 4, damaged: true })
    assert.deepEqual((await store.list({ workspace: WORKSPACE })).rows.length, 1)
    for (const call of [store.read({ id: ID }), store.meta({ id: ID }), store.update({ id: ID, baseVersion: 1, html: 'x' }), store.restore({ id: ID, version: 1, baseVersion: 1 })]) assert.equal((await call).code, 'damaged')
    await store.cleanUp()
    assert.deepEqual(treeOf(join(rootOf(home), ID)), before)
    assert.equal((await store.remove({ id: ID })).ok, true)
    assert.ok(!fs.existsSync(join(rootOf(home), ID)))
  }
})

test('foreign names in the store folder are skipped and stay', async (t) => {
  const { home, store } = await makeStore(t)
  for (const name of ['run', 'notes', '.new-short', '.trash-x', 'AAAAAAAAAAAAAAAA', '__proto__']) fs.mkdirSync(join(rootOf(home), name))
  const before = treeOf(rootOf(home))
  await store.cleanUp()
  assert.equal((await store.list()).rows.length, 1)
  assert.deepEqual(treeOf(rootOf(home)), before)
})
