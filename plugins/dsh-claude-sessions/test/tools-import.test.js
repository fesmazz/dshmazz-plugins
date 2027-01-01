import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { noticeTextOf, readLinked, readMarker, readSkillEntries } from '../src/continuation.js'
import { localOf, uuidOf } from './fixtures/make-links.js'
import { skillFile, skillOf } from './helpers/delivery.js'
import { family, makeService, plain, touch } from './helpers/service.js'

const SESSION = `claude-${uuidOf(0)}`
const noticeOf = ({ stored }, id = SESSION) => noticeTextOf(stored.get(id).events)
const ledgerOf = async (setup) => (await setup.call('list')).candidates.map(({ continued }) => continued.length)

test('an approved import writes one Session and says where it is', async (t) => {
  const setup = makeService(t, { transcripts: (tree) => [plain(tree.project, 0, { title: 'the topic' })] })
  const done = await setup.import()
  assert.equal(done.ok, true, done.message)
  assert.deepEqual([...setup.stored.keys()], [SESSION])
  assert.deepEqual([done.sessionId, done.workspacePath, done.title, done.alreadyImported, done.verified, done.confirmedChildren],
    [SESSION, setup.tree.project, 'the topic', false, true, []])
  assert.equal(done.counts.entries, done.shown.counts.entries)
  assert.equal(done.counts.estimatedTokens, done.shown.estimate.tokens)
  assert.match(done.text, new RegExp(`^Imported as Session ${SESSION}, titled "the topic"`))
  assert.match(done.text, /Continuation record:\nContinued Claude Code session /)
  assert.deepEqual(await ledgerOf(setup), [1])
  assert.equal(setup.ctx.subagents.activations.length, 0)
})

test('the token has to be the one of this preview, with the same options', async (t) => {
  const setup = makeService(t, { transcripts: (tree) => family(tree.project, 2).all })
  const cases = {
    'another token': { previewToken: 'A'.repeat(22) },
    rules: { rules: 'off' },
    reimport: { reimport: true },
    window: { window: 5000 },
    cwd: { cwd: setup.tree.nested },
    'a list that was not shown': { children: [localOf(1)] },
    cwds: { cwds: { [localOf(1)]: setup.tree.nested } },
  }
  for (const [name, change] of Object.entries(cases)) assert.equal((await setup.import({}, { change })).code, 'stale-preview', name)
  assert.equal((await setup.import({ children: [localOf(1)] }, { change: { children: [localOf(2)] } })).code, 'stale-preview')
  assert.equal((await setup.import({ children: [localOf(1)] }, { change: { children: null } })).code, 'stale-preview')
  assert.deepEqual([setup.stored.size, setup.ctx.approval.requests.length], [0, 0])
  for (const previewToken of ['short', '../'.repeat(7) + 'x', 7]) assert.equal((await setup.import({}, { change: { previewToken } })).code, 'bad-arguments')
  assert.equal((await setup.call('import', { session: 'L1-abcd#1' })).code, 'bad-arguments')
})

test('a preview ends after its time and with its import', async (t) => {
  const setup = makeService(t, { config: { 'ui.confirmTtlSeconds': 60 } })
  assert.equal((await setup.import({}, { between: () => { setup.clock.now += 60000 } })).code, 'stale-preview')
  const done = await setup.import()
  assert.equal(done.ok, true)
  const again = await setup.call('import', { session: done.shown.reference, previewToken: done.shown.previewToken })
  assert.equal(again.code, 'stale-preview')
})

test('a preview counts only for the Session it was made in and the row it is about', async (t) => {
  const setup = makeService(t, { transcripts: (tree) => [plain(tree.project), plain(tree.project, 1)] })
  const { reference, previewToken } = await setup.preview()
  const other = setup.agentFor('another-session')
  const { candidates } = await setup.call('list', {}, { agent: other })
  assert.equal((await setup.call('import', { session: candidates[0].reference, previewToken }, { agent: other })).code, 'stale-preview')
  assert.equal((await setup.call('import', { session: reference.replace('#1', '#2'), previewToken })).code, 'stale-preview')
  assert.deepEqual([setup.stored.size, setup.ctx.approval.requests.length], [0, 0])
})

test('anything that changed since the preview is stale, also while the question was open', async (t) => {
  const addSkill = ({ tree }) => {
    const dir = join(tree.project, '.claude', 'skills', 'late')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), skillFile('late'))
  }
  const changes = {
    'the transcript': ({ files }) => touch(files[0]),
    'a linked transcript': ({ files }) => touch(files[1]),
    'a skill': addSkill,
    'the model route': ({ ctx }) => { ctx.agentDefaultModel = { currentSelection: () => ({ provider: 'provider-x', model: 'other' }) } },
  }
  for (const [name, change] of Object.entries(changes)) {
    const setup = makeService(t, { transcripts: (tree) => family(tree.project, 1).all })
    const { request } = setup.ctx.approval
    setup.ctx.approval.request = async (question) => {
      const outcome = await request(question)
      change(setup)
      return outcome
    }
    const refused = await setup.import({ children: [localOf(1)] })
    assert.equal(refused.code, 'stale-preview', name)
    assert.deepEqual([setup.stored.size, setup.ctx.approval.requests.length], [0, 1], name)
  }
})

test('the rules option reaches the marker, and without one the configuration decides', async (t) => {
  const rulesOf = async (args, config = {}) => {
    const setup = makeService(t, { config })
    assert.equal((await setup.import(args)).ok, true)
    return readMarker(noticeOf(setup)).rules
  }
  assert.equal(await rulesOf({}), 'on')
  assert.equal(await rulesOf({ rules: 'off' }), 'off')
  assert.equal(await rulesOf({}, { 'policy.enforceProjectRules': false }), 'off')
  assert.equal(await rulesOf({ rules: 'on' }, { 'policy.enforceProjectRules': false }), 'off')
})

test('the confirmed list and the previewed skills reach the notice, bound to the files', async (t) => {
  const setup = makeService(t, { transcripts: (tree) => family(tree.project, 3).all, files: { 'work/app/.claude/skills/lint/SKILL.md': skillFile('lint') } })
  const done = await setup.import({ children: [localOf(1), localOf(3)], cwds: { [localOf(3)]: setup.tree.nested } })
  assert.equal(done.ok, true, done.message)
  const linked = readLinked(noticeOf(setup))
  assert.deepEqual(new Set(Object.keys(linked)), new Set([localOf(1), localOf(3)]))
  const { name, head, ...entry } = linked[localOf(3)]
  const row = done.shown.tree.children.find(({ localId }) => localId === localOf(3))
  assert.equal(name, row.name)
  assert.match(head, /^[0-9a-f]{32}$/)
  assert.deepEqual(entry, { uuid: uuidOf(3), folderKey: row.folderKey, bytes: entry.bytes, cwd: setup.tree.nested, role: 'child' })
  assert.deepEqual(readSkillEntries(noticeOf(setup)), [skillOf('lint')])
  assert.deepEqual(new Set(done.confirmedChildren.map(({ localId }) => localId)), new Set([localOf(1), localOf(3)]))
  assert.match(done.text, /Confirmed linked sessions, to be restored/)
  // The linked sessions themselves are only named: none has a Session.
  assert.deepEqual([...setup.stored.keys()], [SESSION])
})

test('a second import answers for the first one, and reimport makes another Session', async (t) => {
  const setup = makeService(t, { transcripts: (tree) => family(tree.project, 1).all })
  assert.equal((await setup.import()).ok, true)
  const again = await setup.import({ children: [localOf(1)] })
  assert.deepEqual([again.ok, again.alreadyImported, again.sessionId, again.confirmedChildren], [true, true, SESSION, []])
  assert.match(again.text, /was imported before as Session .* Nothing was written\./)
  assert.equal(setup.stored.size, 1)
  const second = await setup.import({ reimport: true })
  assert.deepEqual([second.sessionId, second.alreadyImported], [`${SESSION}-2`, false])
  assert.match(setup.ctx.approval.requests.at(-1).reason, /imported before; this makes another Session/)
})

test('a window makes a smaller Session and is part of what is confirmed', async (t) => {
  const transcripts = (tree) => {
    const made = plain(tree.project)
    for (let i = 0; i < 30; i++) made.prompt(`${i} ${'word '.repeat(200)}`)
    return [made]
  }
  const setup = makeService(t, { transcripts })
  const small = await setup.import({ window: 2000 })
  assert.equal(small.counts.entries, small.shown.counts.entries)
  const whole = await setup.import({ reimport: true })
  assert.ok(whole.counts.entries > small.counts.entries)
})

test('a subagent, a Session without a header and a call without an agent cannot import', async (t) => {
  const setup = makeService(t)
  const { reference, previewToken } = await setup.preview()
  const headless = setup.agentFor('headless')
  headless.session.header = undefined
  for (const agent of [setup.agentFor('sub', { origin: 'subagent', parentSession: 'asking-session' }), headless, undefined]) {
    const refused = await setup.call('import', { session: reference, previewToken }, { agent })
    assert.equal(refused.code, 'caller-not-allowed')
  }
  assert.deepEqual([setup.stored.size, setup.ctx.approval.requests.length], [0, 0])
})

test('unknown arguments are named and change nothing', async (t) => {
  const setup = makeService(t)
  const done = await setup.import({}, { change: { approved: true, channel: 'command' } })
  assert.equal(done.ok, true)
  assert.deepEqual(done.warnings.find(({ code }) => code === 'unknown-argument').names, ['approved', 'channel'])
  assert.equal(setup.ctx.approval.requests.length, 1)
})

test('a failure of DSH keeps its code and shows no text of it', async (t) => {
  const setup = makeService(t)
  setup.ctx.workspaceRegistry.create = async () => { throw new Error('/secret/path') }
  const failed = await setup.import()
  assert.deepEqual([failed.code, failed.sessionId], ['attach-failed', SESSION])
  assert.ok(!JSON.stringify(failed.value).includes('/secret/path'))
  assert.match(failed.text, new RegExp(`Session: ${SESSION}`))
})

// ---- what an approval is bound to ----

/** A root and a linked session that go on after the part the head fingerprint covers,
 * with whole seconds as file times, which `utimes` can put back exactly. */
const longFamily = (tree) => family(tree.project, 1).all.map((one, n) => Object.assign(one.prompt('x'.repeat(70 * 1024)).prompt('the end'), { mtimeS: 1780000000 - n }))

/** Change one letter of the last prompt and put the file times back. */
function editTail(file) {
  const { atimeMs, mtimeMs } = statSync(file)
  const text = readFileSync(file, 'utf8')
  const at = text.lastIndexOf('the end')
  writeFileSync(file, `${text.slice(0, at)}X${text.slice(at + 1)}`)
  utimesSync(file, atimeMs / 1000, mtimeMs / 1000)
  assert.deepEqual([statSync(file).mtimeMs, statSync(file).size], [mtimeMs, Buffer.byteLength(text)])
}

test('an edit of the same length with the time put back is stale, for the root and a linked session', async (t) => {
  for (const n of [0, 1]) {
    const setup = makeService(t, { transcripts: longFamily })
    const refused = await setup.import({ children: [localOf(1)] }, { between: () => editTail(setup.files[n]) })
    assert.equal(refused.code, 'stale-preview', `transcript ${n}`)
    assert.equal(setup.stored.size, 0)
  }
})

test('an edit after the last scan and before the first line is read is stale', async (t) => {
  for (const n of [0, 1]) {
    let isArmed = false
    const setup = makeService(t, {
      transcripts: longFamily,
      watchStore: (store) => ({ ...store, readLine: async (...args) => {
        if (isArmed) editTail(setup.files[n])
        isArmed = false
        return store.readLine(...args)
      } }),
    })
    const refused = await setup.import({ children: [localOf(1)] }, { between: () => { isArmed = true } })
    assert.deepEqual([refused.code, isArmed, setup.stored.size], ['stale-preview', false, 0], `transcript ${n}`)
  }
})

test('a line that is gone when it is read is stale too', async (t) => {
  let isArmed = false
  const setup = makeService(t, { watchStore: (store) => ({ ...store, readLine: async (...args) => {
    if (isArmed) writeFileSync(setup.files[0], '')
    return store.readLine(...args)
  } }) })
  assert.equal((await setup.import({}, { between: () => { isArmed = true } })).code, 'stale-preview')
  assert.equal(setup.stored.size, 0)
})

test('project rules that changed since the preview are stale, for the root and a linked session', async (t) => {
  const rules = JSON.stringify({ permissions: { deny: ['Read(x)'], ask: ['Bash(rm:*)'] } })
  const changes = {
    'a rule that is gone': JSON.stringify({ permissions: { deny: ['Read(x)'] } }),
    'an ask rule for a deny rule': JSON.stringify({ permissions: { deny: ['Bash(rm:*)'], ask: ['Read(x)'] } }),
    'a file that cannot be read': '{broken',
    'no rules': '{}',
  }
  for (const project of ['app', 'other']) {
    const settings = `work/${project}/.claude/settings.json`
    for (const [name, text] of Object.entries(changes)) {
      const setup = makeService(t, { files: { [settings]: rules }, transcripts: (tree) => family(tree.project, 1, { childCwd: () => join(tree.floor, 'other') }).all, config: {} })
      mkdirSync(join(setup.tree.floor, 'other'), { recursive: true })
      const refused = await setup.import({ children: [localOf(1)] }, { between: () => writeFileSync(join(setup.tree.root, settings), text) })
      assert.equal(refused.code, 'stale-preview', `${project}: ${name}`)
      assert.equal(setup.stored.size, 0)
    }
  }
  // The same rules in a file that was written again are no change.
  const setup = makeService(t, { files: { 'work/app/.claude/settings.json': rules } })
  const same = await setup.import({}, { between: () => writeFileSync(join(setup.tree.project, '.claude', 'settings.json'), `${rules}\n`) })
  assert.equal(same.ok, true, same.message)
})

test('a transcript that was imported is answered without a question, and says what was not recorded', async (t) => {
  const setup = makeService(t, { transcripts: (tree) => family(tree.project, 1).all })
  assert.equal((await setup.import()).ok, true)
  assert.equal(setup.ctx.approval.requests.length, 1)
  const again = await setup.import({ children: [localOf(1)] }, { answers: [] })
  assert.equal(setup.ctx.approval.requests.length, 1, 'nobody was asked')
  const { name } = again.shown.tree.children[0]
  assert.deepEqual([again.alreadyImported, again.confirmedChildren, again.unrecordedChildren], [true, [], [{ localId: localOf(1), name }]])
  assert.match(again.text, new RegExp(`NOT recorded for that Session:\\n- ${localOf(1)} as ${name}\\n`))
  assert.match(again.text, /To make another Session that records them, preview again with `reimport`\./)
  assert.equal(setup.stored.size, 1)
  const plainly = await setup.import({}, { answers: [] })
  assert.deepEqual(plainly.unrecordedChildren, [])
  assert.doesNotMatch(plainly.text, /NOT recorded/)
})

test('a Session that the user took out of its Workspace stays out, and the text says so', async (t) => {
  const setup = makeService(t)
  assert.equal((await setup.import()).ok, true)
  const [workspace] = setup.ctx.workspaceRegistry.list()
  await workspace.detachSession(SESSION)
  const again = await setup.import({}, { answers: [] })
  assert.deepEqual([again.alreadyImported, again.verified, again.workspacePath], [true, true, null])
  assert.deepEqual([workspace.sessionIds, setup.ctx.approval.requests.length], [[], 1])
  assert.match(again.text, /Nothing was written\.\nIt was found in no Workspace and was not added to one\.\nTo make another Session, preview again with `reimport`\./)
})

test('a preview of one channel confirms nothing in the other', async (t) => {
  const setup = makeService(t)
  const { previewToken } = await setup.preview()
  const { agent, service } = setup
  const signal = new AbortController().signal
  const { value } = await service.list({ agent, channel: 'command', args: {}, signal })
  const session = value.candidates[0].reference
  setup.ctx.approval.enqueue('allowed-once')
  const request = { agent, channel: 'command', args: { session, previewToken }, signal, toolName: 'x' }
  assert.equal((await service.import(request)).code, 'stale-preview')
  assert.deepEqual([setup.stored.size, setup.ctx.approval.requests.length], [0, 0])
  // The same token counts once the preview was made there.
  assert.equal((await service.preview({ agent, channel: 'command', args: { session }, signal })).value.previewToken, previewToken)
  assert.equal((await service.import(request)).ok, true)
})

test('the title of the new Session holds no hidden or half character', async (t) => {
  const title = 'a\u200Db\u061C\u00AD\u{E0041}c \ud800!'
  const setup = makeService(t, { transcripts: (tree) => [plain(tree.project, 0, { title })] })
  const done = await setup.import()
  assert.equal(done.title, 'abc \uFFFD!')
  assert.equal(setup.stored.get(SESSION).events.find(({ type }) => type === 'session/title').data.title, 'abc \uFFFD!')
})

test('the notice names the gates of the plugin as they really are', async (t) => {
  const setup = makeService(t, { deps: { gates: { stopGate: 'refused', costJustification: 'on', modelPolicy: 'off' } }, config: { 'hooks.modelPolicy.enabled': true } })
  assert.equal((await setup.import()).ok, true)
  assert.match(noticeOf(setup), /^Gates enabled at import: the cost-justification gate\.\nhook-config-invalid: the stop gate is switched on with settings that are not valid/m)
})
