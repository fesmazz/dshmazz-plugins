import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAgent, DSH_VERSIONS } from './fakes/dsh.js'
import { startPlugin } from './helpers/plugin.js'

for (const version of DSH_VERSIONS) {
  test(`${version}: TL-4: two Sessions change one base version and one of them wins`, async (t) => {
    const { use, workspace } = startPlugin(t, version)
    const second = createAgent({ id: 'session-2', cwd: workspace })
    const { id } = (await use({ action: 'create', title: 'x', html: 'zero' })).value
    const change = (html, agent) => use({ action: 'update', id, baseVersion: 1, html }, agent && { agent })
    const answers = (await Promise.all([change('first'), change('second', second)])).map(({ value }) => value)
    const [lost] = answers.filter(({ ok }) => !ok)
    assert.equal(answers.filter(({ ok }) => ok).length, 1)
    assert.equal(lost.code, 'version-conflict')
    assert.match(lost.message, /latest version is 2/)
    const { value } = await use({ action: 'read', id })
    assert.deepEqual([value.latest, value.text], [2, answers[0].ok ? 'first' : 'second'])
  })

  test(`${version}: TL-4: only the latest version is a base`, async (t) => {
    const { use } = startPlugin(t, version)
    const { id } = (await use({ action: 'create', title: 'x', html: 'zero' })).value
    await use({ action: 'update', id, baseVersion: 1, html: 'one' })
    for (const more of [{ html: 'x' }, { title: 'x' }, { replacements: [{ old: 'zero', new: 'x' }] }]) {
      for (const baseVersion of [0, 1, 3, -1]) assert.equal((await use({ action: 'update', id, baseVersion, ...more })).value.code, 'version-conflict')
    }
  })
}
