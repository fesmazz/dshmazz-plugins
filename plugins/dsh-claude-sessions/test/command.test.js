import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { MAX_INPUT_BYTES, parseInput } from '../src/commands.js'
import { copyOf } from '../src/copy.js'
import { closeTurn, createAgent, createSession, openTurn } from './fakes/dsh.js'
import { makeCommand, typed } from './helpers/command.js'
import { applyPlugin } from './helpers/apply.js'
import { localOf, makeRestore } from './helpers/restore.js'
import { BODY, family, touch } from './helpers/service.js'

// ui.md 4 and criterion 3: the grammar of the command, and an import that needs a
// current preview, `--yes` and the answer of the user to DSH's own question.

const parsed = (text) => {
  const { subcommand, words, options, code } = parseInput(text)
  return code ?? [subcommand, words, options]
}

test('a line is a subcommand, words and options', () => {
  const cases = {
    '': ['help', [], {}],
    ' \t\n': ['help', [], {}],
    ' list two words --rebuild': ['list', ['two', 'words'], { rebuild: true }],
    'list "--yes"': ['list', ['--yes'], {}],
    'preview #2 --cwd "/a b/c"': ['preview', ['#2'], { cwd: '/a b/c' }],
    'import --yes 2 --rules off --children a,b --reimport': ['import', ['2'], { yes: true, rules: 'off', children: 'a,b', reimport: true }],
    links: ['links', [], {}],
    'links reset': ['links reset', [], {}],
    'links reset helper': ['links reset', ['helper'], {}],
    'hooks reset stopGate': ['hooks reset', ['stopGate'], {}],
    'restore a b --yes': ['restore', ['a', 'b'], { yes: true }],
  }
  for (const [text, expected] of Object.entries(cases)) assert.deepEqual(parsed(text), expected, text)
})

test('a line that does not fit is refused', () => {
  const wrong = ['preview', 'preview a b', 'preview #1 --cwd', 'preview #1 --cwd --yes', 'preview #1 --yes', 'import #1 --force', 'import #1 --yes --yes', 'import #1 --cwd "/a',
    'import #1 --cwd /a"b"', 'import #1 --__proto__', 'rebuild now', 'rebuild --yes', 'refresh x', 'hooks reset', 'links a b', 'list --offset 2']
  for (const text of wrong) assert.equal(parsed(text), 'bad-arguments', text)
  for (const text of ['nothing', 'hooks', 'constructor', '__proto__', 'reset', '--yes']) assert.equal(parsed(text), 'unknown-subcommand', text)
})

test('the input has a limit of 2 KiB', () => {
  const fill = (bytes) => `list ${'x'.repeat(bytes - 5)}`
  assert.equal(parsed(fill(MAX_INPUT_BYTES))[0], 'list')
  assert.equal(parsed(fill(MAX_INPUT_BYTES + 1)), 'bad-arguments')
  assert.equal(parsed(`list ${'\u00e9'.repeat(1022)}`), 'bad-arguments', 'bytes are counted, not characters')
})

test('help and an unknown subcommand show every subcommand', async (t) => {
  const { type } = makeCommand(t)
  const help = await type('')
  assert.equal(help.kind, 'success')
  for (const word of ['list', 'preview', 'import', 'links', 'restore', 'links reset', 'refresh', 'hooks reset stopGate', 'rebuild', 'help']) assert.ok(help.text.includes(`/claude-sessions ${word}`), word)
  const unknown = await type('inport #1')
  assert.equal(unknown.kind, 'error')
  assert.match(unknown.text, /^Failed \(unknown-subcommand\)/)
  assert.ok(unknown.text.includes(help.text))
})

test('the list shows rows and filters, and says how many more there are', async (t) => {
  const { type } = makeCommand(t, { transcripts: (tree) => family(tree.project, 2).all, config: { 'ui.listLimit': 2 } })
  const listed = await type('list')
  assert.equal(listed.kind, 'success')
  assert.match(listed.text, /^L1-[0-9a-f]{4}#1 title: /m)
  assert.match(listed.text, /^1 more match\./m)
  assert.doesNotMatch(listed.text, /offset/)
  assert.match((await type('list no such words')).text, /No Claude Code session matches/)
  assert.equal((await type(`list ${'x'.repeat(201)}`)).kind, 'error')
})

test('import without --yes is a preview that says what to type', async (t) => {
  const { type, stored, questions } = makeCommand(t)
  await type('list')
  for (const line of ['preview #1', 'import #1', 'import 1']) {
    const shown = await type(line)
    assert.equal(shown.kind, 'success')
    assert.match(shown.text, /^Preview of a Claude Code session/)
    assert.match(shown.text, /\/claude-sessions import #1 --yes$/)
    assert.doesNotMatch(shown.text, /Preview token|claude_sessions_import/)
    assert.ok(!shown.text.includes(BODY))
  }
  assert.deepEqual([stored.size, questions()], [0, 0])
})

test('--yes without a current preview of the same options shows it and stops', async (t) => {
  const { type, stored, questions, tree, clock } = makeCommand(t)
  mkdirSync(join(tree.project, 'a b'))
  const cwd = `--cwd "${join(tree.project, 'a b')}"`
  await type('list')
  const first = await type('import #1 --yes')
  assert.match(first.text, /^There is no current preview of this with the same options/)
  for (const line of [`import #1 ${cwd} --yes`, 'import #1 --rules off --yes', 'import #1 --reimport --yes']) {
    const other = await type(line)
    assert.match(other.text, /^There is no current preview/, line)
    assert.ok(other.text.endsWith(`/claude-sessions ${line}`), line)
  }
  clock.now += 9 * 60 * 1000
  await type('list')
  clock.now += 2 * 60 * 1000
  assert.match((await type('import #1 --yes')).text, /^There is no current preview/, 'it has expired')
  assert.deepEqual([stored.size, questions()], [0, 0])
})

test('--yes with a current preview asks the user once and imports', async (t) => {
  const { type, stored, ctx, allow, agent } = makeCommand(t, { transcripts: (tree) => family(tree.project, 2).all })
  // The oldest row is the session that has linked ones.
  await type('list')
  const options = `--children ${localOf(2)},${localOf(1)} --rules off`
  assert.ok((await type(`import #3 ${options}`)).text.endsWith(`/claude-sessions import #3 --rules off --children ${localOf(2)},${localOf(1)} --yes`))
  allow()
  const done = await type(`import #3 ${options} --yes`)
  assert.equal(done.kind, 'success', done.text)
  assert.match(done.text, /^Imported as Session claude-/)
  assert.equal(stored.size, 1)
  const [question] = ctx.approval.requests
  assert.deepEqual([question.agent, question.toolName, ctx.approval.requests.length], [agent, 'claude_sessions_import', 1])
  assert.match(question.reason, /^The text will be sent to provider-x\/model-y\./)
  assert.match((await type(`import #3 ${options} --yes`)).text, /^There is no current preview/, 'one preview gives one import')
})

test('--yes alone is no approval: any answer but allowed-once writes nothing', async (t) => {
  for (const outcome of ['rejected', 'cancelled', 'unavailable', 'allow', true]) {
    const { type, stored, allow, questions } = makeCommand(t)
    await type('list')
    await type('preview #1')
    allow(outcome)
    const refused = await type('import #1 --yes')
    assert.equal(refused.kind, 'error')
    assert.match(refused.text, /^Failed \(approval-denied\)/)
    assert.deepEqual([stored.size, questions()], [0, 1])
  }
  const never = makeCommand(t)
  never.ctx.approval.setPolicy('never')
  await never.type('list')
  await never.type('preview #1')
  assert.match((await never.type('import #1 --yes')).text, /approval-denied[^]*under the approval policy `never`/)
  const missing = makeCommand(t)
  missing.ctx.approval = undefined
  await missing.type('list')
  await missing.type('preview #1')
  assert.match((await missing.type('import #1 --yes')).text, /approval-denied/)
  assert.deepEqual([never.stored.size, missing.stored.size], [0, 0])
})

test('outside a turn DSH cannot ask: the command says so and the preview stays', async (t) => {
  const { type, stored, questions, idle, allow, agent } = makeCommand(t)
  idle()
  await type('list')
  await type('preview #1')
  const refused = await type('import #1 --yes')
  assert.equal(refused.kind, 'error')
  assert.match(refused.text, /only while the agent works/)
  assert.deepEqual([stored.size, questions()], [0, 0])
  openTurn(agent.session)
  allow()
  assert.match((await type('import #1 --yes')).text, /^Imported as Session/)
})

test('a transcript that changed after the preview is not imported', async (t) => {
  const { type, stored, files, allow } = makeCommand(t)
  await type('list')
  await type('preview #1')
  touch(files[0])
  allow()
  const refused = await type('import #1 --yes')
  // Its message names the way out, so the general line of the code is not added: it is false for a restore.
  assert.match(refused.text, /^Failed \(stale-preview\)[^\n]*Preview again with the options you want[^\n]*$/)
  assert.equal(stored.size, 0)
})

test('a subagent can import nothing with the command', async (t) => {
  const { type, stored, agentFor, questions } = makeCommand(t)
  const agent = agentFor('child', { origin: 'subagent' })
  await type('list', { agent })
  await type('preview #1', { agent })
  assert.match((await type('import #1 --yes', { agent })).text, /caller-not-allowed/)
  assert.deepEqual([stored.size, questions()], [0, 0])
})

test('an abort ends the command', async (t) => {
  const { type } = makeCommand(t)
  await type('list')
  assert.match((await type('preview #1', { signal: AbortSignal.abort() })).text, /^Failed \(aborted\)/)
})

test('an unexpected failure gives a fixed text', async (t) => {
  const { ctx, agent } = makeCommand(t)
  const run = typed(ctx, {}, { refresh: () => { throw new Error('/secret/place') } })
  const failed = await run(agent, 'refresh')
  assert.deepEqual([failed.kind, failed.text.includes('secret')], ['error', false])
})

// ---- in a continued Session ----

/** The command in the root of a restored tree. */
async function makeContinued(t, options) {
  const setup = await makeRestore(t, options)
  const { bound, hooks } = setup.parts
  const run = typed(setup.ctx, setup.service, { resetMessages: bound.reset, resetStopGate: hooks.resetStopGate })
  return { ...setup, type: (line, agent = setup.root) => run(agent, line), questions: () => setup.ctx.approval.requests.length }
}

test('restore takes the confirmed linked sessions without a question, also outside a turn', async (t) => {
  const { type, root, questions, subagents } = await makeContinued(t)
  const asked = questions()
  closeTurn(root.session)
  assert.match((await type(`restore ${localOf(1)}`)).text, /Linked sessions: 1 of 1/)
  const all = await type('restore')
  assert.match(all.text, /Linked sessions: 2 of 2/)
  assert.match(all.text, /already-restored/)
  assert.deepEqual([questions(), subagents.activations.length], [asked, 2])
})

test('a linked session off the list needs its own preview, --yes and the answer of the user', async (t) => {
  const { type, root, ctx, questions, subagents } = await makeContinued(t, { children: [1] })
  const asked = questions()
  const line = `restore ${localOf(2)}`
  assert.match((await type(`${line} --yes`)).text, /^There is no current preview/)
  const shown = await type(line)
  assert.match(shown.text, /was not in the list that was confirmed at the import\.\nRestore it as the teammate/)
  assert.ok(shown.text.endsWith(`/claude-sessions ${line} --yes`))
  closeTurn(root.session)
  assert.match((await type(`${line} --yes`)).text, /only while the agent works/)
  openTurn(root.session)
  assert.deepEqual([questions(), subagents.activations.length], [asked, 0])
  ctx.approval.enqueue('rejected')
  assert.match((await type(`${line} --yes`)).text, /approval-denied/)
  assert.match((await type(`${line} --yes`)).text, /^There is no current preview/, 'a refused one is shown again first')
  ctx.approval.enqueue('allowed-once')
  assert.match((await type(`${line} --yes`)).text, /: restored/)
  assert.deepEqual([questions(), subagents.activations.length], [asked + 2, 1])
  assert.match((await type(`restore ${localOf(1)},${localOf(3)}`)).text, /^Failed \(not-on-list\)/)
})

test('links reports on a listed transcript and on the one of this Session', async (t) => {
  const { type } = await makeContinued(t)
  await type('list')
  assert.ok((await type('links')).text.includes(localOf(1)))
  assert.match((await type('links 1')).text, /^Transcript: /)
})

test('links reset sets the message counters to zero, for the main Session only', async (t) => {
  const setup = await makeContinued(t, { config: { 'links.maxMessagesPerTree': 1 } })
  const { type, root, ctx, run, imported, restore } = setup
  await restore()
  const [{ name }] = imported.confirmedChildren
  const send = async () => (await run(root, 'send_message', { agent: name, message: 'x' })).code
  assert.deepEqual([await send(), await send()], [undefined, 'message-limit'])
  assert.match((await type(`links reset ${name}`)).text, /counted 1 messages/)
  assert.deepEqual([await send(), await send()], [undefined, 'message-limit'])
  assert.match((await type('links reset')).text, /counted 1 messages/)
  assert.match((await type('links reset')).text, /counted 0 messages/)
  const typo = await type(`links reset ${name}x`)
  assert.equal(typo.kind, 'error')
  assert.match(typo.text, /nothing was reset\. Check the teammate name/)
  assert.equal(await send(), undefined)
  const child = ctx.agents.list().find((agent) => agent !== root)
  if (child !== undefined) assert.match((await type('links reset', child)).text, /caller-not-allowed/)
})

test('through apply: refresh reads the rules again and hooks reset clears the stop gate', async (t) => {
  const { ctx, openImported, openChild, run } = applyPlugin(t, { rules: { deny: ['Bash'] }, config: { 'hooks.stopGate.enabled': true, 'hooks.stopGate.maxAddedLines': 2 } })
  const agent = await openImported()
  const type = async (line, who = agent) => (await ctx.commands.execute(who, `/claude-sessions ${line}`)).result
  const write = async () => (await run(agent, 'write', { file_path: 'a', content: 'x\nx\n' })).code
  assert.deepEqual([await write(), await write()], [undefined, 'hook-stop-gate'])
  assert.match((await type('hooks reset stopGate')).text, /counted 2 added lines/)
  assert.equal(await write(), undefined)
  assert.equal((await type('hooks reset other')).kind, 'error')
  assert.match((await type('hooks reset stopGate', await openChild('child', agent.session.id))).text, /hook-reset-refused/)
  assert.match((await type('refresh')).text, /Rules of the project: 1 deny, 0 ask\./)
  assert.match((await type('refresh', { session: { id: 'x', header: {}, snapshotEvents: () => [] } })).text, /^Failed \(not-continued\)/)
})

test('through apply: a gate that is off has nothing to reset', async (t) => {
  const { ctx, openImported } = applyPlugin(t)
  const { result } = await ctx.commands.execute(await openImported(), '/claude-sessions hooks reset stopGate')
  assert.match(result.text, /^Failed \(hook-gate-off\)/)
})

test('a restore in which no linked session became a teammate is an error', async (t) => {
  const { type, files } = await makeContinued(t)
  rmSync(files[1])
  const some = await type('restore')
  assert.deepEqual([some.kind, /Linked sessions: 1 of 2/.test(some.text)], ['success', true])
  const none = await type(`restore ${localOf(1)}`)
  assert.deepEqual([none.kind, /Linked sessions: 0 of 1/.test(none.text)], ['error', true])
  const empty = await makeContinued(t, { children: [] })
  assert.equal((await empty.type('restore')).kind, 'success', 'there was nothing to do')
})

test('refresh says when the marker or the project cannot be read', async (t) => {
  const { type, root, tree } = await makeContinued(t)
  const events = JSON.parse(JSON.stringify(root.session.events).replace('\\"v\\":1', '\\"v\\":2'))
  const damaged = createAgent({ session: createSession('damaged', { ...root.session.header, id: 'damaged' }, events) })
  const refused = await type('refresh', damaged)
  assert.deepEqual([refused.kind, /^Failed \(marker-degraded\)/.test(refused.text)], ['error', true])
  rmSync(tree.project, { recursive: true })
  const failed = await type('refresh')
  assert.deepEqual([failed.kind, failed.text.split('\n')[0]], ['error', 'Failed (io-error): The project instructions could not be read. The rules that were known before still apply.'])
})

test('the recovery line of a refused id does not promise that it can be restored', () => {
  const { text, recovery } = copyOf('not-on-list')
  assert.match(text, /not in the list that was confirmed/)
  assert.match(recovery, /^Check its local id/)
})
