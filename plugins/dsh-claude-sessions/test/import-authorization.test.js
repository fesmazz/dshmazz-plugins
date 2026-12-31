import { test } from 'node:test'
import assert from 'node:assert/strict'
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
  assert.equal(reason, `Import Claude Code session from folder ${shown.folderKey}, titled "the topic" (4 entries, 2 prompts, 1 answers, 1 tool calls, 0 tool notes, 0 notices; ` +
    `about ${shown.estimate.tokens} tokens) into ${setup.tree.project}. The text will be sent to provider-x/model-y.`)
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
  assert.equal(reason.split('\n').length, 1)
  assert.equal(reason.split('"').length, 3)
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
  assert.match(setup.ctx.approval.requests[0].reason, /sent to the profile's default model\.$/)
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
