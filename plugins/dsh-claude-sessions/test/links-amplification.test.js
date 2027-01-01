import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { MAX_ROOTS, createMessageBound } from '../src/links-messages.js'
import { allowFirst } from './helpers/policy.js'
import { makeRestore, nameOf } from './helpers/restore.js'

// AC-42, T-47: a restore wakes nobody, and messages inside a restored tree stop at
// a limit for each child and for the whole tree.

const LIMITS = { 'links.maxMessagesPerChild': 3, 'links.maxMessagesPerTree': 5 }
const CHILD_TEXT = 'Linked-session message limit reached (3 messages to one linked session). Ask the user before sending more.'
const TREE_TEXT = 'Linked-session message limit reached (5 messages between linked sessions). Ask the user before sending more.'

/** Call `send_message` as DSH's pipeline does; `ran` says whether it was sent. */
const send = (setup, agent, name) => setup.run(agent, 'send_message', { agent: name, message: 'hi' })
const sent = async (setup, agent, name, times) => {
  let count = 0
  for (let i = 0; i < times; i++) if ((await send(setup, agent, name)).ran) count++
  return count
}
/** The live agent of a child, for calls outside of a turn. */
async function agentOf(setup, name) {
  let child
  await setup.message(name, async (agent) => { child = agent })
  return child
}

test('a restore starts no agent, sends no message and calls no model', async (t) => {
  const setup = await makeRestore(t, { count: 3, children: [1, 2, 3] })
  await setup.restore()
  const { modelCalls, messages, notices, agents } = setup.subagents
  assert.deepEqual([modelCalls, messages, notices, agents.size, setup.root.steerLog], [[], [], [], 0, []])
})

test('messages to one child stop at the limit of the child', async (t) => {
  const setup = await makeRestore(t, { config: LIMITS })
  await setup.restore()
  assert.equal(await sent(setup, setup.root, nameOf(setup, 1), 5), 3)
  const refused = await send(setup, setup.root, nameOf(setup, 1))
  assert.deepEqual([refused.ran, refused.code, refused.text], [false, 'message-limit', CHILD_TEXT])
  assert.equal(await sent(setup, setup.root, nameOf(setup, 2), 1), 1, 'another child has its own')
})

test('the limit of the tree counts every sender and every target of the tree', async (t) => {
  const setup = await makeRestore(t, { config: { ...LIMITS, 'links.maxMessagesPerChild': 100 } })
  await setup.restore()
  const first = await agentOf(setup, nameOf(setup, 1))
  setup.subagents.agents.set(first.session.id, { agent: first, root: setup.root })
  assert.equal(await sent(setup, setup.root, nameOf(setup, 1), 2), 2)
  assert.equal(await sent(setup, first, 'lead', 2), 2)
  assert.equal(await sent(setup, first, nameOf(setup, 2), 1), 1)
  for (const [agent, name] of [[setup.root, nameOf(setup, 2)], [first, 'lead'], [first, nameOf(setup, 2)]]) assert.equal((await send(setup, agent, name)).text, TREE_TEXT)
})

test('a child and the root that answer each other stop at the limit of the tree', async (t) => {
  const setup = await makeRestore(t, { children: [1], config: { ...LIMITS, 'links.maxMessagesPerChild': 100, 'links.maxMessagesPerTree': 20 } })
  await setup.restore()
  const child = await agentOf(setup, nameOf(setup, 1))
  let sends = 0
  for (let turn = 0; turn < 1000; turn++) {
    const [from, to] = turn % 2 === 0 ? [setup.root, nameOf(setup, 1)] : [child, 'lead']
    if (!(await send(setup, from, to)).ran) break
    sends++
  }
  assert.equal(sends, 20)
})

test('a target or a tree without a restored child is not counted', async (t) => {
  const setup = await makeRestore(t, { config: LIMITS })
  const { subagents, root } = setup
  subagents.registerProvider({ name: 'spawn', capabilities: {}, prepareContinuable: async () => ({}) })
  await (await subagents.startActivation({ provider: 'spawn', name: 'helper', label: 'l', prompt: [], parent: root, delivery: 'caller', signal: new AbortController().signal })).result
  assert.equal(await sent(setup, root, 'helper', 10), 10, 'nothing is restored yet')
  await setup.restore()
  assert.equal(await sent(setup, root, 'helper', 10), 10, 'an ordinary subagent')
  assert.equal(await sent(setup, root, 'nobody', 10), 10, 'DSH refuses it itself')
  assert.equal(await sent(setup, setup.agentFor('plain'), nameOf(setup, 1), 10), 10, 'another Session')
  assert.equal(await sent(setup, root, nameOf(setup, 1), 10), 3)
  assert.equal((await setup.run(root, 'bash')).ran, true)
})

test('a Session id counts like the name', async (t) => {
  const setup = await makeRestore(t, { children: [1], config: LIMITS })
  const { children: [{ session }] } = await setup.restore()
  assert.equal(await sent(setup, setup.root, session, 5), 3)
  assert.equal((await send(setup, setup.root, nameOf(setup, 1))).text, CHILD_TEXT)
})

test('a subagent of a child belongs to the child', async (t) => {
  const setup = await makeRestore(t, { children: [1], config: LIMITS, subagents: { maxDepth: 2 } })
  await setup.restore()
  const { subagents } = setup
  subagents.registerProvider({ name: 'spawn', capabilities: {}, prepareContinuable: async () => ({}) })
  await setup.message(nameOf(setup, 1), async (agent) => {
    subagents.turn = undefined
    await (await subagents.startActivation({ provider: 'spawn', name: 'helper', label: 'l', prompt: [], parent: agent, delivery: 'caller', signal: new AbortController().signal })).result
  })
  assert.equal(await sent(setup, setup.root, `${nameOf(setup, 1)}/helper`, 5), 3)
})

test('no order of listeners lifts the limit', async (t) => {
  const setup = await makeRestore(t, { config: LIMITS })
  await setup.restore()
  // In front of ours and without a call of the next listener: only the guard is left.
  allowFirst(setup.ctx)
  const total = await sent(setup, setup.root, nameOf(setup, 1), 4) + await sent(setup, setup.root, nameOf(setup, 2), 4)
  assert.equal(total, 5)
  assert.equal((await send(setup, setup.root, nameOf(setup, 2))).text, TREE_TEXT)
})

test('calls at the same time cannot pass the limit together', async (t) => {
  const setup = await makeRestore(t, { children: [1], config: LIMITS })
  await setup.restore()
  const results = await Promise.all(Array.from({ length: 10 }, () => send(setup, setup.root, nameOf(setup, 1))))
  assert.equal(results.filter(({ ran }) => ran).length, 3)
})

test('a list of teammates that cannot be read counts every message', async (t) => {
  const setup = await makeRestore(t, { config: LIMITS })
  await setup.restore()
  setup.subagents.listDescendants = async () => { throw new Error('x') }
  assert.equal(await sent(setup, setup.root, 'any', 10), 5)
})

test('no more children work at once than links.maxChildren', async (t) => {
  const setup = await makeRestore(t, { config: { 'links.maxChildren': 2 } })
  await setup.restore()
  const root = await setup.restart({ 'links.maxChildren': 1 })
  await setup.message(nameOf(setup, 1), async () => {
    assert.match((await send(setup, root, nameOf(setup, 2))).text, /\(1 active linked sessions\)/)
    assert.equal((await send(setup, root, nameOf(setup, 1))).ran, true, 'one that works already')
  }, root)
  assert.equal((await send(setup, root, nameOf(setup, 2))).ran, true)
})

test('only the reset of the user sets the counters to zero', async (t) => {
  const setup = await makeRestore(t, { config: LIMITS })
  await setup.restore()
  const { root, parts: { bound } } = setup
  const [one, two] = [1, 2].map((n) => nameOf(setup, n))
  await sent(setup, root, one, 5)
  await setup.restore()
  assert.equal(await sent(setup, root, one, 1), 0, 'a second restore changes nothing')
  await sent(setup, root, two, 5)
  assert.equal((await send(setup, root, two)).text, TREE_TEXT)

  const child = await agentOf(setup, one)
  assert.equal(bound.reset(child).code, 'caller-not-allowed')
  assert.deepEqual(bound.reset(root, one), { ok: true, value: { messages: 3 } })
  assert.equal(await sent(setup, root, one, 5), 3)
  assert.deepEqual(bound.reset(root, 'nobody'), { ok: true, value: { messages: 0 } })
  assert.deepEqual(bound.reset(root), { ok: true, value: { messages: 5 } })
  assert.equal(await sent(setup, root, one, 5), 3)
  assert.ok([...setup.tools.values()].every(({ parameters }) => !JSON.stringify(parameters).includes('reset')))
})

test('the counters of many roots stay bounded', () => {
  const agentOfRoot = (id) => ({ session: { id } })
  const bound = createMessageBound({
    config: { 'links.maxMessagesPerChild': 1, 'links.maxMessagesPerTree': 1, 'links.maxChildren': 1 }, subagents: {},
    ancestryOf: ({ session }) => [{ session, marker: {} }], rootIdOf: ({ session }) => session.id,
  })
  const call = (id) => bound.guard({ name: 'send_message', agent: agentOfRoot(id), arguments: {} })
  assert.deepEqual([call('first'), call('first').info.code], [undefined, 'message-limit'])
  for (let i = 0; i < MAX_ROOTS; i++) call(`r${i}`)
  assert.equal(call('first'), undefined, 'the oldest was dropped')
  assert.equal(call(`r${MAX_ROOTS - 1}`).info.code, 'message-limit')
})

test('the plugin itself sends no message', () => {
  for (const file of ['links-restore.js', 'links-messages.js', 'links-read.js', 'service.js', 'tools.js']) {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    assert.doesNotMatch(source, /sendMessage|\.(steer|followup|inject|send)\(/, file)
  }
})

// ---- teammates that DSH cannot list in full ----

test('messages to a child with a diagnostic row count like those to any child', async (t) => {
  for (const reason of ['corrupt', 'unavailable', 'unsupported']) {
    const setup = await makeRestore(t, { config: LIMITS })
    const { children } = await setup.restore()
    const { session, name } = children.find((child) => child.name === nameOf(setup, 1))
    setup.subagents.diagnostics.set(session, reason)
    assert.equal(await sent(setup, setup.root, name, 2), 2)
    assert.equal(await sent(setup, setup.root, session, 5), 1, 'name and id have one count')
    assert.equal((await send(setup, setup.root, name)).text, CHILD_TEXT, reason)
    assert.equal(await sent(setup, setup.root, nameOf(setup, 2), 5), 2, 'the tree has counted them')
  }
})

test('a sender or a target below a teammate that cannot be listed counts', async (t) => {
  const setup = await makeRestore(t, { children: [1], config: LIMITS, subagents: { maxDepth: 2 } })
  const { children: [{ session, name }] } = await setup.restore()
  const { subagents, root } = setup
  subagents.registerProvider({ name: 'spawn', capabilities: {}, prepareContinuable: async () => ({}) })
  await setup.message(name, async (agent) => {
    subagents.turn = undefined
    await (await subagents.startActivation({ provider: 'spawn', name: 'helper', label: 'l', prompt: [], parent: agent, delivery: 'caller', signal: new AbortController().signal })).result
  })
  const helper = await agentOf(setup, `${name}/helper`)
  subagents.agents.set(helper.session.id, { agent: helper, root })
  subagents.diagnostics.set(session, 'corrupt')
  assert.equal(await sent(setup, root, `${name}/helper`, 5), 3, 'a target has the count of the child above it')
  assert.equal(await sent(setup, helper, 'lead', 5), 2, 'and the sender that of the tree')
  assert.equal((await send(setup, helper, 'lead')).text, TREE_TEXT)
})

test('a call that cannot be counted is refused', () => {
  const bound = createMessageBound({ config: { ...LIMITS, 'links.maxChildren': 1 }, subagents: {}, ancestryOf: () => { throw new Error('x') }, rootIdOf: () => 'r' })
  const { reason, info } = bound.guard({ name: 'send_message', agent: { session: { id: 'r' } }, arguments: {} })
  assert.deepEqual([info.code, reason], ['message-limit', 'Linked-session message limit reached (it could not be counted). Ask the user before sending more.'])
})
