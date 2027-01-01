import { test } from 'node:test'
import assert from 'node:assert/strict'
import { visibleTools } from '../src/host.js'
import { MAX_LIMITS, createChildLimits } from '../src/links-limit.js'
import { createAgent, createFakeCtx, createSession } from './fakes/dsh.js'
import { TOOL_NAMES, localOf, makeRestore, nameOf, statusOf } from './helpers/restore.js'

// AC-59, T-48: a restored child has at most the tools the root had at the restore,
// and one whose limit is missing or could not be applied can call no tool at all.

const blockedText = (name) => `Linked session ${name} is blocked: its tool restriction could not be applied.`

/** Ask the child to work, and give what its tool calls answered. */
async function callsOf(setup, name, tools, root) {
  const answers = []
  await setup.message(name, async (agent) => {
    for (const tool of tools) answers.push(await setup.run(agent, tool))
  }, root)
  return answers
}

test('the child gets exactly the tools that the root could see at the restore', async (t) => {
  const setup = await makeRestore(t, { children: [1] })
  setup.ctx.tools.register({ name: 'deploy' })
  setup.root.ctx.tools.restrict({ allow: ['read', 'bash', 'send_message'] })
  assert.deepEqual(statusOf(await setup.restore()), [[localOf(1), 'restored']])
  setup.ctx.tools.register({ name: 'later' })
  let seen
  await setup.message(nameOf(setup, 1), async (agent) => {
    seen = visibleTools(setup.ctx.tools, agent).map(({ name }) => name)
    assert.deepEqual(agent.restrictions, [{ allow: seen }])
    // DSH would find no such tool; the guard refuses the call before that.
    for (const name of ['deploy', 'later', 'write']) assert.equal((await setup.run(agent, name)).code, 'child-tool-limit', name)
    for (const name of ['bash', 'run_code']) assert.equal((await setup.run(agent, name)).ran, true, name)
  })
  assert.deepEqual(seen.sort(), ['bash', 'read', 'send_message'])
  assert.equal((await setup.run(setup.root, 'write')).ran, true, 'the root has no limit of this plugin')
})

test('a child whose restriction throws is blocked and reported', async (t) => {
  const setup = await makeRestore(t)
  const { restrictFor } = setup.ctx.tools
  let calls = 0
  setup.ctx.tools.restrictFor = (...args) => { if (++calls === 1) throw new Error('/secret/place'); restrictFor(...args) }
  const done = await setup.restore()
  const [first, second] = done.children
  assert.deepEqual([first.status, second.status], ['failed:restrict', 'restored'])
  assert.ok(!done.text.includes('/secret'))
  assert.match(done.text, /every tool call in it is refused/)
  setup.ctx.tools.restrictFor = () => { throw new Error('x') }
  for (const answer of await callsOf(setup, first.name, [...TOOL_NAMES, 'run_code'])) {
    assert.deepEqual([answer.ran, answer.code, answer.text], [false, 'restrict', blockedText(first.name)])
  }
  assert.equal((await setup.restore()).children[0].status, 'failed:restrict', 'it is not called restored later')
})

test('an empty list blocks the child', async (t) => {
  for (const hide of [(root) => root.ctx.tools.restrict({ allow: [] }), (root, ctx) => { ctx.tools.definitions = () => { throw new Error('x') } }]) {
    const setup = await makeRestore(t, { children: [1] })
    const { definitions } = setup.ctx.tools
    hide(setup.root, setup.ctx)
    assert.equal((await setup.restore()).children[0].status, 'failed:restrict')
    setup.ctx.tools.definitions = definitions
    const [answer] = await callsOf(setup, nameOf(setup, 1), ['read'])
    assert.deepEqual([answer.ran, answer.text], [false, blockedText(nameOf(setup, 1))])
  }
})

test('after a restart a child is blocked until it is restored again', async (t) => {
  const setup = await makeRestore(t, { children: [1] })
  await setup.restore()
  const root = await setup.restart()
  const name = nameOf(setup, 1)
  assert.deepEqual((await callsOf(setup, name, ['read'], root)).map(({ code, text }) => [code, text]), [['restrict', blockedText(name)]])
  root.ctx.tools.restrict({ allow: ['read'] })
  assert.deepEqual(statusOf(await setup.restore({}, { agent: root })), [[localOf(1), 'already-restored']])
  assert.deepEqual((await callsOf(setup, name, ['read', 'bash'], root)).map(({ ran }) => ran), [true, false], 'the list is that of the root now')
  assert.equal(setup.subagents.activations.length, 1)
})

test('a child that works while it is restored again gets its limit at once', async (t) => {
  const setup = await makeRestore(t, { children: [1] })
  await setup.restore()
  const root = await setup.restart()
  const ran = []
  await setup.message(nameOf(setup, 1), async (agent) => {
    ran.push((await setup.run(agent, 'read')).ran)
    await setup.restore({}, { agent: root })
    ran.push((await setup.run(agent, 'read')).ran)
  }, root)
  assert.deepEqual(ran, [false, true])
})

test('a tool that another plugin gives to the child alone is refused', async (t) => {
  const setup = await makeRestore(t, { children: [1] })
  setup.ctx.on('agent/created', async ({ agent }) => { setup.ctx.tools.registerFor(agent, { name: 'own_tool' }) })
  assert.equal((await setup.restore()).children[0].status, 'restored')
  const [own, read] = await callsOf(setup, nameOf(setup, 1), ['own_tool', 'read'])
  assert.deepEqual([own.ran, own.code, read.ran], [false, 'child-tool-limit', true])
  assert.equal(own.text, `Linked session ${nameOf(setup, 1)} may only use the tools that the session which restored it had.`)
})

test('a subagent of a child has the limit of the child', async (t) => {
  const setup = await makeRestore(t, { children: [1], subagents: { maxDepth: 2 } })
  const { ctx, root } = setup
  root.ctx.tools.restrict({ allow: ['read', 'subagent'] })
  await setup.restore()
  let copied
  ctx.subagents.registerProvider({ name: 'spawn', capabilities: { depthLimit: true }, prepareContinuable: async () => (copied === undefined ? {} : { seed: copied }) })
  const spawn = async (parent, name) => {
    const seen = []
    const own = ctx.subagents.turn
    ctx.subagents.turn = async (agent) => { for (const tool of ['read', 'bash']) seen.push((await setup.run(agent, tool)).ran) }
    const { result } = await ctx.subagents.startActivation({ provider: 'spawn', name, label: 'l', parent, delivery: 'caller', signal: new AbortController().signal, prompt: [{ type: 'text', text: 'go' }] })
    await result
    ctx.subagents.turn = own
    return seen
  }
  await setup.message(nameOf(setup, 1), async (agent) => {
    assert.deepEqual(await spawn(agent, 'fresh'), [true, false])
    // A fork starts with the events of the child, marker included.
    const { events, inheritedEventCount } = agent.session
    copied = events.slice(0, inheritedEventCount - 1)
    assert.deepEqual(await spawn(agent, 'fork'), [true, false])
  })
  copied = undefined
  assert.deepEqual(await spawn(root, 'ordinary'), [true, true], 'a subagent of the root is left to DSH')
  // Without a list the subagents are blocked with the child.
  const again = await setup.restart()
  ctx.subagents.registerProvider({ name: 'spawn', capabilities: { depthLimit: true }, prepareContinuable: async () => ({}) })
  await setup.message(nameOf(setup, 1), async (agent) => { assert.deepEqual(await spawn(agent, 'late'), [false, false]) }, again)
})

test('a fork that the user made of a child is a Session of its own', async (t) => {
  const setup = await makeRestore(t, { children: [1] })
  const { children: [{ session }] } = await setup.restore()
  const { header, events } = setup.subagents.records.get(session)
  const { origin, parentSession, delegationDepth, ...own } = header
  const agent = createAgent({ session: createSession('fork', { ...own, id: 'fork' }, [...events]), tools: setup.ctx.tools })
  assert.deepEqual([origin, typeof parentSession, delegationDepth], ['subagent', 'string', 1])
  assert.equal((await setup.run(agent, 'bash')).ran, true)
})

test('a limit that cannot be looked up blocks, and the oldest lists go first', () => {
  const { tools } = createFakeCtx()
  tools.register({ name: 'read' })
  const agent = createAgent({ session: createSession('s0', { origin: 'subagent' }), tools })
  const broken = createChildLimits({ tools, ancestryOf: () => { throw new Error('x') } })
  assert.equal(broken.guard({ agent, name: 'read' }).info.code, 'restrict')
  assert.equal(broken.guard({ name: 'read' }), undefined, 'a call without an agent is none of a child')

  const limits = createChildLimits({ tools, ancestryOf: (one) => [{ session: one.session, marker: { role: 'child' } }] })
  limits.set('s0', ['read'])
  assert.deepEqual([limits.restrict(agent), limits.guard({ agent, name: 'read' })], [true, undefined])
  for (let i = 1; i <= MAX_LIMITS; i++) limits.set(`s${i}`, ['read'])
  assert.equal(limits.guard({ agent, name: 'read' }).info.code, 'restrict')
})

test('the listener never throws and never answers', async () => {
  const { tools } = createFakeCtx()
  const limits = createChildLimits({ tools, ancestryOf: () => [] })
  limits.set('s', ['read'])
  for (const payload of [{}, { agent: undefined }, { agent: {} }, { agent: { session: { id: 's' } } }]) assert.equal(await limits.onCreated(payload), undefined)
})

// ---- a chain of ancestors that is not complete ----

const plainProvider = { name: 'spawn', capabilities: {}, prepareContinuable: async () => ({}) }

/** Start an ordinary subagent of `parent` and wait until it is closed. */
async function spawned({ ctx }, parent, name) {
  const { turn } = ctx.subagents
  ctx.subagents.turn = undefined
  await (await ctx.subagents.startActivation({ provider: 'spawn', name, label: 'l', prompt: [], parent, delivery: 'caller', signal: new AbortController().signal })).result
  ctx.subagents.turn = turn
}

/** A restored child with a subagent of its own, and an ordinary subagent of the root. All are closed. */
async function makeGrandchild(t) {
  const setup = await makeRestore(t, { children: [1], subagents: { maxDepth: 2 }, config: { 'delivery.loadTimeoutMs': 100 } })
  const { children: [{ session }] } = await setup.restore()
  setup.subagents.registerProvider(plainProvider)
  await setup.message(nameOf(setup, 1), (agent) => spawned(setup, agent, 'grandchild'))
  await spawned(setup, setup.root, 'helper')
  return { ...setup, childId: session, grandchild: `${nameOf(setup, 1)}/grandchild` }
}

const codesOf = async (...args) => (await callsOf(...args)).map(({ ran, code }) => code ?? ran)

test('a subagent of a child is blocked when the stored child cannot be read', async (t) => {
  const setup = await makeGrandchild(t)
  const { ctx, root, childId, grandchild } = setup
  assert.deepEqual(await codesOf(setup, grandchild, ['read', 'run_code']), [true, true], 'the limit of the child is known')
  const { open } = ctx.sessionPersistence
  // The time cap of a load does not keep the process running.
  const alive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(alive))
  const broken = { throws: async () => { throw new Error('x') }, hangs: () => new Promise(() => {}) }
  for (const agentOf of [async () => root, () => setup.restart()]) {
    const agent = await agentOf()
    for (const [how, fail] of Object.entries(broken)) {
      ctx.sessionPersistence.open = (id, ...rest) => (id === childId ? fail() : open(id, ...rest))
      assert.deepEqual(await codesOf(setup, grandchild, ['read', 'run_code'], agent), ['restrict', 'restrict'], how)
      assert.deepEqual(await codesOf(setup, 'helper', ['read', 'bash'], agent), [true, true], `${how}: a direct subagent of the root is left to DSH`)
    }
    ctx.sessionPersistence.open = open
  }
  assert.deepEqual(await codesOf(setup, grandchild, ['read'], ctx.agents.get(root.session.id)), ['restrict'], 'readable, but without a limit since the restart')
})

test('an ordinary subagent below too many levels is refused with a text that is true of it', async (t) => {
  const setup = await makeRestore(t, { children: [1], subagents: { maxDepth: 12, maxActive: 20 } })
  setup.subagents.registerProvider(plainProvider)
  const answers = []
  const deeper = async (parent, level) => {
    const own = setup.ctx.subagents.turn
    setup.ctx.subagents.turn = async (agent) => {
      answers.push(await setup.run(agent, 'read'))
      if (level < 10) await deeper(agent, level + 1)
    }
    await (await setup.ctx.subagents.startActivation({ provider: 'spawn', name: `n${level}`, label: 'l', prompt: [{ type: 'text', text: 'go' }], parent, delivery: 'caller', signal: new AbortController().signal })).result
    setup.ctx.subagents.turn = own
  }
  await deeper(setup.root, 1)
  assert.deepEqual([answers[0].ran, answers.at(-1).code], [true, 'restrict'])
  assert.match(answers.at(-1).text, /^Subagent \S+ is blocked: .*too many levels.*could belong to a linked session/)
  assert.ok(answers.every(({ text }) => !String(text).startsWith('Linked session')))
})

test('a direct subagent of the root stays free also when only the subagent service knows the root', async (t) => {
  const setup = await makeGrandchild(t)
  const { ctx, root, grandchild } = setup
  ctx.sessionPersistence.open = async () => { throw new Error('x') }
  ctx.sessions.get = () => undefined
  assert.deepEqual(await codesOf(setup, 'helper', ['read'], root), [true])
  assert.deepEqual(await codesOf(setup, grandchild, ['read'], root), ['restrict'])
})

test('a gap below a root that was never imported blocks nobody', async (t) => {
  const setup = await makeGrandchild(t)
  const { ctx } = setup
  const plain = setup.agentFor('plain')
  ctx.sessions.enter(plain.session)
  ctx.agents.add(plain)
  await spawned(setup, plain, 'one')
  await setup.message('one', (agent) => spawned(setup, agent, 'two'), plain)
  ctx.sessionPersistence.open = async () => { throw new Error('x') }
  assert.deepEqual(await codesOf(setup, 'one/two', ['bash'], plain), [true])
})

test('a child whose own marker is damaged is blocked', async (t) => {
  const setup = await makeGrandchild(t)
  const record = setup.subagents.records.get(setup.childId)
  record.events = JSON.parse(JSON.stringify(record.events).replace('\\"v\\":1', '\\"v\\":2'))
  const root = await setup.restart()
  assert.deepEqual(await codesOf(setup, nameOf(setup, 1), ['read'], root), ['restrict'])
  assert.deepEqual(await codesOf(setup, setup.grandchild, ['read'], root), ['restrict'])
})
