import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'
import { createDsh, DSH_VERSIONS } from './fakes/dsh.js'
import { applyIn } from './helpers/plugin.js'
import { makeHome, rootOf } from './helpers/store.js'

const STATUS = '/api/dsh-artifacts/status'
const other = { name: 'artifact', description: 'another plugin', parameters: { type: 'object' }, output: { schema: { type: 'object' }, render: () => [] }, execute: async () => ({}) }

for (const version of DSH_VERSIONS) {
  test(`${version}: TL-13: when the name is taken the part is off, says so and adds only the status`, async (t) => {
    const home = makeHome(t)
    const { ctx, recorded, request, warnings } = createDsh(version)
    ctx.tools.register(other)
    assert.equal(applyIn(home, ctx), undefined)
    assert.deepEqual(recorded(), { tools: ['artifact'], guards: 1, routes: [STATUS], tabs: [], slots: [], skills: [] })
    assert.equal(ctx.tools.get('artifact'), other)
    assert.equal((await (await request(STATUS)).json()).parts.artifacts, 'name-taken')
    assert.match(warnings.join(), /another plugin has a tool named artifact/)
    assert.ok(!fs.existsSync(rootOf(home)))
  })

  test(`${version}: TL-13: the error that DSH has for a list which offers the name counts too`, async (t) => {
    const { ctx, recorded, request } = createDsh(version)
    ctx.tools.register = () => { throw Object.assign(new Error('several definitions'), { name: 'ToolCompositionError' }) }
    applyIn(makeHome(t), ctx)
    assert.deepEqual(recorded().routes, [STATUS])
    assert.equal((await (await request(STATUS)).json()).parts.artifacts, 'name-taken')
  })

  // As root the part refuses earlier, for another reason.
  test(`${version}: the browser part names the taken name as the cause`, { skip: (process.platform !== 'linux' || process.getuid() === 0) && 'for Linux, not as root' }, async (t) => {
    const { ctx, request } = createDsh(version, { profileName: 'tests' })
    ctx.tools.register(other)
    applyIn(makeHome(t), ctx, { 'browser.enabled': true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const { browser } = await (await request(STATUS)).json()
    assert.equal(browser.code, 'part-off')
    assert.match(browser.message, /another plugin already has a tool named artifact/)
  })
}
