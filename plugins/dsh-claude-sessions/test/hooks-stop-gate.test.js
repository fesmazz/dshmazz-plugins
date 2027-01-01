import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hasCode } from '../src/codes.js'
import { MAX_COUNTERS } from '../src/stop-gate.js'
import { allowFirst, makePolicy } from './helpers/policy.js'

// AC-39 (hooks-policy 6.2): the added lines of a task are counted and limited.

const ON = { 'hooks.stopGate.enabled': true, 'hooks.stopGate.maxAddedLines': 10 }
const lines = (count) => 'x\n'.repeat(count)
const denied = (count, max = 10) => `Stop gate: this task has added about ${count} lines (limit ${max}). Stop, summarize the state, and ask the user to confirm or reset before continuing.`
const STEER = 'Stop gate reached: tell the user where the work stands and ask whether to confirm or reset the gate before doing more.'

function makeGate(t, config = {}, options = {}) {
  const policy = makePolicy(t, { config: { ...ON, ...config }, ...options })
  return {
    ...policy,
    write: (agent, count, extra) => policy.run(agent, 'write', { file_path: 'a', content: lines(count) }, extra),
    /** The end of a turn, as the loop of DSH announces it. */
    stopTurn: (agent, turn, signal = new AbortController().signal) => policy.ctx.serial('agent/turn-stopping', { agent, turn, signal }),
  }
}

test('a call that would pass the limit is denied, and one that reaches it is not', async (t) => {
  const { openImported, write, codes } = makeGate(t)
  const agent = await openImported()
  assert.equal((await write(agent, 11)).text, denied(0))
  assert.equal((await write(agent, 6)).ran, true)
  assert.equal((await write(agent, 4)).ran, true)
  const over = await write(agent, 1)
  assert.deepEqual([over.ran, over.code, over.text], [false, 'hook-stop-gate', denied(10)])
  assert.deepEqual(codes, ['hook-stop-gate', 'hook-stop-gate'])
  assert.ok(codes.every(hasCode))
})

/** How many lines the gate has counted, told by its denial of a call that is too large. */
async function countOf({ write }, agent) {
  return Number(/about (\d+) lines/.exec((await write(agent, 1000)).text)[1])
}

test('added lines are those of the new text', async (t) => {
  const cases = [
    ['write', { file_path: 'a\nb', content: '' }, 0], ['write', { file_path: 'a', content: 'x' }, 1], ['write', { file_path: 'a', content: 'x\n' }, 1], ['write', { file_path: 'a', content: 'x\r\n\ny' }, 3],
    ['edit', { file_path: 'a', old_string: lines(5), new_string: 'x\ny' }, 2], ['edit', { file_path: 'a', old_string: 'x', new_string: '' }, 0],
    ['bash', { command: 'cat > a <<E\nx\nE', description: 'a\nb' }, 3], ['apply_patch', { input: '*** Begin Patch\n+x\n*** End Patch' }, 3], ['write', { content: 5 }, 0], ['write', null, 0],
  ]
  for (const [name, args, expected] of cases) {
    const gate = makeGate(t, { 'hooks.stopGate.tools': ['write', 'edit', 'bash', 'apply_patch'] })
    const agent = await gate.openImported()
    await gate.run(agent, name, args)
    assert.equal(await countOf(gate, agent), expected, JSON.stringify(args))
  }
})

test('an edit of all matches counts the new text once for each match, when DSH gives the text before', async (t) => {
  const edit = (extra) => ({ file_path: 'a', old_string: 'x', new_string: 'y\nz', ...extra })
  const cases = [
    [edit({ replace_all: true }), { before: 'x x\nx' }, 6], [edit({ replace_all: false }), { before: 'x' }, 2], [edit({ replace_all: true, old_string: 'xx' }), { before: 'xxxxx' }, 4],
    [edit({ replace_all: true }), 'done', 2], [edit({ replace_all: true }), { before: 7 }, 2], [edit({ replace_all: true }), { before: '' }, 2], [edit({ replace_all: true, old_string: '' }), { before: 'abc' }, 2],
  ]
  for (const [args, value, expected] of cases) {
    const gate = makeGate(t)
    const agent = await gate.openImported()
    await gate.run(agent, 'edit', args, { body: () => value })
    assert.equal(await countOf(gate, agent), expected, JSON.stringify([args, value]))
  }
})

test('calls that run at the same time do not see each other: the limit is passed once', async (t) => {
  const { openImported, openChild, write } = makeGate(t)
  const root = await openImported()
  const children = [await openChild('a', root), await openChild('b', root)]
  assert.deepEqual((await Promise.all(children.map((child) => write(child, 8)))).map(({ ran }) => ran), [true, true])
  assert.equal((await write(children[0], 1)).text, denied(16))
})

test('a tool that is not listed is not counted, and a failed or denied call adds nothing', async (t) => {
  const gate = makeGate(t)
  const agent = await gate.openImported()
  assert.equal((await gate.run(agent, 'bash', { command: lines(50) })).ran, true)
  await gate.write(agent, 5, { body: () => { throw new Error('disk full') } })
  await gate.write(agent, 50)
  assert.equal(await countOf(gate, agent), 0)
})

test('counting and denying do not depend on the other listeners', async (t) => {
  const gate = makeGate(t, {}, { before: (ctx) => { ctx.on('tools/post-execute', async () => ({ kind: 'accept' })) } })
  allowFirst(gate.ctx)
  const agent = await gate.openImported()
  await gate.write(agent, 10)
  assert.equal((await gate.write(agent, 1)).code, 'hook-stop-gate')
})

test('the decision of the other post-execute listeners is kept', async (t) => {
  const { ctx, openImported, write } = makeGate(t)
  ctx.on('tools/post-execute', async () => ({ kind: 'block', feedback: [{ type: 'text', text: 'lint' }] }))
  const result = await write(await openImported(), 3)
  assert.deepEqual([result.ran, result.isError], [true, true])
})

// ---- scope and counters ----

test('each continued Session has its counter; another Session is counted only with the scope all', async (t) => {
  for (const scope of ['continued', 'all']) {
    const gate = makeGate(t, { 'hooks.scope': scope })
    const [first, second, plain] = [await gate.openImported(1), await gate.openImported(2), await gate.openPlain()]
    await gate.write(first, 10)
    assert.deepEqual([await countOf(gate, first), await countOf(gate, second)], [10, 0])
    await gate.write(plain, 7)
    if (scope === 'all') assert.equal(await countOf(gate, plain), 7)
    else assert.equal((await gate.write(plain, 1000)).ran, true)
  }
})

test('with the scope all the subagents of an unmarked Session share its counter', async (t) => {
  const gate = makeGate(t, { 'hooks.scope': 'all' })
  const plain = await gate.openPlain()
  const child = await gate.openChild('child', plain)
  await gate.write(await gate.openChild('grandchild', child), 4)
  await gate.write(child, 3)
  assert.equal(await countOf(gate, plain), 7)
  assert.equal((await gate.write(undefined, 11)).ran, false, 'a call without an agent')
})

test('a Session that is closed and opened again keeps its counter', async (t) => {
  const gate = makeGate(t)
  await gate.write(await gate.openImported(), 8)
  assert.equal(await countOf(gate, await gate.openImported()), 8)
})

test('a restart of the plugin sets the counter to zero', async (t) => {
  const first = makeGate(t)
  await first.write(await first.openImported(), 8)
  const second = makeGate(t)
  assert.equal(await countOf(second, await second.openImported()), 0)
})

test('the number of counters is bounded; the least recently used one goes', async (t) => {
  const gate = makeGate(t, { 'hooks.scope': 'all' })
  const agents = await Promise.all(Array.from({ length: MAX_COUNTERS }, (_, i) => gate.openPlain(`s${i}`)))
  for (const agent of agents) await gate.write(agent, 2)
  await gate.write(agents[0], 1)
  assert.deepEqual([await countOf(gate, agents[0]), await countOf(gate, agents[1])], [3, 2])
  await gate.write(await gate.openPlain('one-more'), 1)
  assert.deepEqual([await countOf(gate, agents[0]), await countOf(gate, agents[1]), await countOf(gate, agents[2])], [3, 0, 2])
})

// ---- the end of the turn ----

test('a denial steers once at the end of its turn, with a message in the form of DSH', async (t) => {
  const { openImported, write, stopTurn } = makeGate(t)
  const agent = await openImported()
  await stopTurn(agent, 1)
  assert.deepEqual(agent.steerLog, [], 'nothing was denied')
  await write(agent, 11)
  assert.equal(await stopTurn(agent, 2), undefined)
  assert.deepEqual(agent.steerLog, [{
    id: `claude-sessions-stop-gate-${agent.session.id}-2`, role: 'user', content: [{ type: 'text', text: STEER }],
    source: { kind: 'claude-sessions', form: 'notice', summary: 'Stop gate reached' },
  }])
  await write(agent, 11)
  await stopTurn(agent, 2)
  assert.equal(agent.steerLog.length, 1, 'the second pass closes the turn')
  await stopTurn(agent, 3)
  assert.equal(agent.steerLog.length, 1, 'the denial belonged to the turn before')
  await write(agent, 11)
  await stopTurn(agent, 4)
  assert.equal(agent.steerLog.length, 2)
  assert.notEqual(agent.steerLog[0].id, agent.steerLog[1].id)
})

test('steer: false makes none, and the denial stays', async (t) => {
  const { openImported, write, stopTurn } = makeGate(t, { 'hooks.stopGate.steer': false })
  const agent = await openImported()
  assert.equal((await write(agent, 11)).ran, false)
  await stopTurn(agent, 1)
  assert.deepEqual(agent.steerLog, [])
})

test('a cancelled turn is not steered, and neither is the turn after it', async (t) => {
  let lastTurn = 1
  const { openImported, write, stopTurn } = makeGate(t, {}, { hooks: { agents: { turnBoundaryOf: () => ({ lastTurn }) } } })
  const agent = await openImported()
  await write(agent, 11)
  await stopTurn(agent, 1, AbortSignal.abort())
  await write(agent, 11)
  await stopTurn(agent, 2)
  assert.deepEqual(agent.steerLog, [])
  lastTurn = 3
  await write(agent, 11)
  await stopTurn(agent, 3)
  assert.equal(agent.steerLog.length, 1)
})

test('only the agent whose call was denied is steered', async (t) => {
  const { openImported, openChild, write, stopTurn } = makeGate(t)
  const root = await openImported()
  const child = await openChild('child', root)
  await write(child, 11)
  await stopTurn(root, 1)
  await stopTurn(child, 1)
  assert.deepEqual([root.steerLog.length, child.steerLog.length], [0, 1])
})

test('failures around the gate never reach the Host', async (t) => {
  const boom = () => { throw new Error('/secret') }
  const { ctx, openImported, write, stopTurn, codes, logged } = makeGate(t, {}, { hooks: { subagents: { rootOf: boom }, agents: { turnBoundaryOf: boom } } })
  const agent = await openImported()
  await write(agent, 11)
  agent.steer = boom
  assert.equal(await stopTurn(agent, 1), undefined)
  assert.equal(await ctx.serial('agent/turn-stopping', {}), undefined)
  assert.deepEqual([codes, logged], [['hook-stop-gate', 'hook-error'], ['claude-sessions: hook-error']])
  const broken = makeGate(t, { 'policy.enforceProjectRules': false }, { hooks: { governedBy: boom } })
  const other = await broken.openImported()
  assert.equal((await broken.write(other, 1)).text, 'Hook error (stopGate); action stopped')
  assert.equal((await broken.run(other, 'read', {})).ran, true)
})

// ---- reset ----

test('the reset function sets the counter to zero and says how many lines there were', async (t) => {
  const gate = makeGate(t)
  const agent = await gate.openImported()
  await gate.write(agent, 10)
  assert.deepEqual(gate.hooks.resetStopGate(agent), { ok: true, value: { lines: 10 } })
  assert.equal((await gate.write(agent, 10)).ran, true)
  assert.equal(await countOf(gate, agent), 10)
})

test('a subagent cannot reset, nor can a reset reach a gate that is off', async (t) => {
  const gate = makeGate(t)
  const root = await gate.openImported()
  const child = await gate.openChild('child', root)
  await gate.write(child, 9)
  for (const agent of [child, undefined, {}]) assert.equal(gate.hooks.resetStopGate(agent).code, 'hook-reset-refused')
  assert.equal(await countOf(gate, root), 9)
  const owned = makeGate(t, {}, { hooks: { subagents: { rootOf: () => root } } })
  assert.equal(owned.hooks.resetStopGate(await owned.openPlain()).code, 'hook-reset-refused', 'DSH names another root')
  assert.equal(makePolicy(t).hooks.resetStopGate(root).code, 'hook-gate-off')
})
