import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAgent, createDsh, DSH_VERSIONS } from './fakes/dsh.js'

const echo = (extra = {}) => ({
  name: 'artifact', description: 'echo', parameters: { type: 'object' },
  output: { schema: { type: 'object' }, render: (args, value) => [{ type: 'text', text: value.text }], presentationMeta: (args, value) => ({ ok: true, text: value.text }) },
  execute: async (args, exec) => ({ text: `${args.text} in ${exec.agent?.session.header.cwd}` }),
  ...extra,
})
const route = (extra = {}) => ({ path: '/api/dsh-artifacts/status', methods: ['GET'], requestBody: 'buffered', fetch: async () => Response.json({ on: true }), ...extra })

for (const version of DSH_VERSIONS) {
  test(`${version}: a tool runs with frozen arguments and gives text and card data`, async () => {
    const { ctx, call, recorded } = createDsh(version)
    let seen
    ctx.tools.register(echo({ execute: async (args, exec) => { seen = args; return { text: `${args.text} in ${exec.agent.session.header.cwd}` } } }))
    const result = await call('artifact', { text: 'hello' }, { agent: createAgent({ cwd: '/work' }) })
    assert.deepEqual([result.isError, result.content[0].text, result.meta], [false, 'hello in /work', { ok: true, text: 'hello in /work' }])
    assert.ok(Object.isFrozen(seen))
    assert.deepEqual(recorded().tools, ['artifact'])
    assert.equal((await call('other', {})).error.info.code, 'UNKNOWN_TOOL')
  })

  test(`${version}: a second tool of the same name and a tool without output throw`, () => {
    const { ctx, unload, recorded } = createDsh(version)
    ctx.tools.register(echo())
    assert.throws(() => ctx.tools.register(echo()), /already registered/)
    assert.throws(() => ctx.tools.register({ ...echo(), name: 'x', output: undefined }), TypeError)
    assert.throws(() => ctx.tools.register(echo({ name: 'run_code' })), /reserved/)
    unload()
    assert.deepEqual(recorded().tools, [])
    ctx.tools.register(echo())
  })

  test(`${version}: a throw, a value JSON cannot keep and a stop become errors`, async () => {
    const run = async (execute, options) => {
      const { ctx, call } = createDsh(version)
      ctx.tools.register(echo({ execute }))
      return call('artifact', {}, options)
    }
    assert.match((await run(async () => { throw new Error('broken') })).content[0].text, /broken/)
    assert.equal((await run(async () => ({ text: undefined }))).isError, true)
    const stop = new AbortController()
    const stopped = await run(async () => { stop.abort(); return { text: 'done' } }, { signal: stop.signal })
    assert.equal(stopped.error.info.code, 'ABORTED')
  })

  test(`${version}: a guard denies before the tool runs`, async () => {
    const { ctx, call } = createDsh(version)
    let runs = 0
    ctx.tools.register(echo({ execute: async () => { runs += 1; return { text: '' } } }))
    const lift = ctx.tools.guard(({ name }) => (name === 'artifact' ? 'not now' : undefined))
    assert.match((await call('artifact', {})).content[0].text, /not now/)
    assert.equal(runs, 0)
    lift()
    assert.equal((await call('artifact', {})).isError, false)
  })

  test(`${version}: routes are exact, need a login and a body mode`, async () => {
    const { ctx, request } = createDsh(version)
    ctx.connection.fetch.register(route())
    const status = async (...args) => (await request(...args)).status
    assert.equal(await status('/api/dsh-artifacts/status?x=1'), 200)
    assert.equal(await status('/api/dsh-artifacts/status', { isSignedIn: false }), 401)
    assert.equal(await status('/api/dsh-artifacts/status', { method: 'POST' }), 404)
    assert.equal(await status('/api/dsh-artifacts/status/more'), 404)
    assert.equal(await status('/api/dsh-artifacts/status', { headers: { origin: 'http://other.test' } }), 403)
    assert.equal(await status('/api/dsh-artifacts/status', { headers: { origin: 'http://dsh.test' } }), 200)
    assert.throws(() => ctx.connection.fetch.register(route()), /already registered/)
    for (const wrong of [{ path: '/other' }, { path: '/api/a/../b' }, { path: '/api/a/:id' }, { methods: [] }, { methods: ['GET', 'GET'] }]) assert.throws(() => ctx.connection.fetch.register(route({ path: '/api/new', ...wrong })))
    ctx.connection.fetch.register(route({ path: '/api/no-mode', requestBody: undefined }))
    assert.equal(await status('/api/no-mode'), 400)
  })

  test(`${version}: the tab, the slots, the skill and the Sessions`, () => {
    const agent = createAgent({ id: 'a', cwd: '/work' })
    const { ctx, recorded, warnings, unload } = createDsh(version, { agents: [agent] })
    const tab = { id: 'dsh-artifacts', kind: 'dsh-artifacts', title: () => 'Artifacts', guide: [{ id: 'open', order: 1, title: () => 'Artifacts' }] }
    ctx.sidebarRightTabs.register(tab)
    assert.throws(() => ctx.sidebarRightTabs.register(tab), /already registered/)
    assert.throws(() => ctx.sidebarRightTabs.register({ ...tab, id: 'other' }), /already registered/)
    ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key: 'artifact' }, () => null))
    assert.throws(() => ctx.slots.register({ name: 'tool.call.toolview', key: 'artifact' }, () => null), /already has an entry/)
    assert.throws(() => ctx.slots.register({ name: 'sidebar.right.pane.tab' }, () => null), /requires options.key/)
    ctx.skills.register({ name: 'test-app', description: 'Steps.', content: '' })
    ctx.skills.register({ name: 'test-app', description: 'Steps.', content: '' })
    assert.equal(warnings.length, 1)
    assert.deepEqual(recorded(), { tools: [], guards: 0, routes: [], tabs: ['dsh-artifacts'], slots: ['tool.call.toolview:artifact'], skills: ['test-app'] })
    assert.equal(ctx.get('sessions').get('a').header.cwd, '/work')
    assert.equal(ctx.sessions.get('b'), undefined)
    unload()
    assert.deepEqual(recorded().tabs, [])
  })
}

test('the two versions list their tools in different ways', () => {
  const [older, newer] = DSH_VERSIONS.map((version) => createDsh(version).ctx.tools)
  older.register(echo())
  newer.register(echo())
  assert.deepEqual(older.schemas(), [{ name: 'artifact', description: 'echo', parameters: { type: 'object' } }])
  assert.equal(older.getAll, undefined)
  assert.equal(newer.getAll()[0].name, 'artifact')
  assert.equal(newer.schemas, undefined)
  assert.throws(() => createDsh('0.3.0'), TypeError)
})
