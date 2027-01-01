import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_IMPORTS, SOURCE_KIND, markerLine } from '../src/continuation.js'
import { uuidOf } from './fixtures/make-links.js'
import { ID, SESSION, makeImport, writesOf } from './helpers/import.js'

// Criteria 5 and 11, AC-28: a transcript has one Session unless the user asks
// for another, and an id that DSH knows anywhere is never used again.

/** Put a Session into the fake store as if another process had written it. */
function plant(setup, id, { cwd = setup.tree.project, notice } = {}) {
  const events = notice === undefined ? [] : [{
    type: 'user/message', seq: 0, time: 1, surfaceOp: 'append',
    data: { id: 'm-1', role: 'user', content: [{ type: 'text', text: notice }], source: { kind: SOURCE_KIND, form: 'notice', summary: 's' } },
  }]
  const entry = { header: { version: 4, id, createdAt: 1, cwd, isSeeded: false }, events, writeOwner: false }
  setup.stored.set(id, entry)
  return entry
}

test('a second import writes nothing and names the first Session', async (t) => {
  const { run, journal, stored, recorded } = makeImport(t)
  const first = await run()
  const before = structuredClone(stored.get(SESSION))
  journal.length = 0
  const second = await run()
  assert.deepEqual(journal, ['stat', 'open', 'read', 'close'], 'the model was read or something was written')
  assert.deepEqual(stored.get(SESSION), before)
  assert.equal(stored.size, 1)
  assert.equal(recorded.length, 1)
  assert.deepEqual({ ...second.value, continuation: '' }, {
    sessionId: SESSION, workspacePath: first.value.workspacePath, title: null, counts: { entries: 4, dropped: 0 }, warnings: [],
    continuation: '', alreadyImported: true, verified: true,
  })
  assert.match(second.value.continuation, /last activity unknown/)
})

test('a repeated import takes the ids -2 to -9 and then answers id-collision', async (t) => {
  const { run, stored } = makeImport(t)
  const ids = []
  for (let n = 1; n <= MAX_IMPORTS; n++) ids.push((await run({ reimport: true })).value.sessionId)
  assert.deepEqual(ids, [SESSION, ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${SESSION}-${n}`)])
  const before = structuredClone(stored)
  const result = await run({ reimport: true })
  assert.deepEqual([result.code, stored.size], ['id-collision', 9])
  assert.deepEqual(stored, before)
})

test('a repeated import takes the first free id and only an explicit true asks for one', async (t) => {
  const setup = makeImport(t)
  for (const n of ['', '-2', '-4']) plant(setup, `${SESSION}${n}`)
  assert.equal((await setup.run({ reimport: true })).value.sessionId, `${SESSION}-3`)
  assert.equal((await setup.run({ reimport: 'yes' })).value.alreadyImported, true)
})

test('an id in another project directory blocks the import as well', async (t) => {
  // `stat` answers for the whole store, whatever directory the Session is in.
  const setup = makeImport(t)
  const other = plant(setup, SESSION, { cwd: '/elsewhere/project' })
  const result = await setup.run()
  assert.deepEqual([result.value.alreadyImported, result.value.verified], [true, false])
  assert.deepEqual(writesOf(setup.journal), [])
  assert.equal(setup.stored.get(SESSION), other)
})

test('a Session without its own marker is reported as unverified and left alone', async (t) => {
  const marker = { v: 1, transcript: ID, importedAtMs: 1, schema: '1.1', mode: 'whole', entries: 1, dropped: 0, bytes: 1, stable: true, rules: 'on', role: 'root', root: null }
  const cases = [
    ['no notice', undefined],
    ['a damaged marker', 'Header.\nclaude-sessions-marker: {'],
    ['the marker of another transcript', `Header.\n${markerLine({ ...marker, transcript: uuidOf(3) })}`],
    ['the marker of a child', `Header.\n${markerLine({ ...marker, role: 'child', root: uuidOf(3) })}`],
  ]
  for (const [name, notice] of cases) {
    const setup = makeImport(t)
    plant(setup, SESSION, { notice })
    const { value } = await setup.run()
    assert.deepEqual([value.alreadyImported, value.verified, value.workspacePath, value.continuation, value.counts], [true, false, null, '', {}], name)
    assert.deepEqual(writesOf(setup.journal), [], name)
  }
  const setup = makeImport(t)
  plant(setup, SESSION, { notice: `Header.\n${markerLine(marker)}` })
  assert.equal((await setup.run()).value.verified, true, 'the control case')
})

test('a Session that cannot be read back is still never written again', async (t) => {
  for (const step of ['open', 'read', 'close']) {
    const setup = makeImport(t)
    await setup.run()
    setup.failures[step] = true
    setup.journal.length = 0
    const { value } = await setup.run()
    assert.deepEqual([value.alreadyImported, value.verified, value.workspacePath], [true, false, setup.tree.project], step)
    assert.deepEqual(writesOf(setup.journal), [], step)
  }
})
