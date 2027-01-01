import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { err, ok } from '../src/result.js'
import { toolDefinitions } from '../src/tools.js'
import { makeCommand } from './helpers/command.js'

// AC-52, T-59: only the command rebuilds the ledger. No tool offers it, and each
// rebuild runs alone and has an end.

const SRC = new URL('../src', import.meta.url).pathname
const source = (name) => readFileSync(join(SRC, name), 'utf8')

/** A ledger that records its rebuilds and answers with `answer`. */
function spyLedger(answer = async () => ok({ entries: 2, skipped: 1, dropped: 0, discarded: 3, truncated: false, warnings: ['ledger-discarded'] })) {
  const rebuilds = []
  return {
    rebuilds,
    rebuildLedger: async (...args) => { rebuilds.push(args); return answer(...args) },
    continuedIn: async () => ({ state: 'ok', discarded: 0, mismatched: 0, warnings: [], continued: {} }),
  }
}

test('no tool has the word in its schema, and no tool call reaches a rebuild', async (t) => {
  const ledger = spyLedger()
  const { tools, call } = makeCommand(t, { deps: { ledger } })
  for (const { name, description, parameters } of tools.values()) assert.doesNotMatch(JSON.stringify({ description, parameters }), /rebuild/i, name)
  for (const name of tools.keys()) await call(name.replace('claude_sessions_', ''), { rebuild: true, channel: 'command' })
  const listed = await call('list', { rebuild: true })
  assert.deepEqual(listed.warnings, [{ code: 'unknown-argument', count: 1, names: ['rebuild'] }])
  assert.equal(ledger.rebuilds.length, 0)
})

test('in the source only the service calls the rebuild, and only the command calls the service', () => {
  const callers = (pattern) => readdirSync(SRC).filter((name) => pattern.test(source(name)))
  assert.deepEqual(callers(/\.rebuildLedger\(/), ['service.js'])
  assert.deepEqual(callers(/service\.rebuild\(|show\('rebuild'/), ['commands.js'])
  assert.doesNotMatch(source('tools.js'), /rebuild|findPreview/i)
  const called = []
  const service = new Proxy({}, { get: (_, method) => async () => { called.push(method); return err('busy', 'x') } })
  const run = toolDefinitions(service).map((definition) => definition.execute({}, {}))
  return Promise.all(run).then(() => assert.deepEqual(called, ['list', 'preview', 'import', 'links', 'restore', 'read']))
})

test('a call that carries the channel of the model, or none, is refused', async (t) => {
  const ledger = spyLedger()
  const { service, agent, agentFor } = makeCommand(t, { deps: { ledger } })
  for (const channel of ['tool', undefined, 'COMMAND', null]) assert.equal((await service.rebuild({ agent, channel, args: {} })).code, 'caller-not-allowed', String(channel))
  assert.equal((await service.rebuild({ agent: agentFor('child', { origin: 'subagent' }), channel: 'command', args: {} })).code, 'caller-not-allowed')
  assert.equal(ledger.rebuilds.length, 0)
})

test('the typed command rebuilds and prints the counts', async (t) => {
  const ledger = spyLedger()
  const { type } = makeCommand(t, { deps: { ledger } })
  const done = await type('rebuild')
  assert.equal(done.kind, 'success')
  assert.match(done.text, /Ledger written: 2 entries\.\nLeft out: 1 Sessions .* 3 entries of the old file/)
  assert.ok(ledger.rebuilds[0][1].signal instanceof AbortSignal)
  const listed = await type('list --rebuild')
  assert.match(listed.text, /^Ledger written: 2 entries\.[^]*Claude Code sessions: 1 of 1/)
  assert.equal(ledger.rebuilds.length, 2)
})

test('a bound that cut the scan is told, and a refusal is an error', async (t) => {
  const cut = makeCommand(t, { deps: { ledger: spyLedger(async () => ok({ entries: 1, skipped: 0, dropped: 0, discarded: 0, truncated: true, warnings: [] })) } })
  assert.match((await cut.type('rebuild')).text, /Not every Session was read/)
  const refused = makeCommand(t, { deps: { ledger: spyLedger(async () => err('ledger-write-failed', 'the ledger could not be written')) } })
  for (const line of ['rebuild', 'list --rebuild']) {
    const { kind, text } = await refused.type(line)
    assert.deepEqual([kind, text.split('\n')[0]], ['error', 'Failed (ledger-write-failed): the ledger could not be written'])
  }
})

test('with the real ledger a rebuild writes what the Sessions say, one at a time', async (t) => {
  const { type, ctx } = makeCommand(t)
  await type('list')
  await type('preview #1')
  ctx.approval.enqueue('allowed-once')
  assert.match((await type('import #1 --yes')).text, /^Imported as/)
  const { open } = ctx.sessionPersistence
  let release
  const held = new Promise((resolve) => { release = resolve })
  ctx.sessionPersistence.open = async (...args) => { await held; return open(...args) }
  const first = type('rebuild')
  await new Promise(setImmediate)
  assert.match((await type('rebuild')).text, /^Failed \(busy\)/)
  release()
  assert.match((await first).text, /^Ledger written: 1 entries\./)
  assert.match((await type('list')).text, /continued in DSH \(1\)/)
})

test('the time of a rebuild is limited by ledger.rebuildTimeMs', async (t) => {
  const { type, ctx } = makeCommand(t, { config: { 'ledger.rebuildTimeMs': 1000 } })
  await type('list')
  await type('preview #1')
  ctx.approval.enqueue('allowed-once')
  await type('import #1 --yes')
  ctx.sessionPersistence.open = () => new Promise(() => {})
  // The timer of the limit alone does not keep the process running.
  const alive = setInterval(() => {}, 100)
  const done = await type('rebuild').finally(() => clearInterval(alive))
  assert.match(done.text, /Not every Session was read within `ledger\.rebuildTimeMs`/)
})
