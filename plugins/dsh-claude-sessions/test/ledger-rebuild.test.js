import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { NOTICE_WINDOW, MAX_REBUILD_HEADERS, sessionIdFor } from '../src/continuation.js'
import { ledgerEntryOf } from '../src/ledger.js'
import { localOf, uuidOf } from './fixtures/make-links.js'
import { modelOf, prompt, seedOf } from './helpers/seed.js'
import { NOW, entryFor, makeHome, openLedger, persistenceOf, readFile, spyFs } from './helpers/ledger.js'

// AC-46, T-53: the file holds the closed schema and nothing else, and the markers
// of the stored Sessions give the same entries again, children included.

const SENTINEL = 'sentinel-7f3a'

/** An imported Session of transcript `n`, full of sentinel text, and its entry. */
function imported(n, { id = sessionIdFor(uuidOf(n)), header: extra = {}, ...options } = {}) {
  const model = modelOf([prompt(`${SENTINEL} text`)], (draft) => {
    draft.source.transcriptId = uuidOf(n)
    draft.identity.title = `${SENTINEL} title`
  })
  const linked = { [localOf(8)]: { name: SENTINEL, uuid: uuidOf(8), folderKey: SENTINEL, bytes: 1, head: 'a'.repeat(32), cwd: `/work/${SENTINEL}`, role: 'child' } }
  const { header, events, stats } = seedOf(model, { sessionId: id, cwdLocal: `/work/${SENTINEL}`, nowMs: NOW + n, linked, ...options })
  return { header: { ...header, createdAt: NOW + n, ...extra }, events, entry: ledgerEntryOf(stats.marker, id) }
}

const child = (n, options = {}) => imported(n, {
  id: `child-session-${n}`, role: 'child', root: uuidOf(1), header: { origin: 'subagent', parentSession: sessionIdFor(uuidOf(1)) }, ...options,
})

const entriesOf = (...sessions) => sessions.map(({ entry }) => entry)

test('rebuilding from the Sessions gives the recorded entries, children included', async (t) => {
  const at = makeHome(t)
  const ledger = openLedger(at)
  const sessions = [imported(1), imported(2, { rules: 'off' }), child(3), child(4), imported(5, { id: sessionIdFor(uuidOf(5), 2) })]
  for (const { entry } of sessions) assert.ok((await ledger.recordContinuation(entry)).ok)
  const recorded = readFileSync(at.file, 'utf8')
  assert.equal(readFile(at).entries.filter(({ role, root }) => role === 'child' && root === uuidOf(1)).length, 2)

  rmSync(at.file)
  const result = await ledger.rebuildLedger({ persistence: await persistenceOf([...sessions].reverse()) })
  assert.deepEqual(result, { ok: true, value: { entries: 5, dropped: 0, discarded: 0, warnings: [], skipped: 0, truncated: false } })
  assert.equal(readFileSync(at.file, 'utf8'), recorded)
})

test('the file holds no title, text, path or working directory', async (t) => {
  const at = makeHome(t)
  const ledger = openLedger(at)
  const session = imported(1)
  assert.ok(JSON.stringify(session).includes(SENTINEL))
  await ledger.recordContinuation(session.entry)
  for (const rebuild of [false, true]) {
    if (rebuild) await ledger.rebuildLedger({ persistence: await persistenceOf([session, child(3)]) })
    const text = readFileSync(at.file, 'utf8')
    assert.ok(!text.includes(SENTINEL))
    assert.ok(!text.includes('/'))
    assert.match(text, /^[\x20-\x7e]+\n$/)
    for (const entry of readFile(at).entries) {
      assert.deepEqual(Object.keys(entry), ['transcript', 'session', 'importedAtMs', 'role', 'root', 'counts', 'rules'])
    }
  }
})

test('Sessions without a marker are skipped and counted; others are not opened', async (t) => {
  const at = makeHome(t)
  const persistence = await persistenceOf([
    imported(1),
    { header: { id: sessionIdFor(uuidOf(2)), createdAt: 1 }, events: [] },
    { header: { id: 'subagent-1', origin: 'subagent', createdAt: 2 }, events: [{ type: 'turn/start', data: {} }] },
    { header: { id: 'ordinary', createdAt: 3 }, events: [] },
  ])
  const { value } = await openLedger(at).rebuildLedger({ persistence })
  assert.deepEqual([value.entries, value.skipped], [1, 2])
  assert.ok(!persistence.reads.some(({ id }) => id === 'ordinary'))
  assert.ok(persistence.reads.every(({ access, offset, length }) => access === 'read' && offset === 0 && length === NOTICE_WINDOW))
})

test('a copied marker makes no entry', async (t) => {
  const at = makeHome(t)
  const root = imported(1)
  const restored = child(3)
  const fork = (source, id, parentSession) => ({ header: { ...source.header, id, parentSession, origin: 'subagent' }, events: source.events })
  const persistence = await persistenceOf([
    root, restored,
    fork(root, 'fork-of-root', root.header.id),
    fork(restored, 'fork-of-child', restored.header.id),
    fork(restored, 'fork-of-fork', 'fork-of-child'),
    // A root marker under the id of another transcript, and a child marker outside a subagent.
    { header: { ...root.header, id: sessionIdFor(uuidOf(6)) }, events: root.events },
    { header: { id: sessionIdFor(uuidOf(3)), createdAt: 1 }, events: restored.events },
  ])
  const { value } = await openLedger(at).rebuildLedger({ persistence })
  assert.deepEqual(readFile(at).entries, entriesOf(root, restored))
  assert.equal(value.skipped, 5)
})

test('rebuild opens no transcript and reads only the ledger', async (t) => {
  const at = makeHome(t)
  const spy = spyFs()
  await openLedger(at, { backend: spy.fs }).rebuildLedger({ persistence: await persistenceOf([imported(1)]) })
  assert.ok(spy.named('open').length > 0)
  assert.ok(spy.named('open', 'readFile', 'readdir', 'opendir').every(({ args }) => args[0].startsWith(at.dir)))
})

test('rebuild repairs a corrupt file and keeps it aside', async (t) => {
  const at = makeHome(t)
  const ledger = openLedger(at)
  await ledger.recordContinuation(entryFor(9))
  writeFileSync(at.file, '{torn')
  const { value } = await ledger.rebuildLedger({ persistence: await persistenceOf([imported(1)]) })
  assert.deepEqual(value.warnings, ['ledger-corrupt'])
  assert.deepEqual(readFile(at).entries, entriesOf(imported(1)))
  assert.equal(readFileSync(`${at.file}.corrupt`, 'utf8'), '{torn')
})

test('rebuild drops what no Session proves', async (t) => {
  const at = makeHome(t)
  const ledger = openLedger(at)
  await ledger.recordContinuation({ ...entryFor(7), session: 'forged' })
  await ledger.rebuildLedger({ persistence: await persistenceOf([imported(1)]) })
  assert.deepEqual(readFile(at).entries, entriesOf(imported(1)))
})

test('a second rebuild is busy, and a record during one is kept', async (t) => {
  const at = makeHome(t)
  const ledger = openLedger(at)
  const persistence = await persistenceOf([imported(1)])
  let release
  const listed = new Promise((resolve) => { release = resolve })
  const slow = { ...persistence, list: async () => { const answer = await persistence.list(); await listed; return answer } }
  const first = ledger.rebuildLedger({ persistence: slow })
  assert.equal((await ledger.rebuildLedger({ persistence })).code, 'busy')
  assert.ok((await ledger.recordContinuation(entryFor(2))).ok, 'a record waited for the scan')
  release()
  assert.equal((await first).value.entries, 2)
  assert.deepEqual(readFile(at).entries.map(({ transcript }) => transcript), [uuidOf(1), uuidOf(2)])
  assert.ok((await ledger.rebuildLedger({ persistence })).ok, 'the first rebuild did not let go')
})

test('the time limit keeps the newest Sessions and says so', async (t) => {
  const at = makeHome(t)
  const limit = new AbortController()
  const asked = []
  const ledger = openLedger(at, { config: { 'ledger.rebuildTimeMs': 1234 }, deadline: (ms) => { asked.push(ms); return limit.signal } })
  const persistence = await persistenceOf([imported(1), imported(2), imported(3)])
  const { open } = persistence
  // The second read never answers; only the time limit ends it.
  persistence.open = (id, access) => (id === sessionIdFor(uuidOf(2)) ? (limit.abort(), new Promise(() => {})) : open(id, access))
  const { value } = await ledger.rebuildLedger({ persistence })
  assert.deepEqual([value.entries, value.truncated], [1, true])
  assert.deepEqual(readFile(at).entries, entriesOf(imported(3)))
  assert.deepEqual(asked, [1234])
})

test('the time limit keeps the entries of Sessions it did not reach', async (t) => {
  const at = makeHome(t)
  const limit = new AbortController()
  const ledger = openLedger(at, { deadline: () => limit.signal })
  const sessions = [imported(1), imported(2), imported(3)]
  for (const entry of [...entriesOf(...sessions), entryFor(7), { ...entryFor(3), session: 'forged' }]) await ledger.recordContinuation(entry)
  const persistence = await persistenceOf(sessions)
  const { open } = persistence
  persistence.open = (id, access) => (id === sessionIdFor(uuidOf(2)) ? (limit.abort(), new Promise(() => {})) : open(id, access))
  const { value } = await ledger.rebuildLedger({ persistence })
  assert.deepEqual([value.entries, value.truncated], [3, true])
  assert.deepEqual(readFile(at).entries, entriesOf(...sessions), 'an entry without a Session stayed, or one of a Session was lost')
})

test('a limit before the first Session leaves no empty file', async (t) => {
  const at = makeHome(t)
  const limit = new AbortController()
  const ledger = openLedger(at, { deadline: () => limit.signal })
  await ledger.recordContinuation(entryFor(1))
  const persistence = await persistenceOf([imported(1)])
  persistence.open = () => { limit.abort(); return new Promise(() => {}) }
  assert.equal((await ledger.rebuildLedger({ persistence })).value.truncated, true)
  assert.deepEqual(readFile(at).entries, [entryFor(1)])
})

test('a list that fails or never answers leaves the file as it was', async (t) => {
  const at = makeHome(t)
  const limit = new AbortController()
  const ledger = openLedger(at, { deadline: () => limit.signal })
  await ledger.recordContinuation(entryFor(1))
  assert.equal((await ledger.rebuildLedger({ persistence: { list: async () => { throw new Error('offline') } } })).code, 'ledger-write-failed')
  assert.equal((await ledger.rebuildLedger({ persistence: undefined })).code, 'ledger-write-failed')
  assert.equal((await ledger.rebuildLedger({ persistence: { list: () => { limit.abort(); return new Promise(() => {}) } } })).code, 'ledger-write-failed')
  assert.deepEqual(readFile(at).entries, [entryFor(1)])
})

test('a cancelled rebuild writes nothing', async (t) => {
  const at = makeHome(t)
  const ledger = openLedger(at)
  const controller = new AbortController()
  const persistence = await persistenceOf([imported(1), imported(2)])
  const { open } = persistence
  persistence.open = (...args) => { controller.abort(); return open(...args) }
  assert.equal((await ledger.rebuildLedger({ persistence }, { signal: controller.signal })).code, 'aborted')
  assert.ok(!existsSync(at.file))
})

test('one unreadable Session does not stop the rebuild', async (t) => {
  const at = makeHome(t)
  const persistence = await persistenceOf([imported(1), imported(2)])
  const { open } = persistence
  persistence.open = async (id, access) => {
    if (id === sessionIdFor(uuidOf(2))) throw new Error('unsupported format')
    return open(id, access)
  }
  const { value } = await openLedger(at).rebuildLedger({ persistence })
  assert.deepEqual([value.entries, value.skipped, value.truncated], [1, 1, false])
})

test('the header cap bounds the reads', async (t) => {
  const at = makeHome(t)
  const headers = Array.from({ length: MAX_REBUILD_HEADERS + 1 }, (_, i) => ({ header: { id: `claude-${i}`, createdAt: i } }))
  const opened = []
  const persistence = { list: async () => headers, open: async (id) => { opened.push(id); throw new Error('none') } }
  const { value } = await openLedger(at).rebuildLedger({ persistence })
  assert.equal(opened.length, MAX_REBUILD_HEADERS)
  assert.ok(!opened.includes('claude-0'), 'the oldest is the one left out')
  assert.equal(value.truncated, true)
  headers.pop()
  assert.equal((await openLedger(at).rebuildLedger({ persistence })).value.truncated, false)
})
