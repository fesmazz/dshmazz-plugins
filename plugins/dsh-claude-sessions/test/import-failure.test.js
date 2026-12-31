import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { baseOf, hasCode } from '../src/codes.js'
import { readMarker, readSkillEntries, noticeTextOf } from '../src/continuation.js'
import { continuationText, importSession } from '../src/import.js'
import { ledgerEntryOf } from '../src/ledger.js'
import '../src/reader.js'
import { err, ok } from '../src/result.js'
import { localOf, uuidOf } from './fixtures/make-links.js'
import { ID, REF, SENTINEL, SESSION, makeImport, simpleModel, writesOf } from './helpers/import.js'
import { makeHome, openLedger, readFile } from './helpers/ledger.js'
import { NOW, seedOf } from './helpers/seed.js'

// AC-30: validation precedes the first write, a failure at any step has its code
// and names a Session that may be left behind, and nothing is ever overwritten.

const named = (name) => Object.assign(new Error(SENTINEL), { name })

/** A failure is typed, registered, and repeats no text of DSH or of the store. */
function assertFailure(result, code, sessionId) {
  assert.equal(result.ok, false)
  assert.equal(result.code, code, result.message)
  assert.ok(hasCode(baseOf(code)), code)
  assert.equal(result.sessionId, sessionId)
  assert.ok(!JSON.stringify(result).includes(SENTINEL), 'a DSH error text is in the result')
}

test('the steps run in order and the stored Session is the validated seed', async (t) => {
  const { run, journal, stored, ctx, tree, recorded } = makeImport(t)
  const result = await run()
  assert.equal(result.ok, true, result.message)
  assert.deepEqual(journal, [
    'stat', 'readModel', 'prepare', 'create', 'append', 'flush', 'close', 'coldSnapshot', 'createWorkspace', 'attachSession', 'record',
  ])
  const { header, events, writeOwner } = stored.get(SESSION)
  assert.deepEqual([header.id, header.cwd, header.version, writeOwner], [SESSION, tree.project, 4, false])
  const marker = readMarker(noticeTextOf(events))
  assert.deepEqual([marker.transcript, marker.importedAtMs, marker.role], [ID, NOW, 'root'])
  assert.deepEqual(recorded, [ledgerEntryOf(marker, SESSION)])
  assert.deepEqual(ctx.workspaceRegistry.list().map(({ path, sessionIds }) => [path, sessionIds]), [[tree.project, [SESSION]]])

  const { counts, warnings, ...value } = result.value
  assert.deepEqual(value, {
    sessionId: SESSION, workspacePath: tree.project, title: events.find(({ type }) => type === 'session/title').data.title,
    continuation: continuationText(marker, SESSION, simpleModel(tree.project).identity.lastAtMs), alreadyImported: false, verified: true,
  })
  assert.deepEqual([counts.entries, counts.prompts, counts.toolCalls, counts.events], [4, 2, 1, events.length])
  assert.deepEqual(warnings, [])
  assert.deepEqual([ctx.subagents.activations, ctx.approval.requests, ctx.listeners.size], [[], [], 0])
})

test('no Session is written when a step before create fails', async (t) => {
  const cases = [
    ['stat', { fail: { stat: true } }, 'persist-failed'],
    ['stat of a newer format', { fail: { stat: named('SessionFormatUnsupportedError') } }, 'unsupported-dsh'],
    ['the reader', { services: { readModel: async () => err('not-found', 'missing') } }, 'not-found'],
    ['the pack', { services: { loadPack: async () => err('cwd-missing', 'gone') } }, 'cwd-missing'],
    ['prepare', { fail: { prepare: true } }, 'invalid-input'],
    ['a recorded directory without mapping', { change: (model) => { model.identity.cwdRecorded = '/Users/example/work/other' } }, 'cwd-unmapped'],
    ['a refused recorded directory', { change: (model) => { model.identity.cwdRecorded = '/' } }, 'cwd-not-allowed'],
  ]
  for (const [name, options, code] of cases) {
    const { run, journal, stored } = makeImport(t, options)
    assertFailure(await run(), code)
    assert.deepEqual(writesOf(journal), [], name)
    assert.equal(stored.size, 0, name)
  }
})

test('a refusal of DSH names the rule and never the content', async (t) => {
  const { run } = makeImport(t, { fail: { prepare: true } })
  assert.equal((await run()).rule, 'dsh-prepare')
})

test('a missing directory is refused and never created', async (t) => {
  const { run, journal, tree } = makeImport(t)
  const missing = join(tree.floor, 'later', 'app')
  assertFailure(await run({ cwd: missing }), 'cwd-missing')
  assert.equal(existsSync(join(tree.floor, 'later')), false)
  assert.deepEqual(writesOf(journal), [])
  for (const cwd of ['/', tree.home, tree.store, 'work/app', `${tree.floor}/../work`, 7, `${tree.project}\0`]) assertFailure(await run({ cwd }), 'cwd-not-allowed')
  assert.deepEqual(writesOf(journal), [])
})

test('a directory that is no longer the confirmed one is a stale preview', async (t) => {
  const { run, journal, tree } = makeImport(t)
  const link = join(tree.floor, 'link')
  symlinkSync(tree.nested, link)
  assertFailure(await run({ cwd: link }, { confirmed: { cwdLocal: tree.project } }), 'stale-preview')
  assert.deepEqual(writesOf(journal), [])
  const result = await run({ cwd: link }, { confirmed: { cwdLocal: tree.nested } })
  assert.equal(result.value.workspacePath, tree.nested)
})

test('a model that breaks the contract or belongs to another transcript is refused without quoting it', async (t) => {
  const broken = (change) => ({ services: { readModel: async () => { const model = simpleModel('/work/app'); change(model); return ok(model) } } })
  const cases = [
    ['model-invalid', broken((model) => { model.entries[1].id = SENTINEL; model.entries[2].id = SENTINEL })],
    ['model-invalid', { services: { readModel: async () => err('model-invalid', `duplicate entry id ${SENTINEL}`) } }],
    ['model-version', broken((model) => { model.schemaVersion = '2.0' })],
    ['invalid-input', broken((model) => { model.source.transcriptId = uuidOf(5) })],
  ]
  for (const [code, options] of cases) {
    const { run, journal } = makeImport(t, options)
    assertFailure(await run(), code)
    assert.deepEqual(writesOf(journal), [])
  }
})

test('a confirmed child that the notice cannot carry stops the import', async (t) => {
  const child = (extra) => ({ [localOf(1)]: { name: 'helper', uuid: uuidOf(1), folderKey: '-work-app', bytes: 10, head: 'a'.repeat(32), cwd: '/work/app', role: 'child', ...extra } })
  const { run, journal, stored } = makeImport(t)
  const refused = await run({}, { confirmed: { linked: child({ cwd: '../up' }) } })
  assertFailure(refused, 'invalid-input')
  assert.equal(refused.rule, 'linked')
  assert.deepEqual(writesOf(journal), [])
  assert.equal((await run({}, { confirmed: { linked: child() } })).ok, true)
  assert.match(noticeTextOf(stored.get(SESSION).events), /^claude-sessions-linked: /m)
})

test('the confirmed skills reach the notice with name, source and path', async (t) => {
  const skills = [{ name: 'deploy', source: 'user', relPath: '~/.claude/skills/deploy/SKILL.md' }, { name: 'lint', source: 'project', relPath: '.claude/skills/lint/SKILL.md' }]
  const { run, stored } = makeImport(t)
  assert.equal((await run({}, { confirmed: { skills } })).ok, true)
  assert.deepEqual(readSkillEntries(noticeTextOf(stored.get(SESSION).events)), skills)
})

test('a seed without a readable marker is not written', async (t) => {
  // The schema passes the model check but not the closed schema of the marker.
  const { run, journal } = makeImport(t, { change: (model) => { model.schemaVersion = '1.00001' } })
  const result = await run()
  assertFailure(result, 'invalid-input')
  assert.equal(result.rule, 'marker')
  assert.deepEqual(writesOf(journal), [])
})

test('a refused create names the Session only when it may exist', async (t) => {
  const cases = [
    [true, 'persist-failed', SESSION],
    [named('SessionFormatUnsupportedError'), 'unsupported-dsh', undefined],
    [named('SessionAlreadyExistsError'), 'id-collision', undefined],
  ]
  for (const [error, code, sessionId] of cases) {
    const { run, journal } = makeImport(t, { fail: { create: error } })
    assertFailure(await run(), code, sessionId)
    assert.deepEqual(writesOf(journal), ['create'])
  }
})

test('a Session that appears between the check and create is not touched', async (t) => {
  const other = { header: { version: 4, id: SESSION, createdAt: 1, isSeeded: false }, events: [], writeOwner: false }
  const run = makeImport(t, { on: { create: () => run.stored.set(SESSION, other) } })
  assertFailure(await run.run(), 'id-collision')
  assert.equal(run.stored.get(SESSION), other)
  assert.deepEqual(other.events, [])
})

test('a failure after create closes the handle once and reports the Session', async (t) => {
  for (const step of ['append', 'flush', 'close']) {
    const { run, journal, stored, failures } = makeImport(t, { fail: { [step]: true } })
    assertFailure(await run(), 'persist-failed', SESSION)
    assert.equal(journal.filter((name) => name === 'close').length, 1, step)
    assert.equal(journal.at(-1), 'close', `${step}: something ran after the close`)
    assert.equal(stored.size, 1)
    delete failures[step]
    const again = await run()
    assert.equal(again.value.alreadyImported, true)
    // Without events there is no marker, and an unproven Session is left alone.
    if (step === 'append') assert.deepEqual([again.value.verified, again.value.workspacePath, journal.includes('createWorkspace')], [false, null, false])
  }
})

test('an attach failure reports the Session, and a retry only attaches', async (t) => {
  for (const step of ['createWorkspace', 'attachSession']) {
    const { run, journal, stored, failures, recorded, ctx } = makeImport(t, { fail: { [step]: true } })
    assertFailure(await run(), 'attach-failed', SESSION)
    assert.equal(recorded.length, 1, 'the stored Session is recorded')
    const before = structuredClone(stored.get(SESSION))
    assertFailure(await run(), 'attach-failed', SESSION)

    delete failures[step]
    journal.length = 0
    const again = await run()
    assert.deepEqual([again.value.alreadyImported, again.value.verified], [true, true])
    assert.deepEqual(journal, ['stat', 'open', 'read', 'close', 'createWorkspace', 'attachSession'])
    assert.deepEqual(stored.get(SESSION), before)
    assert.deepEqual(ctx.workspaceRegistry.list()[0].sessionIds, [SESSION])
  }
})

test('an import leaves one entry in a real ledger, the one a rebuild gives', async (t) => {
  const at = makeHome(t)
  const ledger = openLedger(at)
  const { run, ctx } = makeImport(t, { services: { recordContinuation: ledger.recordContinuation } })
  assert.deepEqual((await run()).value.warnings, [])
  const recorded = readFile(at)
  assert.deepEqual(recorded.entries.map(({ session, transcript, role }) => [session, transcript, role]), [[SESSION, ID, 'root']])
  rmSync(at.file)
  assert.equal((await ledger.rebuildLedger({ persistence: ctx.sessionPersistence })).ok, true)
  assert.deepEqual(readFile(at).entries, recorded.entries)
})

test('the cache and the ledger can only warn', async (t) => {
  const { run } = makeImport(t, { fail: { coldSnapshot: true, record: true } })
  const result = await run()
  assert.equal(result.ok, true)
  assert.deepEqual(result.value.warnings, [{ code: 'projection-warm-failed', count: 1 }, { code: 'ledger-write-failed', count: 1 }])
  const typed = await makeImport(t, { services: { recordContinuation: async () => err('ledger-write-failed', SENTINEL) } }).run()
  assert.deepEqual(typed.value.warnings, [{ code: 'ledger-write-failed', count: 1 }])
  const without = await makeImport(t, { services: { recordContinuation: undefined, projectionCache: undefined } }).run()
  assert.deepEqual(without.value.warnings, [])
})

test('a cancelled import writes nothing, and after create the write completes', async (t) => {
  for (const step of ['start', 'stat', 'readModel', 'saveImage', 'prepare', 'create']) {
    const controller = new AbortController()
    const setup = makeImport(t, { on: { [step]: () => controller.abort() } })
    if (step === 'start') controller.abort()
    if (step === 'readModel') setup.services.readModel = async () => { controller.abort(); return ok(simpleModel(setup.tree.project)) }
    if (step === 'saveImage') setup.services.loadPack = async () => { controller.abort(); return ok({ ignored: [], warnings: [] }) }
    assertFailure(await setup.run({}, { signal: controller.signal }), 'aborted')
    assert.equal(setup.stored.size, 0, step)
    assert.deepEqual(writesOf(setup.journal), step === 'create' ? ['create'] : [], step)
  }
  for (const step of ['append', 'flush', 'close']) {
    const controller = new AbortController()
    const { run, stored } = makeImport(t, { on: { [step]: () => controller.abort() } })
    assert.equal((await run({}, { signal: controller.signal })).ok, true, step)
    assert.ok(stored.get(SESSION).events.length > 0)
  }
})

test('a cancel between two images stores no further one', async (t) => {
  const png = Buffer.alloc(24)
  Buffer.from('\x89PNG\r\n\x1a\n', 'latin1').copy(png)
  png.writeUInt32BE(1, 16)
  png.writeUInt32BE(1, 20)
  const image = () => ({ type: 'image', mediaType: 'image/png', bytesBase64: png.toString('base64'), omitted: false })
  const change = (model) => { model.entries[0].blocks.push(image(), image()) }
  const controller = new AbortController()
  const cancelled = makeImport(t, { change, config: { 'import.keepImages': true }, on: { saveImage: () => controller.abort() } })
  assertFailure(await cancelled.run({}, { signal: controller.signal }), 'aborted')
  assert.equal(cancelled.journal.filter((name) => name === 'saveImage').length, 1)
  const whole = makeImport(t, { change, config: { 'import.keepImages': true } })
  assert.equal((await whole.run()).ok, true)
  assert.equal(whole.journal.filter((name) => name === 'saveImage').length, 2)
})

test('a storage failure during a cancel is not reported as nothing written', async (t) => {
  const controller = new AbortController()
  const { run } = makeImport(t, { fail: { create: true }, on: { create: () => controller.abort() } })
  assertFailure(await run({}, { signal: controller.signal }), 'persist-failed', SESSION)
})

test('another Session format or a missing service is unsupported-dsh before any write', async (t) => {
  const { run, journal, services, ctx } = makeImport(t)
  const prepare = (id, options) => ({ ...ctx.sessions.prepare(id, options), header: { version: 5 } })
  assertFailure(await importSession(ctx, { ...services, sessions: { prepare } }, { ref: REF }), 'unsupported-dsh')
  for (const name of ['persistence', 'sessions', 'workspaces']) {
    assertFailure(await importSession(ctx, { ...services, [name]: undefined }, { ref: REF }), 'unsupported-dsh')
    assertFailure(await importSession(ctx, { ...services, [name]: {} }, { ref: REF }), 'unsupported-dsh')
  }
  assert.deepEqual(writesOf(journal), [])
  assert.equal((await run()).ok, true)
})

test('an invalid transcript id reaches no DSH call', async (t) => {
  const { run, journal } = makeImport(t)
  for (const transcriptId of ['../x', ID.toUpperCase(), `${ID}\0`, `${ID}-2`, '', null, undefined, {}]) {
    assertFailure(await run({ ref: { folderKey: '-work-app', transcriptId } }), 'invalid-transcript-id')
  }
  assertFailure(await run({ ref: undefined }), 'invalid-transcript-id')
  assert.deepEqual(journal, [])
})

test('the log holds the code of a failure and nothing else', async (t) => {
  const { run, ctx } = makeImport(t, { fail: { create: true } })
  const lines = []
  ctx.logger.warn = (line) => lines.push(line)
  await run()
  assert.deepEqual(lines, ['claude-sessions: import ended with persist-failed'])
})

test('an import writes no file in the store, the user folder or the project', async (t) => {
  const { run, tree } = makeImport(t)
  const list = () => readdirSync(tree.root, { recursive: true }).sort()
  const before = list()
  assert.equal((await run()).ok, true)
  assert.deepEqual(list(), before)
})

test('warnings of the model, the pack and the seed are joined by code', async (t) => {
  const { run } = makeImport(t, {
    change: (model) => {
      model.source.stable = false
      model.context.interruptedTail = true
      model.diagnostics.warnings = [{ code: 'meta-dropped', count: 2 }]
    },
    services: { loadPack: async () => ok({ ignored: [], warnings: [{ code: 'meta-dropped', count: 1 }, { code: 'pack-files', count: 1 }] }) },
  })
  const { value } = await run()
  assert.deepEqual(value.warnings, [
    { code: 'meta-dropped', count: 3 }, { code: 'pack-files', count: 1 }, { code: 'unstable-source', count: 1 }, { code: 'interrupted-tail', count: 1 },
  ])
  assert.match(value.continuation, /still changing when read\.$/)
})

test('project rules follow the request, unless the configuration switches them off', async (t) => {
  for (const [request, config, rules] of [[{}, {}, 'on'], [{ rules: 'off' }, {}, 'off'], [{}, { 'policy.enforceProjectRules': false }, 'off'], [{ rules: 'on' }, { 'policy.enforceProjectRules': false }, 'off'], [{ rules: 'OFF' }, {}, 'on']]) {
    const { run, recorded } = makeImport(t, { config })
    assert.equal((await run(request)).ok, true)
    assert.equal(recorded[0].rules, rules)
  }
})

test('the continuation text holds ids and counts, and survives any time in a marker', () => {
  const { marker } = seedOf(simpleModel('/work/app')).stats
  const text = continuationText(marker, SESSION, 1700000000000)
  assert.equal(text, `Continued Claude Code session ${ID.slice(0, 8)} in DSH Session ${SESSION} on 2027-01-15. Transcript ${marker.bytes} bytes, last activity 2023-11-14; 4 entries imported (whole); 0 dropped; transcript stable.`)
  assert.match(continuationText({ ...marker, importedAtMs: Number.MAX_SAFE_INTEGER }, SESSION), /on unknown\. .*last activity unknown;/)
})

test('a Workspace whose directory vanished after the write is an attach failure', async (t) => {
  const setup = makeImport(t, { on: { close: () => rmSync(setup.tree.project, { recursive: true }) } })
  setup.services.workspaces.create = async (path) => { if (!existsSync(path)) throw new Error(SENTINEL); return {} }
  assertFailure(await setup.run(), 'attach-failed', SESSION)
})
