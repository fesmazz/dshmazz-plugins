import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { createAgent } from './fakes/dsh.js'
import { applyPlugin } from './helpers/apply.js'
import { importedSession, skillFile, skillOf } from './helpers/delivery.js'
import { plain, writeTranscript } from './helpers/service.js'

// What `apply` hands to the rules, the gates and the tools. The modules have tests
// of their own; these fail when a service or a value is no longer passed on.

const STOP = { 'hooks.stopGate.enabled': true, 'hooks.stopGate.maxAddedLines': 10 }
const lines = (count) => ({ file_path: 'a', content: 'x\n'.repeat(count) })

test('the working directory is looked up on each call, also when its service comes later', async (t) => {
  const { ctx, tree, openImported, run } = applyPlugin(t, { rules: { deny: ['Read(./secrets/**)'] }, files: { 'work/app/secrets/key': 's' } })
  const agent = await openImported()
  const ran = async () => (await run(agent, 'read', { file_path: 'key' })).ran
  assert.equal(await ran(), true, 'without the service')
  ctx.workingDirectory = { get: () => join(tree.project, 'secrets') }
  assert.equal(await ran(), false, 'it was loaded')
  ctx.workingDirectory = { get: () => tree.project }
  assert.equal(await ran(), true, 'it was loaded again')
  ctx.workingDirectory = undefined
  assert.equal(await ran(), true, 'it is gone')
})

test('the turn of an agent is looked up on each call, also when its service comes later', async (t) => {
  const { ctx, openImported, run } = applyPlugin(t, { config: STOP })
  const agent = await openImported()
  let lastTurn = 1
  ctx.agents = { list: () => [], turnBoundaryOf: () => ({ lastTurn }) }
  const stopTurn = (turn) => ctx.serial('agent/turn-stopping', { agent, turn, signal: new AbortController().signal })
  await run(agent, 'write', lines(11))
  await stopTurn(2)
  assert.deepEqual(agent.steerLog, [], 'the denial belongs to turn 1, which was cancelled')
  lastTurn = 3
  await run(agent, 'write', lines(11))
  await stopTurn(3)
  assert.equal(agent.steerLog.length, 1)
})

test('the root of a subagent is looked up on each call, also when its service comes later', async (t) => {
  const { ctx, live, openImported, openChild, run } = applyPlugin(t, { rules: { deny: ['Bash'] }, config: STOP })
  const root = await openImported()
  // Its parent is closed and not in the store.
  live.release(root.session.id)
  const child = await openChild('child', root.session.id)
  assert.equal((await run(child, 'bash', { command: 'ls' })).code, 'restrict', 'nothing shows whose it is, so it may come from a restored child')
  ctx.subagents = { rootOf: () => root }
  assert.equal((await run(child, 'bash', { command: 'ls' })).code, 'rule-deny')
  assert.equal((await run(child, 'write', lines(10))).ran, true)
  assert.equal((await run(root, 'write', lines(1))).code, 'hook-stop-gate', 'one counter for both')
})

test('an agent that exists when the plugin starts gets its rules', async (t) => {
  let agent
  const { run } = applyPlugin(t, {
    rules: { deny: ['Bash'] },
    prepare(tree, ctx) {
      agent = createAgent({ session: importedSession(1, tree.project) })
      ctx.agents = { list: () => [agent], turnBoundaryOf: () => ({ lastTurn: 1 }) }
    },
  })
  // The pack is loaded after `apply` has returned.
  let code
  for (let i = 0; i < 200 && code === undefined; i++) {
    await setTimeout(5)
    code = (await run(agent, 'bash', { command: 'ls' })).code
  }
  assert.equal(code, 'rule-deny')
})

test('the plugin row reaches the gates as it was written', async (t) => {
  const config = { 'hooks.costJustification.enabled': 'yes', hooks: { stopGate: { enabled: true, tools: ['bash'] } } }
  const { openImported, run, logged } = applyPlugin(t, { config })
  const agent = await openImported()
  for (const name of ['subagent', 'write', 'edit', 'bash']) assert.equal((await run(agent, name, {})).code, 'hook-config-invalid', name)
  assert.equal((await run(agent, 'read', { file_path: 'a' })).ran, true)
  assert.ok(logged.includes('claude-sessions: hook-config-invalid'))
})

test('the tools show the state of the gates', async (t) => {
  const { ctx, tree } = applyPlugin(t, { config: { ...STOP, 'hooks.costJustification.enabled': 'yes' } })
  writeTranscript(tree.store, plain(tree.project))
  const agent = { session: { id: 's', header: {} } }
  const { gates } = await ctx.tools.get('claude_sessions_list').execute({}, { agent, signal: new AbortController().signal })
  assert.deepEqual(gates, { stopGate: 'on', costJustification: 'refused', modelPolicy: 'off' })
})

test('a subagent gets the rules of a parent that is only in the store', async (t) => {
  const { ctx, tree, openChild, run } = applyPlugin(t, { rules: { deny: ['Bash'] } })
  const { id, header, events } = importedSession(1, tree.project)
  const handle = await ctx.sessionPersistence.create(header)
  await handle.append(events)
  await handle.close()
  assert.equal((await run(await openChild('child', id), 'bash', { command: 'ls' })).code, 'rule-deny')
})

test('the previewed skills of a continued Session are offered to its agent', async (t) => {
  const { tree, open } = applyPlugin(t, { files: { 'work/app/.claude/skills/one/SKILL.md': skillFile('one') } })
  const agent = await open(importedSession(1, tree.project, { skills: [skillOf('one')] }))
  assert.deepEqual(agent.skills.map(({ name }) => name), ['one'])
})

test('rules and instructions work without a store and without a user Claude folder', async (t) => {
  const { openImported, run, textFor, logged } = applyPlugin(t, {
    rules: { deny: ['Bash(rm:*)', 'Read(./secrets/**)'] }, files: { 'work/app/.claude/rules/a.md': 'keep it short' },
    prepare: (tree) => rmSync(tree.userClaude, { recursive: true }),
  })
  const agent = await openImported()
  assert.equal((await run(agent, 'bash', { command: 'rm x' })).code, 'rule-deny')
  assert.equal((await run(agent, 'read', { file_path: 'secrets/k' })).code, 'rule-deny')
  assert.equal((await run(agent, 'bash', { command: 'ls' })).ran, true)
  assert.match(textFor(agent), /keep it short/)
  assert.deepEqual(logged, [])
})

test('unloading the plugin ends its work', async (t) => {
  const { ctx, tree, unload } = applyPlugin(t)
  writeTranscript(tree.store, plain(tree.project))
  const agent = { session: { id: 's', header: {} } }
  const call = (name, args) => ctx.tools.get(`claude_sessions_${name}`).execute(args, { agent, signal: new AbortController().signal })
  const { candidates } = await call('list', {})
  const preview = () => call('preview', { session: candidates[0].reference })
  assert.equal((await preview()).ok, true)
  unload()
  assert.equal((await preview()).code, 'aborted')
})
