import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { readConfig, storeLimits } from '../src/config.js'
import { image, LIMITS, makeHome, openStore, pageInput, placeArtifact, rootOf, treeOf } from './helpers/store.js'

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

test('the store may be as full as the limit; then only what adds nothing works', async (t) => {
  const home = makeHome(t)
  const store = openStore(home, { limits: { ...LIMITS, storeBytes: 100 } })
  const { id } = await store.create(pageInput({ html: textOf(60) }))
  await assertRefused(home, 'store-full', () => store.create(pageInput({ html: textOf(41) })))
  await assertRefused(home, 'store-full', () => store.update({ id, baseVersion: 1, html: textOf(41) }))
  await assertRefused(home, 'store-full', () => store.restore({ id, version: 1, baseVersion: 1 }).then((answer) => (answer.unchanged ? store.update({ id, baseVersion: 1, html: textOf(41) }) : answer)))
  assert.equal((await store.update({ id, baseVersion: 1, html: textOf(40) })).version, 2)
  await assertRefused(home, 'store-full', () => store.create(pageInput({ html: 'x' })))
  await assertRefused(home, 'store-full', () => store.restore({ id, version: 1, baseVersion: 2 }))
  assert.equal((await store.update({ id, baseVersion: 2, title: 'New' })).ok, true)
  assert.equal((await store.create(pageInput({ html: '' }))).ok, true)
  // Room comes back only when the user deletes.
  assert.equal((await store.remove({ id })).ok, true)
  assert.equal((await store.create(pageInput({ html: textOf(100) }))).ok, true)
})

test('a damaged artifact and one of a newer format count with their files', async (t) => {
  const home = makeHome(t)
  const store = openStore(home, { limits: { ...LIMITS, storeBytes: 100 } })
  await store.create(pageInput({ html: '' }))
  placeArtifact(home, 'aaaaaaaaaaaaaaaa', textOf(26))
  placeArtifact(home, 'bbbbbbbbbbbbbbbb', '{"format": 2}')
  // 26 + 4 and 13 + 4 bytes are taken.
  await assertRefused(home, 'store-full', () => store.create(pageInput({ html: textOf(54) })))
  assert.equal((await store.create(pageInput({ html: textOf(53) }))).ok, true)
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
