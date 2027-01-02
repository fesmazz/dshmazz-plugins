import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildPage, NO_PAGE_TEXT } from '../src/page.js'
import { DSH_VERSIONS } from './fakes/dsh.js'
import { resultOf } from './helpers/client-dsh.js'
import { startJoined } from './helpers/client-host.js'
import { textOf } from './helpers/client-react.js'
import { IMAGES } from './helpers/images.js'
import { PROOF } from './helpers/proof.js'
import { rootOf } from './helpers/store.js'

for (const version of DSH_VERSIONS) {
  test(`${version}: tab, card, routes, tool and store work together`, async (t) => {
    const { use, mountTab, mountCard, quiet, opened } = await startJoined(t, version)
    const made = await use({ action: 'create', title: 'Plan', html: '<p>1</p>' })
    const { id } = made.value
    await use({ action: 'update', id, baseVersion: 1, html: '<p>2</p>' })
    const tab = await mountTab()
    await quiet()
    assert.match(tab.text(), /Version 2 · 8 bytes/)
    await tab.press('Plan')
    await quiet()
    assert.equal(textOf(tab.find('pre')[0]), '<p>2</p>')
    assert.equal(tab.frame(), undefined, 'no engine has passed')
    await tab.choose(1)
    await tab.press('Restore')
    await tab.press('Restore version 1')
    await quiet()
    assert.match(tab.text(), /version 3 is the newest now/)
    assert.equal(textOf(tab.find('pre')[0]), '<p>1</p>')
    assert.equal((await use({ action: 'read', id })).value.latest, 3)

    const card = mountCard(resultOf(made.meta))
    await card.press('Open')
    assert.deepEqual(opened, [{ kind: 'dsh-artifacts', params: { id, version: 1 } }])

    await tab.press('Delete')
    await tab.press('Delete for good')
    await quiet()
    assert.match(tab.text(), /The page was deleted.*Nothing here yet/)
    assert.equal((await use({ action: 'list' })).value.total, 0)
  })

  test(`${version}: libraries and images of the real host are named, and its versions are compared`, async (t) => {
    const { use, home, mountTab, quiet } = await startJoined(t, version)
    fs.writeFileSync(join(home, 'project', 'logo.png'), IMAGES.png)
    const { id } = (await use({ action: 'create', title: 'Plan', html: 'a\nb', libraries: ['chart'], assets: [{ name: 'logo', path: 'logo.png' }] })).value
    await use({ action: 'update', id, baseVersion: 1, html: 'a\nc' })
    const tab = await mountTab({ params: { id } })
    await quiet()
    assert.match(tab.text(), /Libraries: chart \d+\.\d+\.\d+/)
    assert.match(tab.text(), new RegExp(`Images: logo \\(${IMAGES.png.length} bytes\\)`))
    await tab.press('Compare')
    await quiet()
    assert.equal(textOf(tab.find('pre')[0]), '  a- b+ c')
  })

  test(`${version}: the frame gets the page, and a fixed text for a damaged version`, async (t) => {
    const { use, home, mountTab, quiet, browse } = await startJoined(t, version, { engines: [PROOF] })
    const { id } = (await use({ action: 'create', title: 'Plan', html: '<p>1</p>' })).value
    const tab = await mountTab({ params: { id } })
    await quiet()
    const framed = async () => { const answer = await browse(tab.frame().props.src); return [answer.status, await answer.text()] }
    assert.deepEqual(await framed(), [200, buildPage({ title: 'Plan', html: '<p>1</p>' })])
    fs.writeFileSync(join(rootOf(home), id, 'v', '1', 'index.html'), 'broken')
    assert.deepEqual(await framed(), [409, NO_PAGE_TEXT])
    await tab.press('Code')
    await quiet()
    assert.match(tab.text(), /files of this page or version are damaged/)
  })
}
