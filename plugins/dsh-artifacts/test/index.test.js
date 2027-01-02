import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import * as plugin from '../index.js'
import { ROUTES } from '../src/routes.js'
import { createDsh, DSH_VERSIONS } from './fakes/dsh.js'
import { applyIn, startPlugin } from './helpers/plugin.js'
import { makeHome, placeLock, rootOf } from './helpers/store.js'

const PATHS = ROUTES.map(({ path }) => path)
const STATUS = '/api/dsh-artifacts/status'
/** What stands once the plugin is loaded, whatever fails after the guard. */
const GUARDED = { tools: [], guards: 1, routes: [], tabs: [], slots: [], skills: [] }
const NOTHING = { ...GUARDED, guards: 0 }
const statusOf = async ({ request }) => (await request(STATUS)).json()

/** Wait until `isDone`, for at most two seconds. */
async function until(isDone) {
  for (let n = 0; n < 200 && !isDone(); n++) await sleep(10)
  assert.ok(isDone())
}

test('the name and the services of the plugin', () => {
  assert.equal(plugin.name, 'artifacts')
  assert.deepEqual(plugin.inject, ['tools', 'connection', 'sessions'])
})

for (const version of DSH_VERSIONS) {
  test(`${version}: the plugin adds the tool and the routes, and they go with it`, (t) => {
    for (const config of [undefined, null, {}, 'wrong', { 'artifacts.enabled': 'maybe' }]) {
      const dsh = createDsh(version)
      assert.equal(applyIn(makeHome(t), dsh.ctx, config), undefined)
      assert.deepEqual(dsh.recorded(), { ...GUARDED, tools: ['artifact'], routes: PATHS, skills: ['write-artifact'] })
      dsh.unload()
      assert.deepEqual(dsh.recorded(), NOTHING)
    }
  })

  test(`${version}: a DSH without skills, or one that refuses the skill, keeps the tool and the routes`, (t) => {
    const without = createDsh(version)
    without.ctx.inject = () => {}
    const refusing = createDsh(version)
    refusing.ctx.skills.register = () => { throw new Error('/secret') }
    const older = createDsh(version)
    delete older.ctx.inject
    for (const dsh of [without, refusing, older]) {
      applyIn(makeHome(t), dsh.ctx)
      assert.deepEqual(dsh.recorded(), { ...GUARDED, tools: ['artifact'], routes: PATHS })
    }
    assert.equal(without.warnings.length, 0)
    for (const { warnings } of [refusing, older]) assert.deepEqual(warnings, ['artifacts: DSH did not accept the skill of the plugin; the tool works without it'])
  })

  test(`${version}: a part that is off adds only the status and touches no file`, async (t) => {
    const home = makeHome(t)
    const dsh = createDsh(version)
    applyIn(home, dsh.ctx, { 'artifacts.enabled': false, 'computer.enabled': true, wrong: 1 })
    assert.deepEqual(dsh.recorded(), { ...GUARDED, routes: [STATUS] })
    const { parts, isSwitchedOn, warnings } = await statusOf(dsh)
    assert.equal(isSwitchedOn, false)
    assert.deepEqual(parts, { artifacts: 'off', browser: 'off', computer: 'off' })
    assert.deepEqual(warnings.length, 2)
    assert.match(warnings.join(), /Unknown setting wrong.*computer\.enabled has no effect/)
    assert.deepEqual(fs.readdirSync(home), [])
  })

  test(`${version}: the start cleans up what a stopped write has left`, async (t) => {
    const { home, use, ctx } = startPlugin(t, version)
    await use({ action: 'create', title: 'x', html: 'x' })
    const left = join(rootOf(home), '.new-0123456789abcdef')
    fs.mkdirSync(left, { mode: 0o700 })
    placeLock(home)
    applyIn(home, createDsh(version).ctx)
    await sleep(100)
    assert.ok(fs.existsSync(left), 'a busy lock is not waited for')
    fs.rmSync(join(rootOf(home), 'lock'))
    applyIn(home, createDsh(version).ctx)
    await until(() => !fs.existsSync(left))
    assert.ok(ctx)
  })

  test(`${version}: an unsafe folder is said in the status until it is repaired`, async (t) => {
    const dsh = startPlugin(t, version)
    assert.equal((await statusOf(dsh)).parts.artifacts, 'on')
    await dsh.use({ action: 'create', title: 'x', html: 'x' })
    fs.chmodSync(rootOf(dsh.home), 0o755)
    const { parts, warnings } = await statusOf(dsh)
    assert.equal(parts.artifacts, 'store-place-unsafe')
    assert.match(warnings.join(), /set its mode to 0700/)
    assert.ok(!warnings.join().includes(dsh.home))
    assert.equal((await dsh.get('list')).status, 500)
    fs.chmodSync(rootOf(dsh.home), 0o700)
    assert.deepEqual([(await statusOf(dsh)).parts.artifacts, (await statusOf(dsh)).warnings], ['on', []])
  })

  test(`${version}: a data folder that does not exist stops nothing`, async (t) => {
    const dsh = createDsh(version)
    applyIn(join(makeHome(t), 'gone'), dsh.ctx)
    assert.equal((await statusOf(dsh)).parts.artifacts, 'store-place-unsafe')
    await until(() => dsh.warnings.length > 0)
    assert.match(dsh.warnings[0], /^artifacts: The artifact folder cannot be used/)
  })

  test(`${version}: apply never throws, and a refused route leaves no half of the part`, async (t) => {
    const taken = createDsh(version)
    taken.ctx.connection.fetch.register({ path: '/api/dsh-artifacts/page', methods: ['GET'], requestBody: 'buffered', fetch: async () => new Response('other') })
    applyIn(makeHome(t), taken.ctx)
    assert.deepEqual(taken.recorded(), { ...GUARDED, routes: ['/api/dsh-artifacts/page', STATUS] })
    const { parts, isSwitchedOn, warnings } = await statusOf(taken)
    assert.deepEqual([parts.artifacts, isSwitchedOn, warnings.length], ['off', true, 1])

    const refused = createDsh(version)
    refused.ctx.tools.register = () => { throw new TypeError('unsupported JSON schema') }
    applyIn(makeHome(t), refused.ctx)
    assert.deepEqual(refused.recorded().routes, [STATUS])
    assert.equal((await statusOf(refused)).parts.artifacts, 'off')

    const home = makeHome(t)
    for (const ctx of [{}, { ...createDsh(version).ctx, connection: undefined }, { ...createDsh(version).ctx, logger: { warn() { throw new Error('x') } }, tools: undefined }]) assert.equal(applyIn(home, ctx), undefined)
    const hostile = new Proxy({}, { ownKeys() { throw new Error('x') }, get() { throw new Error('x') } })
    assert.equal(applyIn(home, createDsh(version).ctx, hostile), undefined)
  })
}
