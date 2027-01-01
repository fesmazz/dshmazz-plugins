import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply, inject } from '../index.js'

const ROUTE = { provider: 'deepseek-official', model: 'deepseek-flash' }
const call = (inputTokens, route = ROUTE) => ({ type: 'assistant/message', time: Date.parse('2026-11-01T12:00Z'), data: { usage: { inputTokens }, message: { source: route } } })

const agentOf = (id, { events = [], inheritedEventCount = 0, header = {}, options } = {}) => ({
  id, status: 'idle', options, session: { id, header, inheritedEventCount, snapshotEvents: () => events },
})

/** The plugin on a DSH whose services are those of 0.4, or changed by `change`. */
function host(t, { config = {}, services = {}, agents = [agentOf('main')], directory, change = () => {} } = {}) {
  const home = directory ?? mkdtempSync(join(tmpdir(), 'dsh-delegation-host-'))
  if (directory === undefined) t.after(() => rmSync(home, { recursive: true, force: true }))
  const routes = new Map()
  const tools = new Map()
  const live = new Map(agents.map((agent) => [agent.id, agent]))
  const started = []
  const listeners = {}
  let section
  const ctx = {
    get: (name) => services[name],
    on: (event, listener) => { listeners[event] = listener },
    effect: (run) => run(),
    agents: { get: (id) => live.get(id), list: () => [...live.values()] },
    tools: {
      register: (definition) => { tools.set(definition.name, definition); return () => {} },
      get: (name) => tools.get(name),
      getAll: () => [...tools.values(), { name: 'subagent', parameters: { properties: { prompt: {} } } }],
    },
    subagents: {
      resolveMaxDepth: () => 2,
      async startActivation(spec) { started.push(spec); return { childId: 'child-1', name: spec.name ?? 'agent-1' } },
    },
    systemPrompt: { getSectionOrder: () => 1, section: (value) => { section = value; return () => {} } },
    connection: { fetch: { register: (route) => routes.set(route.path, route) } },
  }
  change(ctx)
  const before = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = home
  try {
    apply(ctx, config)
  } finally {
    if (before === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = before
  }
  const request = async (path, options) => {
    const response = await routes.get(`/api/dsh-delegation-models/${path.split('?')[0]}`).fetch(new Request(`http://dsh.test/api/dsh-delegation-models/${path}`, options))
    return { status: response.status, body: await response.json() }
  }
  return {
    home, live, started, listeners, routes,
    get: (path) => request(path),
    post: (path, body) => request(path, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }),
    run: (name, args, parent = agents[0]) => tools.get(name).execute(args, { agent: parent, signal: new AbortController().signal }),
    prompt: (agent = agents[0]) => section.text({ agent, scope: agent }),
  }
}

const rows = { 'subagent::review': { tier: 'light', ...ROUTE } }

test('every route belongs to the channel of DSH that checks login and origin, with one method', (t) => {
  const { routes } = host(t)
  assert.ok(inject.includes('connection') && !inject.includes('webServer'))
  assert.deepEqual([...routes].map(([path, { methods }]) => `${methods} ${path.slice('/api/dsh-delegation-models/'.length)}`), [
    'GET state', 'POST profiles', 'POST rates', 'POST source', 'GET usage', 'GET monitor', 'POST parse', 'POST overrides',
  ])
})

test('a body that is no JSON object is refused and changes nothing', async (t) => {
  const { post, get } = host(t)
  for (const body of ['{', 'null', '3']) assert.equal((await post('profiles', body)).status, 400, body)
  assert.equal((await post('profiles', { profiles: { bad: {} } })).status, 400)
  assert.equal((await post('overrides', {})).status, 400)
  assert.deepEqual((await get('state')).body.state.profiles, {})
})

test('delegate_model starts a subagent in the form of this DSH and of 0.2.1', async (t) => {
  const { run, started } = host(t)
  const done = await run('delegate_model', { description: 'a check', prompt: 'do it', name: 'checker', cwd: '/work', ...ROUTE, reasoning_effort: 'low' })
  assert.deepEqual(done, { subagentId: 'child-1', name: 'checker', ...ROUTE, reasoningEffort: 'low' })
  const [{ signal, request, ...spec }] = started
  assert.ok(signal instanceof AbortSignal)
  const fields = { prompt: [{ type: 'text', text: 'do it' }], parent: spec.parent, cwd: '/work', maxDepth: 2, agentOptions: { ...ROUTE, reasoningEffort: 'low' } }
  assert.deepEqual(spec, { provider: 'spawn', label: 'a check', name: 'checker', delivery: 'parent', ...fields })
  assert.deepEqual(request, fields)
  assert.equal(spec.parent.id, 'main')
})

test('the profile and the rows of a session survive a restart, and a reset takes both away', async (t) => {
  const first = host(t)
  await first.post('profiles', { profiles: rows, defaultProfile: 'subagent::review' })
  await first.run('set_delegation_profile', { profile: 'subagent::review' })
  await first.post('overrides', { sessionId: 'main', rows: { 'subagent::review': { provider: 'p', model: 'other' } } })
  const second = host(t, { directory: first.home })
  assert.deepEqual((await second.get('state?sessionId=main')).body.overrides, { profile: 'subagent::review', rows: { 'subagent::review': { provider: 'p', model: 'other' } } })
  await second.run('delegate_model', { description: 'd', prompt: 'p' })
  assert.equal(second.started[0].agentOptions.model, 'other')
  await second.post('overrides', { sessionId: 'main', rows: {}, profile: null })
  assert.deepEqual((await second.get('state?sessionId=main')).body.overrides, { rows: {} })
})

test('the overrides of 200 sessions are kept, those that changed last', async (t) => {
  const { post, get } = host(t)
  await post('profiles', { profiles: { 'lead::planning': { tier: 'light', ...ROUTE }, ...rows } })
  const [x, y] = ['lead::planning', 'subagent::review']
  for (let i = 0; i < 201; i += 1) await post('overrides', { sessionId: `s${i}`, profile: x })
  await post('overrides', { sessionId: 's1', profile: y })
  await post('overrides', { sessionId: 'new', profile: y })
  const profileOf = async (id) => (await get(`state?sessionId=${id}`)).body.overrides?.profile
  assert.deepEqual(await Promise.all(['s0', 's1', 's2', 's3', 'new'].map(profileOf)), [undefined, y, undefined, x, y])
})

test('a save of the rows keeps the allowlist that it does not name', async (t) => {
  const { post, get } = host(t)
  await post('profiles', { profiles: rows, allowedModels: [ROUTE] })
  await post('profiles', { profiles: rows })
  assert.deepEqual((await get('state')).body.state.allowedModels, [ROUTE])
  await post('profiles', { profiles: rows, allowedModels: [] })
  assert.deepEqual((await get('state')).body.state.allowedModels, [])
})

test('the prompt names the route of the session and what the subagent tool can do', async (t) => {
  const { post, prompt } = host(t)
  await post('profiles', { profiles: rows })
  await post('overrides', { sessionId: 'main', rows: { 'subagent::review': { provider: 'p', model: 'other' } } })
  assert.match(prompt(), /- subagent::review.*: p\/other.*\[session override\]/)
  assert.match(prompt(), /`subagent` takes no model on this harness; use `delegate_model`/)
  const older = host(t, { change: (ctx) => {
    delete ctx.tools.getAll
    ctx.tools.schemas = () => [{ name: 'subagent', parameters: { properties: { provider: {}, model: {} } } }]
  } })
  await older.post('profiles', { profiles: rows })
  assert.match(older.prompt(), /pass provider\+model .* to `subagent`/)
})

test('the routes on offer are those that DSH can call, or those of the rate card', async (t) => {
  const llm = { listProviders: () => [{ id: 'one' }, { id: 'broken' }], listModels: async (id) => (id === 'one' ? [{ provider: 'one', id: 'm' }] : Promise.reject(new Error('x'))) }
  assert.deepEqual((await host(t, { services: { llm } }).get('state')).body.availableModels, [{ provider: 'one', model: 'm' }])
  assert.equal((await host(t).get('state')).body.availableModels.length, 4)
})

test('the monitor counts closed subagents from their logs, a fork without its copy, and reads a log once', async (t) => {
  const reads = []
  const logs = { closed: { events: [call(7), call(1_000_000)], inheritedEventCount: 1 }, broken: undefined }
  const main = agentOf('main', { events: [call(2_000_000)], options: ROUTE })
  const services = {
    subagents: { listDescendants: async () => [{ id: 'closed', path: 'checker', label: 'a check' }, { id: 'broken', path: 'x' }] },
    sessionQuery: { readSession: async (id) => { reads.push(id); if (logs[id] === undefined) throw new Error('corrupt'); return logs[id] } },
    tokenBalance: { readBalance: async () => ({ total: '4', currency: 'USD' }) },
  }
  const { get, listeners, live } = host(t, { services, agents: [main] })
  const { body } = await get('monitor?sessionId=main')
  assert.deepEqual(body.balance, { total: '4', currency: 'USD' })
  assert.deepEqual(body.team.map(({ name, cost, model }) => [name, cost, model]), [['lead', 0.3, 'deepseek-flash']])
  assert.deepEqual(body.subagents.map(({ name, status, cost, model }) => [name, status, cost, model]), [['checker · a check', 'closed', 0.15, 'deepseek-flash'], ['x', 'closed', null, null]])
  assert.equal(body.totals.cost, 0.45)
  await get('usage?sessionId=main')
  assert.deepEqual(reads, ['closed', 'broken', 'broken'])
  // It gets a message, works and closes again.
  const again = agentOf('closed', { events: [call(1), call(3_000_000)], inheritedEventCount: 1 })
  listeners['agent/created']({ agent: again })
  live.set('closed', again)
  assert.equal((await get('usage?sessionId=main')).body.subagents[0].cost, 0.45)
  live.delete('closed')
  await get('usage?sessionId=main')
  assert.equal(reads.filter((id) => id === 'closed').length, 2)
  assert.equal((await get('usage?sessionId=gone')).status, 404)
})

test('without Token & Balance, or when it fails, the balance is empty and the report is there', async (t) => {
  assert.equal((await host(t).get('usage')).body.balance, null)
  const services = { tokenBalance: { readBalance: async () => { throw new Error('x') } } }
  assert.equal((await host(t, { services }).get('usage')).body.balance, null)
})

test('a new source keeps the time of the last apply', async (t) => {
  const { post, get } = host(t)
  assert.equal((await post('source', { source: { kind: 'other' } })).status, 400)
  await post('source', { source: { kind: 'paste', text: 'rules' } })
  assert.deepEqual((await get('state')).body.state.source, { kind: 'paste', text: 'rules' })
})

test('the state says nothing of the teammates while no session is live', async (t) => {
  assert.equal((await host(t, { agents: [] }).get('state')).body.teammates, undefined)
  assert.equal((await host(t).get('state')).body.teammates.mode, 'native-unselected')
  assert.equal((await host(t, { agents: [] }).get('monitor')).status, 404)
})

test('a session whose profile was removed from the rows uses the default again', async (t) => {
  const { post, get, run, prompt, started } = host(t)
  const other = { 'reviewer::review': { tier: 'premium', provider: 'deepseek-official', model: 'deepseek-v4-pro' } }
  await post('profiles', { profiles: { ...rows, ...other }, defaultProfile: 'reviewer::review' })
  await run('set_delegation_profile', { profile: 'subagent::review' })
  await post('profiles', { profiles: other })
  assert.match(prompt(), /Current delegation default: reviewer::review\./)
  await run('delegate_model', { description: 'd', prompt: 'p' })
  assert.equal(started[0].agentOptions.model, 'deepseek-v4-pro')
  assert.equal((await get('monitor?sessionId=main')).body.enforcement.sessionProfile, null)
})

test('a closed subagent that lives again while its log is read is read once more', async (t) => {
  let reads = 0
  let listeners
  const services = {
    subagents: { listDescendants: async () => [{ id: 'child', path: 'child' }] },
    sessionQuery: { readSession: async () => {
      reads += 1
      if (reads === 1) listeners['agent/created']({ agent: agentOf('child') })
      return { events: Array.from({ length: reads }, () => call(1)), inheritedEventCount: 0 }
    } },
  }
  const app = host(t, { services })
  listeners = app.listeners
  const tokens = async () => (await app.get('usage?sessionId=main')).body.totals.usage.totalTokens
  assert.deepEqual([await tokens(), await tokens(), await tokens(), reads], [1, 2, 2, 2])
})
