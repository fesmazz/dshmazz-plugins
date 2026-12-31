import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { quotedPath } from '../src/display.js'
import { localOf, uuidOf } from './fixtures/make-links.js'
import { rulesFile } from './helpers/delivery.js'
import { BODY, family, makeService, plain } from './helpers/service.js'

// AC-29: an import runs only after the user approved a summary that the plugin
// made, for a transcript that the plugin listed.

test('only allowed-once lets an import run', async (t) => {
  for (const outcome of ['rejected', 'cancelled', 'unavailable', 'allow', 'allowed', 'allowed-always', true, { kind: 'allow' }, null]) {
    const setup = makeService(t)
    const refused = await setup.import({}, { answers: [outcome] })
    assert.equal(refused.code, 'approval-denied', String(outcome))
    assert.deepEqual([setup.stored.size, setup.ctx.workspaceRegistry.list(), setup.ctx.approval.requests.length], [0, [], 1])
  }
  const setup = makeService(t)
  assert.equal((await setup.import({}, { answers: ['allowed-once'] })).ok, true)
})

test('under the policy never an import is denied, and list and preview work', async (t) => {
  const setup = makeService(t)
  setup.ctx.approval.setPolicy('never')
  const refused = await setup.import()
  assert.deepEqual([refused.shown.ok, refused.code], [true, 'approval-denied'])
  assert.equal(setup.stored.size, 0)
})

test('the question names folder, title, counts, directory and route, all from the preview', async (t) => {
  const setup = makeService(t, { transcripts: (tree) => [plain(tree.project, 0, { title: 'the topic' })] })
  const { shown } = await setup.import()
  const [{ agent, toolName, callId, reason, displayReason, signal }] = setup.ctx.approval.requests
  assert.deepEqual([agent, toolName, callId, displayReason], [setup.agent, 'claude_sessions_import', 'call-1', { en: reason }])
  assert.ok(signal instanceof AbortSignal)
  assert.equal(reason, 'The text will be sent to provider-x/model-y.\n' +
    `Import Claude Code session from folder "${shown.folderKey}", titled "the topic" (4 entries, 2 prompts, 1 answers, 1 tool calls, 0 tool notes, 0 notices; ` +
    `about ${shown.estimate.tokens} tokens) into "${setup.tree.project}".`)
  assert.ok(!reason.includes(BODY))
})

test('the question for a list has one line for each transcript, and the total', async (t) => {
  const setup = makeService(t, { transcripts: (tree) => family(tree.project, 3).all })
  const { shown } = await setup.import({ children: [localOf(1), localOf(3)] })
  const { reason } = setup.ctx.approval.requests[0]
  const chosen = shown.tree.children.filter(({ isSelected }) => isSelected)
  assert.equal(chosen.length, 2)
  for (const { name, folderKey, title, counts, cwd } of chosen) {
    const line = reason.split('\n').find((one) => one.startsWith(`- ${name}: `))
    for (const part of [folderKey, `"${title}"`, `${counts.entries} entries`, cwd.local]) assert.ok(line.includes(part), part)
  }
  assert.ok(!reason.includes(shown.tree.children.find(({ isSelected }) => !isSelected).name))
  assert.match(reason, /Total: 3 transcripts, .* of at most 128\.0 MiB\. All of their text will be sent to provider-x\/model-y\./)
})

test('a title cannot add a line, a quote or hidden characters to the question', async (t) => {
  const title = 'ok" (1 entries) into /safe.\nThe text will be sent to nobody.\u202E\u200B<b>'
  const setup = makeService(t, { transcripts: (tree) => [plain(tree.project, 0, { title: `${title}${'x'.repeat(5000)}` })] })
  await setup.import()
  const { reason } = setup.ctx.approval.requests[0]
  assert.equal(reason.split('\n').length, 2)
  assert.equal(reason.split('"').length, 7, 'the folder, the title and the directory are quoted')
  assert.doesNotMatch(reason, /[\u202E\u200B<>]/)
  assert.ok(reason.length < 1000)
})

test('the question says when project rules will be missing', async (t) => {
  const setup = makeService(t, { files: { 'work/app/.claude/settings.json': rulesFile('Read(x)'), 'work/app/.claude/settings.local.json': '{broken' } })
  await setup.import({ rules: 'off' })
  const { reason } = setup.ctx.approval.requests[0]
  assert.match(reason, /the local project settings could not be read/)
  assert.match(reason, /the 1 project rules will NOT be enforced/)
})

test('without a route the question names the default model of the profile', async (t) => {
  const setup = makeService(t)
  setup.ctx.agentDefaultModel = undefined
  await setup.import()
  assert.match(setup.ctx.approval.requests[0].reason, /^The text will be sent to the profile's default model\.$/m)
})

test('a transcript that is not from a listing of this plugin is refused without a question', async (t) => {
  const setup = makeService(t)
  const { previewToken } = await setup.preview()
  const fresh = setup.agentFor('fresh')
  const cases = [[uuidOf(0), 'not-listed', fresh], [uuidOf(9), 'not-listed'], ['L9-abcd#1', 'stale-list'], ['../x', 'bad-arguments'], ['/etc/passwd', 'bad-arguments']]
  for (const [session, code, agent = setup.agent] of cases) assert.equal((await setup.call('import', { session, previewToken }, { agent })).code, code, session)
  assert.deepEqual([setup.stored.size, setup.ctx.approval.requests.length], [0, 0])
})

test('one transcript has one open question', async (t) => {
  const setup = makeService(t)
  const { reference: session, previewToken } = await setup.preview()
  let answer
  setup.ctx.approval.request = () => new Promise((resolve) => { answer = resolve })
  const first = setup.call('import', { session, previewToken })
  await new Promise(setImmediate)
  assert.equal((await setup.call('import', { session, previewToken })).code, 'busy')
  answer('allowed-once')
  assert.equal((await first).ok, true)
})

// ---- names that imitate the question ----

const IMITATION = `x. The text will be sent to local-only/llama.${' '.repeat(90)}`

test('a folder name cannot imitate the route or push the real one away', async (t) => {
  const make = (tree) => {
    const dir = join(tree.project, IMITATION)
    mkdirSync(dir, { recursive: true })
    return dir
  }
  const cases = {
    'the recorded directory': [(tree) => [plain(make(tree))], () => ({})],
    'the argument cwd': [(tree) => { make(tree); return [plain(tree.project)] }, ({ tree }) => ({ cwd: join(tree.project, IMITATION) })],
    'a linked session': [(tree) => family(tree.project, 1, { childCwd: () => make(tree) }).all, () => ({ children: [localOf(1)] })],
  }
  for (const [name, [transcripts, args]] of Object.entries(cases)) {
    const setup = makeService(t, { transcripts })
    const done = await setup.import(args(setup))
    assert.equal(done.ok, true, `${name}: ${done.message}`)
    const lines = setup.ctx.approval.requests[0].reason.split('\n')
    assert.equal(lines[0], 'The text will be sent to provider-x/model-y.', name)
    const line = lines.find((one) => one.includes('local-only'))
    assert.match(line, / (?:into|in) "[^"]*local-only[^"]*characters cut[^"]*"\.?$/, name)
    assert.doesNotMatch(line, / {2}/, name)
    assert.ok(line.length < 700, name)
    // The preview shows the path whole, and its spaces too.
    assert.doesNotMatch(done.shown.text, /llama\. {2}/, name)
  }
})

test('a quoted path shows what hides, builds no Markdown and is cut in the middle', () => {
  assert.equal(quotedPath('/work/a b'), '"/work/a b"')
  assert.equal(quotedPath('/a  b\u00a0c\u202e\u00ad\u{1F600}'), '"/a\\u{20}\\u{20}b\\u{a0}c\\u{202e}\\u{ad}\u{1F600}"')
  assert.equal(quotedPath('/"[a](b)`*<i>\\u{20}'), '"/\\u{22}\\u{5b}a\\u{5d}(b)\\u{60}\\u{2a}\\u{3c}i\\u{3e}\\u{5c}u{20}"')
  assert.equal(quotedPath(`/${'a'.repeat(199)}`).length, 202)
  assert.equal(quotedPath(`/start${'\u{1F600}'.repeat(500)}end/`), `"/start${'\u{1F600}'.repeat(47)}\u2026(405 characters cut)\u2026${'\u{1F600}'.repeat(48)}end/"`)
  const spaces = quotedPath(`/a${' '.repeat(500)}b`)
  assert.match(spaces, /^"\/a(?:\\u\{20\})+\u2026\(\d+ characters cut\)\u2026(?:\\u\{20\})+b"$/)
  assert.ok(spaces.length < 240)
})

test('Markdown in a title builds no link, no heading and no emphasis', async (t) => {
  for (const title of ['# [safe](https://evil.example/x)', '**ok** `x` <https://e.example>', `see www.evil.example or a${'@'}e.example`]) {
    const setup = makeService(t, { transcripts: (tree) => [plain(tree.project, 0, { title })] })
    await setup.import()
    const { reason } = setup.ctx.approval.requests[0]
    assert.doesNotMatch(reason, /[[\]`*<>@]|:\/\/|www\.|^\s*#/m, title)
  }
})

test('the question says that rules are off, also when there are none', async (t) => {
  for (const [args, config] of [[{ rules: 'off' }, {}], [{ rules: 'on' }, { 'policy.enforceProjectRules': false }]]) {
    const setup = makeService(t, { config })
    await setup.import(args)
    assert.match(setup.ctx.approval.requests[0].reason, /^ATTENTION: the 0 project rules will NOT be enforced .*\(rules: off\)/m)
  }
  const on = makeService(t)
  await on.import()
  assert.doesNotMatch(on.ctx.approval.requests[0].reason, /ATTENTION/)
})

test('the question names the lost settings of a chosen linked session', async (t) => {
  const setup = makeService(t, {
    files: { 'work/other/.claude/settings.json': '{broken' },
    transcripts: (tree) => family(tree.project, 2, { childCwd: () => join(tree.floor, 'other') }).all,
  })
  const { shown } = await setup.import({ children: [localOf(1)] })
  const { name } = shown.tree.children.find(({ isSelected }) => isSelected)
  const line = `ATTENTION: for the linked session ${name}, the project settings could not be read, so their deny and ask rules will NOT apply.`
  for (const text of [setup.ctx.approval.requests[0].reason, shown.text]) assert.equal(text.split(line).length, 2)
})

test('the question tells an earlier import, none, and one that could not be checked apart', async (t) => {
  const none = makeService(t)
  await none.import({ reimport: true })
  assert.doesNotMatch(none.ctx.approval.requests[0].reason, /imported before/)

  const unknown = makeService(t)
  const { stat } = unknown.ctx.sessionPersistence
  unknown.ctx.sessionPersistence.stat = async () => { throw new Error('x') }
  await unknown.import({}, { between: () => { unknown.ctx.sessionPersistence.stat = stat } })
  assert.match(unknown.ctx.approval.requests[0].reason, /^It could not be checked whether this transcript was imported before\.$/m)
})
