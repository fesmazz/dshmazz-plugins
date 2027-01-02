import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { createShelf, shelf } from '../src/shelf.js'
import { createDsh, createAgent, DSH_VERSIONS } from './fakes/dsh.js'
import { toolDefinition } from '../src/tool.js'
import { makeHome, openStore } from './helpers/store.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SHELF = join(ROOT, 'shelf')
const { libraries } = JSON.parse(fs.readFileSync(join(SHELF, 'manifest.json'), 'utf8'))
const hashOf = (data) => createHash('sha256').update(data).digest('hex')

/** A shelf of the test with one file, whose hash can be wrong. */
function shelfWith(t, { text = 'var x = 1', hash = hashOf(text), ...entry } = {}) {
  const folder = makeHome(t)
  fs.writeFileSync(join(folder, 'x.js'), text)
  fs.writeFileSync(join(folder, 'manifest.json'), JSON.stringify({ libraries: [{ name: 'x', version: '1.0.0', title: 'X', global: 'X', file: 'x.js', sha256: hash, ...entry }] }))
  return folder
}

test('T25: every file of the shelf is in the manifest, with version, source, licence and the right hash', () => {
  const files = ['manifest.json', ...libraries.flatMap(({ file, licenseFiles }) => [file, ...licenseFiles])]
  assert.deepEqual(fs.readdirSync(SHELF).sort(), files.sort())
  for (const { name, version, license, licenseFiles, source, file, sha256 } of libraries) {
    assert.equal(hashOf(fs.readFileSync(join(SHELF, file))), sha256, name)
    assert.ok(source.startsWith('https://') && source.includes(version) && license.length > 0)
    for (const licenseFile of licenseFiles) assert.match(fs.readFileSync(join(SHELF, licenseFile), 'utf8'), /Copyright \(c\)[^]*Permission is hereby granted/)
  }
  assert.ok(fs.readdirSync(SHELF).reduce((sum, file) => sum + fs.statSync(join(SHELF, file)).size, 0) < 2 * 1024 * 1024)
})

test('AS-7: the shelf has Chart.js, which sets its global name', () => {
  assert.deepEqual(shelf.libraries, [{ name: 'chart', version: '4.6.4', title: 'Chart.js', global: 'Chart' }])
  assert.deepEqual(shelf.find('chart'), { ok: true, name: 'chart', version: '4.6.4' })
  const { code } = shelf.load({ name: 'chart', version: '4.6.4' })
  assert.equal(hashOf(code), libraries[0].sha256)
  const context = vm.createContext({})
  vm.runInContext(code, context)
  assert.equal(context.Chart.version, '4.6.4')
})

test('AS-8: a file with another hash, or none, is never given', (t) => {
  const changed = shelfWith(t, { hash: hashOf('another text') })
  const gone = shelfWith(t)
  fs.rmSync(join(gone, 'x.js'))
  for (const folder of [changed, gone]) {
    const other = createShelf(folder)
    for (const answer of [other.find('x'), other.load({ name: 'x', version: '1.0.0' })]) {
      assert.equal(answer.code, 'library-unknown')
      assert.match(answer.message, /^The library x cannot be used: its file/)
      assert.ok(!answer.message.includes(folder))
    }
  }
  const good = createShelf(shelfWith(t))
  assert.equal(good.load({ name: 'x', version: '1.0.0' }).code, 'var x = 1')
  assert.equal(good.load({ name: 'x', version: '2.0.0' }).code, 'library-unknown')
})

test('a shelf that cannot be read, or an entry with a path, gives no library and throws nothing', (t) => {
  for (const folder of [join(makeHome(t), 'gone'), shelfWith(t, { file: '../x.js' }), shelfWith(t, { file: '/etc/passwd' }), shelfWith(t, { sha256: 'x' }), shelfWith(t, { global: 'a b' })]) {
    const empty = createShelf(folder)
    assert.deepEqual(empty.libraries, [])
    assert.match(empty.find('x').message, /the shelf has no library/)
  }
})

for (const version of DSH_VERSIONS) {
  test(`${version}: the tool keeps name and version, and refuses an unknown or changed library before it writes`, async (t) => {
    const use = (folder) => {
      const store = openStore(makeHome(t))
      const dsh = createDsh(version)
      dsh.ctx.tools.register(toolDefinition(store, folder && createShelf(folder)))
      const agent = createAgent({ cwd: makeHome(t) })
      return { store, call: (args) => dsh.call('artifact', args, { agent }) }
    }
    const { store, call } = use()
    const made = await call({ action: 'create', title: 'x', html: 'x', libraries: ['chart'] })
    assert.deepEqual(made.value.libraries, [{ name: 'chart', version: '4.6.4' }])
    assert.match(made.content[0].text, /1 bytes\. Libraries: chart 4\.6\.4\. The user/)
    const { id } = made.value
    assert.deepEqual((await call({ action: 'update', id, baseVersion: 1, html: 'y' })).value.libraries, [{ name: 'chart', version: '4.6.4' }], 'AS-6')
    assert.deepEqual((await call({ action: 'update', id, baseVersion: 2, libraries: [] })).value.libraries, [])
    for (const name of ['d3', 'Chart', '../chart', '__proto__', '']) {
      const refused = await call({ action: 'create', title: 'x', html: 'x', libraries: [name] })
      assert.equal(refused.value.code, 'library-unknown', name)
      assert.match(refused.value.message, /the shelf has chart\.$/)
    }
    assert.equal((await store.list()).rows.length, 1)
    const altered = use(shelfWith(t, { hash: hashOf('another text') }))
    assert.equal((await altered.call({ action: 'create', title: 'x', html: 'x', libraries: ['x'] })).value.code, 'library-unknown')
    assert.equal((await altered.store.list()).rows.length, 0)
  })
}
