import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { readConfig, storeLimits } from '../src/config.js'
import { image, LIMITS, makeHome, metaBytes, openStore, pageInput, placeArtifact, rootOf, treeOf } from './helpers/store.js'

const MIB = 1024 * 1024
const textOf = (bytes) => 'x'.repeat(bytes)

/** The call is refused with `code` and the disk is as it was. */
async function assertRefused(home, code, call) {
  const before = treeOf(home)
  const answer = await call()
  assert.equal(answer.code, code, answer.message)
  assert.deepEqual(treeOf(home), before)
  return answer
}

test('a version may be as large as the limit and not one byte more', async (t) => {
  const home = makeHome(t)
  const store = openStore(home)
  const made = await store.create(pageInput({ html: textOf(5 * MIB) }))
  assert.equal(made.bytes, 5 * MIB)
  const refused = await assertRefused(home, 'too-large', () => store.create(pageInput({ html: textOf(5 * MIB + 1) })))
  assert.match(refused.message, /5242881 bytes and the limit is 5242880/)
  await assertRefused(home, 'too-large', () => store.update({ id: made.id, baseVersion: 1, html: textOf(5 * MIB + 1) }))
  // Bytes count, not characters.
  await assertRefused(home, 'too-large', () => store.create(pageInput({ html: 'é'.repeat(2.5 * MIB + 1) })))
})

test('page and images count together, the kept images too', async (t) => {
  const home = makeHome(t)
  const store = openStore(home, { limits: { ...LIMITS, versionBytes: 100 } })
  const { id, bytes } = await store.create(pageInput({ html: textOf(60), assets: [image('a', textOf(40))] }))
  assert.equal(bytes, 100)
  await assertRefused(home, 'too-large', () => store.create(pageInput({ html: textOf(61), assets: [image('a', textOf(40))] })))
  await assertRefused(home, 'too-large', () => store.update({ id, baseVersion: 1, html: textOf(61) }))
  assert.equal((await store.update({ id, baseVersion: 1, html: textOf(59) })).version, 2)
})

test('a version holds 20 images, also together with the kept ones', async (t) => {
  const home = makeHome(t)
  const store = openStore(home)
  const images = Array.from({ length: 21 }, (_, i) => image(`i${i}`, 'x'))
  await assertRefused(home, 'asset-refused', () => store.create(pageInput({ assets: images })))
  const { id } = await store.create(pageInput({ assets: images.slice(0, 20) }))
  await assertRefused(home, 'asset-refused', () => store.update({ id, baseVersion: 1, assets: [images[20]] }))
  assert.equal((await store.update({ id, baseVersion: 1, assets: [image('i0', 'changed')] })).version, 2)
})

test('an artifact takes the versions of the setting, and a restore counts as one', async (t) => {
  const home = makeHome(t)
  const store = openStore(home, { limits: storeLimits(readConfig({ 'artifacts.maxVersions': 5 }).config) })
  const { id } = await store.create(pageInput({ html: '1' }))
  for (let n = 1; n < 5; n++) assert.equal((await store.update({ id, baseVersion: n, html: String(n + 1) })).version, n + 1)
  await assertRefused(home, 'too-many-versions', () => store.update({ id, baseVersion: 5, html: '6' }))
  await assertRefused(home, 'too-many-versions', () => store.restore({ id, version: 1, baseVersion: 5 }))
  // These add no version.
  assert.equal((await store.update({ id, baseVersion: 5, html: '5' })).unchanged, true)
  assert.equal((await store.update({ id, baseVersion: 5, title: 'New' })).ok, true)
  assert.equal((await store.read({ id, version: 1 })).html, '1')
})

/** The bytes that a store takes after these calls, without a limit: ids and times always have one length. */
async function bytesAfter(t, run) {
  const home = makeHome(t)
  await run(openStore(home), home)
  const files = Object.keys(treeOf(rootOf(home))).map((name) => fs.statSync(join(rootOf(home), name))).filter((stats) => stats.isFile())
  const sum = files.reduce((total, { size }) => total + size, 0)
  const { rows } = await openStore(home).list()
  assert.equal(rows.reduce((total, { totalBytes }) => total + totalBytes, 0), sum, 'the list counts every byte of every file')
  return sum
}

const limited = (home, storeBytes) => openStore(home, { limits: { ...LIMITS, storeBytes } })

test('the real bytes of every file count: one byte less than needed is refused', async (t) => {
  const libraries = Array.from({ length: 50 }, (_, i) => ({ name: `library-${i}`, version: '1.0.0' }))
  const assets = Array.from({ length: 20 }, (_, i) => image(`image-${i}`, 'x'))
  const first = (store) => store.create(pageInput({ html: '', libraries, assets }))
  const steps = {
    create: (store) => store.create(pageInput({ html: 'é' })),
    update: (store, id) => store.update({ id, baseVersion: 1, html: 'two' }),
    title: (store, id) => store.update({ id, baseVersion: 1, title: 'Ä lönger title' }),
    restore: async (store, id) => store.restore({ id, version: 1, baseVersion: 2 }),
  }
  for (const [name, step] of Object.entries(steps)) {
    const prepare = async (store) => {
      const { id } = await first(store)
      if (name === 'restore') await store.update({ id, baseVersion: 1, html: 'two' })
      return id
    }
    const needed = await bytesAfter(t, async (store) => step(store, await prepare(store)))
    const home = makeHome(t)
    const id = await prepare(openStore(home))
    await assertRefused(home, 'store-full', () => step(limited(home, needed - 1), id))
    assert.equal((await step(limited(home, needed), id)).ok, true, name)
  }
})

test('many versions with images and libraries cannot pass the limit through meta.json', async (t) => {
  const home = makeHome(t)
  const storeBytes = 200_000
  const store = limited(home, storeBytes)
  const libraries = Array.from({ length: 50 }, (_, i) => ({ name: `${i}-${textOf(90)}`, version: '1'.repeat(50) }))
  const assets = Array.from({ length: 20 }, (_, i) => image(`i${i}`, ''))
  const { id } = await store.create(pageInput({ html: '', libraries, assets }))
  let answer
  let n = 1
  while ((answer = await store.update({ id, baseVersion: n, html: String(n) })).ok) n += 1
  assert.equal(answer.code, 'store-full')
  assert.ok(n > 5 && n < 50, String(n))
  const used = metaBytes(home, id)
  assert.ok(used < storeBytes && used > storeBytes * 0.9, String(used))
})

test('in a full store what adds nothing works, and room comes back only by a delete', async (t) => {
  const home = makeHome(t)
  const { id } = await openStore(home).create(pageInput({ html: textOf(600), title: 'Long title' }))
  const store = limited(home, 600 + metaBytes(home, id))
  await assertRefused(home, 'store-full', () => store.create(pageInput({ html: '' })))
  await assertRefused(home, 'store-full', () => store.update({ id, baseVersion: 1, html: '' }))
  await assertRefused(home, 'store-full', () => store.update({ id, baseVersion: 1, title: 'Longer title' }))
  assert.equal((await store.update({ id, baseVersion: 1, html: textOf(600) })).unchanged, true)
  assert.equal((await store.update({ id, baseVersion: 1, title: 'Short' })).ok, true)
  // Also when a smaller setting leaves the store above its limit.
  assert.equal((await limited(home, 1).update({ id, baseVersion: 1, title: 'Shor2' })).ok, true)
  assert.equal((await store.remove({ id })).ok, true)
  assert.equal((await store.create(pageInput({ html: textOf(600) }))).ok, true)
})

test('a damaged artifact and one of a newer format count with their files', async (t) => {
  const place = (home) => {
    placeArtifact(home, 'aaaaaaaaaaaaaaaa', textOf(26))
    placeArtifact(home, 'bbbbbbbbbbbbbbbb', '{"format": 2}')
  }
  const needed = await bytesAfter(t, async (store, home) => { await store.create(pageInput()); place(home) })
  const home = makeHome(t)
  fs.mkdirSync(rootOf(home), { mode: 0o700 })
  place(home)
  // 26 + 4 and 13 + 4 bytes are taken.
  assert.deepEqual((await openStore(home).list()).rows.map(({ totalBytes }) => totalBytes), [30, 17])
  await assertRefused(home, 'store-full', () => limited(home, needed - 1).create(pageInput()))
  assert.equal((await limited(home, needed).create(pageInput())).ok, true)
})

test('the store holds 1000 artifacts, the unusable ones included', async (t) => {
  const home = makeHome(t)
  const store = openStore(home)
  const { id } = await store.create(pageInput())
  const letters = 'abcdefghij'
  for (let i = 0; i < 998; i++) fs.mkdirSync(join(rootOf(home), `aaaaaaaaaaaaa${[...String(i).padStart(3, '0')].map((digit) => letters[digit]).join('')}`), { mode: 0o700 })
  assert.equal((await store.create(pageInput())).ok, true)
  assert.equal((await store.list()).rows.length, 1000)
  await assertRefused(home, 'store-full', () => store.create(pageInput()))
  assert.equal((await store.update({ id, baseVersion: 1, html: 'two' })).ok, true)
})

test('the largest settings keep a meta.json that can be read back', async (t) => {
  const home = makeHome(t)
  const store = openStore(home, { limits: storeLimits(readConfig({ 'artifacts.maxVersions': 200 }).config) })
  const libraries = Array.from({ length: 50 }, (_, i) => ({ name: `${i}-${textOf(97 - String(i).length)}`, version: '1'.repeat(50) }))
  const assets = Array.from({ length: 20 }, (_, i) => image(`${textOf(38)}${String(i).padStart(2, '0')}`, ''))
  const { id } = await store.create(pageInput({ libraries, assets, title: '😀'.repeat(120), workspace: `/${textOf(4095)}` }))
  const file = join(rootOf(home), id, 'meta.json')
  const meta = JSON.parse(fs.readFileSync(file, 'utf8'))
  const [version] = meta.versions
  meta.versions = Array.from({ length: 200 }, (_, i) => ({ ...version, n: i + 1 }))
  fs.writeFileSync(file, JSON.stringify(meta))
  assert.equal((await store.meta({ id })).meta?.versions.length, 200)
  await assertRefused(home, 'too-many-versions', () => store.update({ id, baseVersion: 200, html: 'x' }))
})
