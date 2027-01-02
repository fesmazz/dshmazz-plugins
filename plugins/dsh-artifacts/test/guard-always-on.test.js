import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createGuard, modeOf } from '../src/guard.js'
import { createDsh, DSH_VERSIONS } from './fakes/dsh.js'
import { applyIn } from './helpers/plugin.js'
import { makeHome } from './helpers/store.js'

const P = 'mcp__playwright-mcp__'
const OWN = ['web', 'headless', 'sdk', 'sdk-minimal', 'acp', 'desktop']
const ON = { 'browser.enabled': true, 'browser.testFolder': '/nowhere/tests' }
const ask = (dsh, name, args = {}) => dsh.ctx.tools.checkGuards({ name, arguments: args })?.reason

/** What mode off does: all of the provider is denied, nothing else. */
function assertOff(dsh, what) {
  for (const name of ['browser_navigate', 'browser_snapshot', 'browser_run_code_unsafe', 'something_new', '']) assert.match(ask(dsh, P + name) ?? '', /^browser-off: /, `${what}: ${name}`)
  for (const name of ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']) {
    assert.match(ask(dsh, name, { server: 'playwright-mcp', uri: 'x' }) ?? '', /^browser-off: /, `${what}: ${name}`)
    assert.equal(ask(dsh, name, { server: 'other' }), undefined)
  }
  for (const name of ['bash', 'artifact', 'run_code', 'mcp__other__browser_navigate', 'mcp__playwright-mcp', 'browser_navigate', 'skill']) assert.equal(ask(dsh, name, { server: 'playwright-mcp' }), undefined, `${what}: ${name}`)
}

test('BT-31: only a known name that is none of the profiles of DSH makes the mode test', () => {
  assert.equal(modeOf({ isSwitchedOn: true, profileName: 'tests' }), 'test')
  for (const profileName of [...OWN, undefined, null, '', 1, {}, ['tests']]) assert.equal(modeOf({ isSwitchedOn: true, profileName }), 'off', String(profileName))
  for (const isSwitchedOn of [false, undefined, 'true', 1]) assert.equal(modeOf({ isSwitchedOn, profileName: 'tests' }), 'off')
})

for (const version of DSH_VERSIONS) {
  test(`${version}: BT-18, BT-40: the provider is denied in every profile but the one for tests, whatever else fails`, (t) => {
    const cases = {
      'no settings': [undefined, { profileName: 'web' }], 'switch off': [{ 'browser.enabled': false }, { profileName: 'tests' }], 'unknown profile': [ON, {}],
      ...Object.fromEntries(OWN.map((profileName) => [`profile ${profileName}`, [ON, { profileName }]])),
      'wrong switch': [{ 'browser.enabled': 'yes' }, { profileName: 'tests' }], 'settings that throw': [new Proxy({}, { ownKeys() { throw new Error('x') }, get() { throw new Error('x') } }), { profileName: 'tests' }],
      'artifacts off': [{ 'artifacts.enabled': false }, {}],
    }
    for (const [what, [config, options]] of Object.entries(cases)) {
      const dsh = createDsh(version, options)
      applyIn(makeHome(t), dsh.ctx, config)
      assertOff(dsh, what)
      dsh.unload()
      assert.equal(ask(dsh, `${P}browser_navigate`), undefined, 'the guard goes with the plugin')
    }
    const broken = {
      'no data folder': (dsh, home) => { fs.rmSync(home, { recursive: true }) },
      'no routes': (dsh) => { dsh.ctx.connection = undefined }, 'no sessions': (dsh) => { dsh.ctx.sessions = undefined },
      'tool refused': (dsh) => { dsh.ctx.tools.register = () => { throw new Error('x') } },
      'no services by name': (dsh) => { dsh.ctx.get = () => { throw new Error('x') } }, 'no log': (dsh) => { dsh.ctx.logger = undefined },
    }
    for (const [what, damage] of Object.entries(broken)) {
      const home = makeHome(t)
      const dsh = createDsh(version, { profileName: 'web' })
      damage(dsh, home)
      applyIn(home, dsh.ctx, ON)
      assertOff(dsh, what)
    }
  })

  test(`${version}: the guard is the first thing that the plugin registers`, (t) => {
    const dsh = createDsh(version, { profileName: 'tests' })
    const order = []
    for (const [name, api] of [['guard', dsh.ctx.tools], ['register', dsh.ctx.tools], ['register', dsh.ctx.connection.fetch]]) {
      const before = api[name]
      api[name] = (...args) => { order.push(name); return before(...args) }
    }
    applyIn(makeHome(t), dsh.ctx, ON)
    assert.equal(order[0], 'guard')
    assert.equal(order.filter((name) => name === 'guard').length, 1)
  })

  test(`${version}: BT-31: the switch in a profile of DSH starts nothing, takes nothing away and says so`, async (t) => {
    const home = makeHome(t)
    const dsh = createDsh(version, { profileName: 'web' })
    applyIn(home, dsh.ctx, ON)
    const { parts, browser } = await (await dsh.request('/api/dsh-artifacts/status')).json()
    assert.deepEqual([parts.artifacts, parts.browser, browser.code], ['on', 'refused', 'browser-profile'])
    assert.deepEqual(dsh.recorded().skills, ['write-artifact'])
    assert.ok(!fs.existsSync(join(home, 'dsh-artifacts', 'run')))
  })

  test(`${version}: without the guard of DSH there is no browser part`, async (t) => {
    const dsh = createDsh(version, { profileName: 'tests' })
    dsh.ctx.tools.guard = () => { throw new Error('x') }
    applyIn(makeHome(t), dsh.ctx, ON)
    const { parts, browser } = await (await dsh.request('/api/dsh-artifacts/status')).json()
    assert.deepEqual([parts.artifacts, parts.browser, browser.code], ['on', 'refused', 'browser-start-failed'])
    assert.deepEqual(dsh.recorded().skills, ['write-artifact'])
    assert.match(dsh.warnings.join(), /did not accept the guard/)
  })
}

test('BT-18: an error inside the guard denies, in both modes', () => {
  const fail = () => { throw new Error('/secret') }
  const parts = { state: () => ({ state: 'on' }), folderOf: () => ({ header: '/t' }), checkFolder: () => ({ ok: true }) }
  for (const broken of [{ state: fail }, { folderOf: fail }, { checkFolder: fail }, { checkFolder: () => undefined }]) {
    const answer = createGuard({ mode: 'test', ...parts, ...broken })({ name: `${P}browser_snapshot`, arguments: {} })
    assert.match(answer, /^browser-tool-denied: /)
    assert.ok(!answer.includes('secret'))
  }
  for (const mode of ['off', 'test']) for (const exec of [undefined, {}, { name: 1 }, { get name() { return fail() } }]) assert.match(createGuard({ mode, ...parts })(exec), /^browser-tool-denied: /)
  assert.match(createGuard({ mode: 'test', ...parts })({ name: `${P}browser_snapshot` }), /^browser-tool-denied: /)
})
