import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createGuard, TEST_TOOLS } from '../src/guard.js'
import { createDsh, DSH_VERSIONS } from './fakes/dsh.js'
import { applyIn, startPlugin } from './helpers/plugin.js'
import { makeHome } from './helpers/store.js'

const ON = { 'browser.enabled': true, 'browser.testFolder': '/nowhere/tests' }
const plain = (name) => ({ name, description: name, parameters: { type: 'object' }, output: { schema: { type: 'string' }, render: () => [] }, execute: async () => 'ran' })
/** Ways to more rights: shell, files, children, programs, schedules, other servers, and names that nobody knows. */
const WIDER = [
  'bash', 'terminal', 'write', 'edit', 'read', 'str_replace_editor', 'web_search', 'web_fetch', 'agent', 'task', 'send_message', 'workflow', 'run_code', 'schedule_create', 'cron_create',
  'working_directory', 'team_task_create', 'mcp__other__browser_navigate', 'mcp__other__artifact', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  'made_for_one_agent', 'Artifact', 'artifact ', 'artifact2', 'skills', '', '__proto__', 'constructor',
]

test('BT-22: in mode test nothing passes but the fixed list, for every caller and in every state of the part', () => {
  assert.deepEqual(TEST_TOOLS, ['artifact', 'skill', 'ask_user_question'])
  const callers = {
    session: { agent: { session: { header: { cwd: '/t' } } } }, child: { agent: { session: { header: { cwd: '/t' } }, parent: {} } }, 'without an agent': {},
    program: { agent: {}, rootCallId: 'root', callId: 'inner' }, schedule: { agent: { session: { header: {} } }, origin: 'schedule' },
  }
  for (const state of [undefined, { state: 'checking' }, { state: 'on' }, { state: 'refused', code: 'browser-system', message: 'x' }]) {
    const guard = createGuard({ mode: 'test', state: () => state, folderOf: () => ({ header: '/t' }), checkFolder: () => ({ ok: true }) })
    for (const [who, call] of Object.entries(callers)) {
      for (const name of WIDER) assert.match(guard({ ...call, name, arguments: { server: 'other' } }) ?? '', /^browser-tool-denied: /, `${who}: ${name}`)
      for (const name of TEST_TOOLS) assert.equal(guard({ ...call, name, arguments: {} }), undefined, `${who}: ${name}`)
    }
  }
})

for (const version of DSH_VERSIONS) {
  test(`${version}: BT-22: in the test profile the tools of others do not run, also while the part is refused`, async (t) => {
    const dsh = createDsh(version, { profileName: 'tests' })
    for (const name of WIDER.filter((name) => name !== 'run_code')) dsh.ctx.tools.register(plain(name))
    for (const name of ['skill', 'ask_user_question', 'mcp__playwright-mcp__browser_snapshot']) dsh.ctx.tools.register(plain(name))
    applyIn(makeHome(t), dsh.ctx, ON)
    for (const phase of ['starting', 'refused']) {
      for (const name of WIDER.filter((name) => name !== 'run_code')) {
        const { isError, error } = await dsh.call(name, {})
        assert.ok(isError && error.message.startsWith('browser-tool-denied: '), `${phase}: ${name}`)
      }
      for (const name of ['skill', 'ask_user_question']) assert.equal((await dsh.call(name, {})).value, 'ran')
      const { isError, error } = await dsh.call('mcp__playwright-mcp__browser_snapshot', {})
      assert.ok(isError && /^browser-/.test(error.message))
      if (phase === 'starting') await sleep(50)
      else assert.match(error.message, /^browser-(?:sandbox-missing|test-folder|system): /)
    }
    dsh.unload()
    assert.equal(dsh.ctx.tools.checkGuards({ name: 'bash', arguments: {} }), undefined)
  })

  test(`${version}: the test profile has both skills and the two actions, and a report needs no browser`, async (t) => {
    const dsh = startPlugin(t, version, { config: ON, profileName: 'tests' })
    assert.deepEqual(dsh.recorded().skills, ['write-artifact', 'test-web-app'])
    await sleep(50)
    const made = await dsh.use({ action: 'report', title: 'T', target: 'app', steps: [{ text: 'open', result: 'not-run' }] })
    assert.deepEqual([made.value.ok, made.value.kind], [true, 'report'])
    const { code } = (await dsh.use({ action: 'preview', id: made.value.id })).value
    assert.match(code, /^browser-(?:sandbox-missing|test-folder|system)$/)
    const { parts, browser } = await (await dsh.get('status')).json()
    assert.deepEqual([parts.browser, browser.code, browser.allowedPorts, browser.decisions], ['refused', code, [], []])
    assert.ok(!JSON.stringify(browser).includes('/nowhere'))
    dsh.unload()
  })
}
