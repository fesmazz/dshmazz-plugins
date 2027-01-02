import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createAgent, DSH_VERSIONS } from './fakes/dsh.js'
import { IMAGES } from './helpers/images.js'
import { startPlugin } from './helpers/plugin.js'
import { LIMITS, makeHome, openStore, rootOf } from './helpers/store.js'

const MIB = 1024 * 1024
const OUTSIDE = /refused: its path leaves the folder of the Session\.$/
const create = (use, assets, options) => use({ action: 'create', title: 'x', html: 'x', assets }, options)
const big = (size) => Buffer.concat([IMAGES.png, Buffer.alloc(size - IMAGES.png.length)])

for (const version of DSH_VERSIONS) {
  test(`${version}: AS-2, T8: nothing outside the workspace, and no link, gets into a page`, async (t) => {
    const { use, workspace, home } = startPlugin(t, version)
    const outside = join(workspace, '../outside')
    fs.mkdirSync(outside)
    fs.writeFileSync(join(outside, 'secret.png'), IMAGES.png)
    fs.mkdirSync(`${workspace}-two`)
    fs.writeFileSync(join(`${workspace}-two`, 'a.png'), IMAGES.png)
    fs.writeFileSync(join(workspace, 'a.png'), IMAGES.png)
    fs.mkdirSync(join(workspace, 'inner'))
    fs.writeFileSync(join(workspace, 'inner/b.png'), IMAGES.png)
    fs.symlinkSync(join(outside, 'secret.png'), join(workspace, 'link.png'))
    fs.symlinkSync('a.png', join(workspace, 'own-link.png'))
    fs.symlinkSync(outside, join(workspace, 'folder'))
    fs.symlinkSync('inner', join(workspace, 'inside'))
    execFileSync('mkfifo', [join(workspace, 'pipe')])
    for (const [path, why] of [
      ['../outside/secret.png', OUTSIDE], ['../outside/gone.png', OUTSIDE], ['../nowhere/a.png', OUTSIDE], [join(outside, 'secret.png'), OUTSIDE], ['inner/../../outside/secret.png', OUTSIDE], ['../project-two/a.png', OUTSIDE], ['.', OUTSIDE], ['inner/..', OUTSIDE], ['/etc/passwd', OUTSIDE],
      ['folder/secret.png', OUTSIDE], ['folder/gone.png', OUTSIDE], ['link.png', /it is a link/], ['own-link.png', /it is a link/], ['folder', /it is a link/],
      ['gone.png', /no such file/], ['a.png/x', /no such file/], ['a.png\n', /no such file/], ['inner', /no regular file/], ['pipe', /no regular file/],
    ]) {
      const { value } = await create(use, [{ name: 'logo', path }])
      assert.equal(value.code, 'asset-refused', path)
      assert.match(value.message, why, path)
      assert.ok(!value.message.includes('/') && !value.message.includes('secret'), 'ST-19')
    }
    assert.ok(!fs.existsSync(rootOf(home)), 'nothing is written')
    for (const path of ['a.png', './inner/../a.png', join(workspace, 'a.png'), 'inner/b.png', 'inside/b.png']) assert.equal((await create(use, [{ name: 'logo', path }])).value.ok, true, path)
  })

  test(`${version}: AS-3: an image of 5 MiB is taken and a larger one is not, and together they count for the version`, async (t) => {
    const { use, workspace } = startPlugin(t, version, { config: { 'artifacts.maxVersionMiB': 6 } })
    fs.writeFileSync(join(workspace, 'full.png'), big(5 * MIB))
    fs.writeFileSync(join(workspace, 'over.png'), big(5 * MIB + 1))
    fs.writeFileSync(join(workspace, 'one.png'), big(MIB))
    assert.equal((await create(use, [{ name: 'a', path: 'full.png' }])).value.ok, true)
    assert.match((await create(use, [{ name: 'a', path: 'over.png' }])).value.message, /refused: it has 5242881 bytes and an image can have 5242880\.$/)
    // The stored bytes count: 5 MiB and 1 MiB of images and one byte of page.
    assert.match((await create(use, [{ name: 'a', path: 'full.png' }, { name: 'b', path: 'one.png' }])).value.message, /^The version has 6291457 bytes and the limit is 6291456\.$/)
    const many = Array.from({ length: 20 }, (_, index) => ({ name: `a${index}`, path: 'full.png' }))
    assert.match((await create(use, many)).value.message, /^The list of images has 10485760 bytes/, 'it stops at the second one')
  })

  test(`${version}: another Session has its own folder`, async (t) => {
    const { use, workspace } = startPlugin(t, version)
    fs.writeFileSync(join(workspace, 'a.png'), IMAGES.png)
    const agent = createAgent({ id: 'session-2', cwd: makeHome(t) })
    assert.equal((await create(use, [{ name: 'a', path: 'a.png' }], { agent })).value.code, 'asset-refused')
    assert.equal((await create(use, [{ name: 'a', path: join(workspace, 'a.png') }], { agent })).value.code, 'asset-refused')
  })
}

/** Take one image while `meddle` runs right before or right after the file is opened. */
async function takeWhile(t, when, meddle) {
  const workspace = makeHome(t)
  const outside = makeHome(t)
  fs.mkdirSync(join(workspace, 'in'))
  fs.writeFileSync(join(workspace, 'in/a.png'), IMAGES.png)
  // Of the same size, so that only the identity of the file tells them apart.
  fs.writeFileSync(join(outside, 'a.png'), Buffer.concat([IMAGES.png.subarray(0, 8), Buffer.from('s'.repeat(IMAGES.png.length - 8))]))
  const promises = { ...fs.promises, async open(path, ...rest) {
    if (when === 'before') meddle(workspace, outside)
    const handle = await fs.promises.open(path, ...rest)
    if (when === 'after') meddle(workspace, outside)
    return handle
  } }
  const store = openStore(makeHome(t), { backend: { promises, constants: fs.constants } })
  return store.takeImages(workspace, [{ name: 'a', path: 'in/a.png' }])
}

test('AS-3: a file that is exchanged between check and read is refused', async (t) => {
  const file = (workspace) => join(workspace, 'in/a.png')
  const exchangeFolder = (workspace, outside) => {
    fs.renameSync(join(workspace, 'in'), join(workspace, 'old'))
    fs.symlinkSync(outside, join(workspace, 'in'))
  }
  for (const [what, when, meddle] of [
    ['another file', 'before', (workspace, outside) => fs.renameSync(join(outside, 'a.png'), file(workspace))],
    ['a link', 'before', (workspace, outside) => { fs.rmSync(file(workspace)); fs.symlinkSync(join(outside, 'a.png'), file(workspace)) }],
    ['a folder that became a link', 'before', exchangeFolder],
    ['a folder that became a link after the opening', 'after', exchangeFolder],
    ['a longer file', 'before', (workspace) => fs.appendFileSync(file(workspace), 'more')],
    ['no file', 'before', (workspace) => fs.rmSync(file(workspace))],
  ]) {
    const result = await takeWhile(t, when, meddle)
    assert.deepEqual([result.code, result.message], ['asset-refused', 'The image a was refused: it cannot be read, or it changed meanwhile.'], what)
  }
  const { assets } = await takeWhile(t, 'before', () => {})
  assert.deepEqual(assets, [{ name: 'a', type: 'png', data: IMAGES.png }])
})

test('AS-3: a folder that is exchanged before the check and put back after the opening is refused', async (t) => {
  const workspace = makeHome(t)
  const outside = makeHome(t)
  const folder = join(workspace, 'in')
  const file = join(folder, 'a.png')
  fs.mkdirSync(folder)
  for (const place of [folder, outside]) fs.writeFileSync(join(place, 'a.png'), IMAGES.png)
  let state = 'before'
  const promises = { ...fs.promises,
    // The first look at the file, and the opening, see the file outside. The real path is right again.
    async lstat(path, ...rest) {
      if (path === file && state === 'before') {
        fs.renameSync(folder, join(workspace, 'old'))
        fs.symlinkSync(outside, folder)
        state = 'out'
      }
      return fs.promises.lstat(path, ...rest)
    },
    async open(path, ...rest) {
      const handle = await fs.promises.open(path, ...rest)
      if (path === file && state === 'out') {
        fs.rmSync(folder)
        fs.renameSync(join(workspace, 'old'), folder)
        state = 'back'
      }
      return handle
    },
  }
  const store = openStore(makeHome(t), { backend: { promises, constants: fs.constants } })
  const result = await store.takeImages(workspace, [{ name: 'a', path: 'in/a.png' }])
  assert.equal(state, 'back')
  assert.deepEqual([result.code, result.message], ['asset-refused', 'The image a was refused: it cannot be read, or it changed meanwhile.'])
})

test('a stopped call reads no more images', async (t) => {
  const store = openStore(makeHome(t), { limits: LIMITS })
  const stop = new AbortController()
  stop.abort()
  assert.equal((await store.takeImages(makeHome(t), [{ name: 'a', path: 'a' }], { signal: stop.signal })).code, 'cancelled')
})

test('a damaged image makes its version unreadable for the page, and the source stays readable', async (t) => {
  const { use, workspace, home, get } = startPlugin(t, DSH_VERSIONS[0])
  fs.writeFileSync(join(workspace, 'a.png'), IMAGES.png)
  const { id } = (await create(use, [{ name: 'a', path: 'a.png' }])).value
  fs.writeFileSync(join(rootOf(home), id, 'v/1/assets/a.png'), 'changed')
  assert.equal((await get(`download?id=${id}&v=1`)).status, 409)
  assert.equal(await (await get(`source?id=${id}&v=1`)).text(), 'x')
})
