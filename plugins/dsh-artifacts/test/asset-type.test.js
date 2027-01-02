import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { imageTypeOf } from '../src/model.js'
import { DSH_VERSIONS } from './fakes/dsh.js'
import { IMAGES } from './helpers/images.js'
import { startPlugin } from './helpers/plugin.js'
import { rootOf } from './helpers/store.js'

const OTHERS = {
  svg: '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>', text: 'GIF is a word', empty: '', short: '\x89PNG', wave: 'RIFF\x10\x00\x00\x00WAVEfmt ', bmp: 'BM\x00\x00',
  key: '-----BEGIN PRIVATE KEY-----', shifted: ' GIF89a', gif: 'GIF88a', jpeg: '\xff\xd8',
}

test('AS-4: the first bytes give the type', () => {
  for (const [type, data] of Object.entries(IMAGES)) assert.equal(imageTypeOf(data), type)
  assert.equal(imageTypeOf(Buffer.from('GIF87a')), 'gif')
  for (const [what, text] of Object.entries(OTHERS)) assert.equal(imageTypeOf(Buffer.from(text, 'latin1')), undefined, what)
})

for (const version of DSH_VERSIONS) {
  test(`${version}: AS-4, AS-5: the content decides and not the name, and the bytes are copied`, async (t) => {
    const { use, workspace, home } = startPlugin(t, version)
    for (const [type, data] of Object.entries(IMAGES)) fs.writeFileSync(join(workspace, `${type}.txt`), data)
    const { value, content } = await use({ action: 'create', title: 'x', html: 'x', assets: Object.keys(IMAGES).map((type) => ({ name: `a-${type}`, path: `${type}.txt` })) })
    assert.deepEqual(value.assets, Object.entries(IMAGES).map(([type, data]) => ({ name: `a-${type}`, type, bytes: data.length })))
    assert.equal(value.bytes, 1 + Object.values(IMAGES).reduce((sum, data) => sum + data.length, 0))
    assert.match(content[0].text, /Images: a-png \(png, 24 bytes\), /)
    const folder = join(rootOf(home), value.id, 'v/1/assets')
    assert.deepEqual(fs.readdirSync(folder).sort(), ['a-gif.gif', 'a-jpeg.jpeg', 'a-png.png', 'a-webp.webp'])
    fs.writeFileSync(join(workspace, 'png.txt'), 'changed')
    assert.deepEqual(fs.readFileSync(join(folder, 'a-png.png')), IMAGES.png)
    const { value: read, content: [{ text }] } = await use({ action: 'read', id: value.id })
    assert.deepEqual(read.assets, value.assets)
    assert.ok(text.indexOf('a-png (png, 24 bytes)') < text.indexOf('[artifact-data'))

    for (const [what, text] of Object.entries(OTHERS)) {
      fs.writeFileSync(join(workspace, 'logo.png'), Buffer.from(text, 'latin1'))
      const refused = await use({ action: 'create', title: 'x', html: 'x', assets: [{ name: 'logo', path: 'logo.png' }] })
      assert.deepEqual([refused.value.code, refused.value.message], ['asset-refused', 'The image logo was refused: its content is no PNG, JPEG, WebP or GIF.'], what)
    }
    assert.equal((await use({ action: 'list' })).value.total, 1)
  })

  test(`${version}: AS-6: an update keeps the images, and a name given again replaces one`, async (t) => {
    const { use, workspace } = startPlugin(t, version)
    for (const type of ['png', 'gif']) fs.writeFileSync(join(workspace, type), IMAGES[type])
    const { id } = (await use({ action: 'create', title: 'x', html: 'one', assets: [{ name: 'a', path: 'png' }, { name: 'b', path: 'png' }] })).value
    const kept = await use({ action: 'update', id, baseVersion: 1, replacements: [{ old: 'one', new: 'two' }] })
    assert.deepEqual(kept.value.assets.map(({ name, type }) => [name, type]), [['a', 'png'], ['b', 'png']])
    const changed = await use({ action: 'update', id, baseVersion: 2, assets: [{ name: 'a', path: 'gif' }] })
    assert.deepEqual([changed.value.version, changed.value.assets.map(({ name, type }) => [name, type]).sort()], [3, [['a', 'gif'], ['b', 'png']]])
    const same = await use({ action: 'update', id, baseVersion: 3, assets: [{ name: 'a', path: 'gif' }] })
    assert.equal(same.value.unchanged, true)
  })
}
