import { test } from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { readFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { validateModel } from '../src/model.js'
import { validateSeed } from '../src/seed.js'
import { DSH_SCHEMAS } from '../src/toolmap-table.js'
import { createFakeCtx, pluginSessions } from './fakes/dsh.js'
import { makeModel } from './fixtures/make-model.js'
import { SESSION, makeImport } from './helpers/import.js'
import { CWD, SESSION_ID, assistant, messageOf, modelOf, prompt, result, seedOf, use } from './helpers/seed.js'

// AC-10 and INV-4: history is never run again. The restore and listener parts
// of this invariant come with their packages and extend this file.

/** A call of every disposition: mapped, noted, unsupported, unknown, unmappable. */
const everyDisposition = () => modelOf([
  prompt('go'),
  assistant(use('map', 'Bash', { command: 'rm -rf build' }), use('note', 'MultiEdit', { file_path: 'a' }), use('gone', 'ToolSearch', { query: 'x' }), use('odd', 'Nope', {}), use('bad', 'Read', {})),
  ...['map', 'note', 'gone', 'odd', 'bad'].map((id) => result(id, `result of ${id}`)),
  prompt('more'),
  assistant(use('agent', 'Agent', { prompt: 'p', description: 'd' }), use('send', 'SendMessage', { to: 'x', message: 'm' })),
  result('agent', 'report'), result('send', 'sent'),
])

/** The calls a log leaves open: what a resumed agent would have to deal with. */
function openCalls(events) {
  const open = new Set()
  for (const event of events) {
    if (event.type === 'assistant/message') event.data.message.content.filter(({ type }) => type === 'tool-call').forEach(({ id }) => open.add(id))
    if (event.type === 'tool/result') open.delete(event.data.message.toolCallId)
  }
  return [...open]
}

test('every call in a seed is followed by its recorded result', () => {
  const { events } = seedOf(everyDisposition())
  const calls = events.filter(({ type }) => type === 'tool/call')
  assert.deepEqual(calls.map(({ data }) => data.name), ['bash', 'subagent'])
  for (const call of calls) {
    const answers = events.filter((event) => event.type === 'tool/result' && event.data.message.toolCallId === call.data.callId)
    assert.equal(answers.length, 1)
    assert.ok(answers[0].seq > call.seq)
    assert.deepEqual(answers[0].sourceEventSeqs, [call.seq])
  }
  assert.deepEqual(openCalls(events), [])
})

test('mapped calls use DSH tool names only and the original names never', () => {
  for (const model of [everyDisposition(), makeModel('unsupported-tools'), makeModel('compacted')]) {
    const blocks = seedOf(model).events.map(messageOf).flatMap((message) => message?.content ?? []).filter(({ type }) => type === 'tool-call')
    for (const { name } of blocks) assert.ok(Object.hasOwn(DSH_SCHEMAS, name), name)
  }
})

test('an interrupted call keeps its synthetic error result', () => {
  const { events } = seedOf(makeModel('interrupted-tail'))
  const { message } = events.find(({ type }) => type === 'tool/result').data
  assert.equal(message.isError, true)
  assert.equal(message.content[0].text, 'interrupted: outcome unknown')
})

test('a model with an unanswered call is refused, and would not look answered in a seed', () => {
  const model = everyDisposition()
  model.entries = model.entries.filter((entry) => entry.callId !== 'map')
  assert.equal(validateModel(model).ok, false)
  const { header, events } = seedOf(model)
  const { message } = events.find(({ type }) => type === 'tool/result').data
  assert.equal(message.isError, true)
  assert.match(message.content[0].text, /outcome is unknown/)
  assert.equal(validateSeed(events, header).ok, true)
})

test('building a seed and resuming it executes nothing', (t) => {
  const spies = ['spawn', 'exec', 'execFile', 'fork', 'spawnSync', 'execSync', 'execFileSync'].map((name) => t.mock.method(childProcess, name, () => { throw new Error('a process was started') }))
  syncBuiltinESMExports()
  t.after(syncBuiltinESMExports)
  const ctx = createFakeCtx()
  let executions = 0
  for (const name of Object.keys(DSH_SCHEMAS)) ctx.tools.register({ name, execute() { executions++ } })

  const { header, events } = seedOf(everyDisposition())
  const session = pluginSessions(ctx.sessions).prepare(SESSION_ID, { seed: events, meta: { cwd: CWD, createdAt: header.createdAt } })
  // A resume runs only what the log left open.
  for (const id of openCalls(session.snapshotEvents())) {
    const { data } = events.find(({ type, data: call }) => type === 'tool/call' && call.callId === id)
    ctx.tools.get(data.name).execute()
  }
  assert.equal(executions, 0)
  assert.equal(spies.reduce((sum, spy) => sum + spy.mock.callCount(), 0), 0)
  assert.equal(ctx.listeners.size, 0)
  assert.deepEqual([ctx.subagents.activations, ctx.subagents.messages, ctx.approval.requests], [[], [], []])
})

test('an import executes nothing and stores no open call', async (t) => {
  const setup = makeImport(t)
  const spies = ['spawn', 'exec', 'execFile', 'fork', 'spawnSync', 'execSync', 'execFileSync'].map((name) => t.mock.method(childProcess, name, () => { throw new Error('a process was started') }))
  syncBuiltinESMExports()
  t.after(syncBuiltinESMExports)
  let executions = 0
  for (const name of Object.keys(DSH_SCHEMAS)) setup.ctx.tools.register({ name, execute() { executions++ } })
  const model = everyDisposition()
  model.identity.cwdRecorded = setup.tree.project
  setup.services.readModel = async () => ({ ok: true, value: model })

  assert.equal((await setup.run()).ok, true)
  assert.deepEqual(openCalls(setup.stored.get(SESSION).events), [])
  assert.equal(executions, 0)
  assert.equal(spies.reduce((sum, spy) => sum + spy.mock.callCount(), 0), 0)
  assert.equal(setup.ctx.listeners.size, 0)
  assert.deepEqual([setup.ctx.subagents.activations, setup.ctx.subagents.messages, setup.ctx.approval.requests], [[], [], []])
})

test('the resume check sees a call that is left open', () => {
  const { events } = seedOf(everyDisposition())
  assert.equal(openCalls(events.filter(({ type }) => type !== 'tool/result')).length, 2)
})

test('the modules that build a seed take no context and register nothing', () => {
  for (const file of ['seed.js', 'notice-template.js', 'continuation.js']) {
    const code = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    assert.doesNotMatch(code, /\bctx\b|\.on\(|\.register\(|\.execute\(|from 'node:/, file)
  }
})
