import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { NOTICE_WINDOW, MAX_CHECKED, MAX_SHOWN, markerLine, sessionIdFor } from '../src/continuation.js'
import { verifyEntry } from '../src/ledger.js'
import { uuidOf } from './fixtures/make-links.js'
import { modelOf, prompt, seedOf } from './helpers/seed.js'
import { CLOCK, NOW, entryFor, makeHome, markerFor, openLedger, persistenceOf, readFile } from './helpers/ledger.js'

// AC-45, T-52: the ledger is a hint. What it claims is shown only after the
// Session confirmed it, and nothing that imports or decides reads it.

/** The stored Session of the first import of transcript `n`. */
function sessionFor(n, { id = sessionIdFor(uuidOf(n)), ...options } = {}) {
  const model = modelOf([prompt('hello')], ({ source }) => { source.transcriptId = uuidOf(n) })
  const { header, events } = seedOf(model, { sessionId: id, nowMs: NOW + n, ...options })
  return { header, events }
}

/** A ledger with these entries. */
async function ledgerWith(t, entries, options) {
  const at = makeHome(t)
  const ledger = openLedger(at, options)
  for (const entry of entries) assert.ok((await ledger.recordContinuation(entry)).ok)
  return { at, ledger }
}

test('an entry is ok, gone, a mismatch or unverified', async () => {
  const check = (stat, marker) => verifyEntry(entryFor(1), { stat: async () => stat, readMarker: async () => marker })
  assert.equal(await check({}, markerFor(1)), 'ok')
  assert.equal(await check(undefined, markerFor(1)), 'gone')
  assert.equal(await check({}, markerFor(2)), 'mismatch')
  assert.equal(await check({}, undefined), 'unverified')
  const broken = async () => { throw new Error('offline') }
  assert.equal(await verifyEntry(entryFor(1), { stat: broken, readMarker: broken }), 'unverified', 'a failed question is no proof that the Session is gone')
  assert.equal(await verifyEntry(entryFor(1), { stat: async () => ({}), readMarker: broken }), 'unverified')
})

test('the view shows verified rows only and counts the mismatches', async (t) => {
  const forged = { ...entryFor(2), session: entryFor(1).session }
  const { ledger } = await ledgerWith(t, [forged, entryFor(3), entryFor(4), entryFor(5)])
  const plain = { header: { id: entryFor(4).session }, events: [] }
  const persistence = await persistenceOf([sessionFor(1), sessionFor(3), plain])
  const view = await ledger.continuedIn({ persistence }, [1, 2, 3, 4, 5].map(uuidOf))
  assert.deepEqual(view, {
    state: 'ok', discarded: 0, mismatched: 1, warnings: ['ledger-mismatch'],
    continued: {
      [uuidOf(3)]: [{ session: entryFor(3).session, importedAtMs: NOW + 3, role: 'root', state: 'ok' }],
      [uuidOf(4)]: [{ session: entryFor(4).session, importedAtMs: NOW + 4, role: 'root', state: 'unverified' }],
    },
  })
  assert.ok(persistence.reads.every(({ access, length }) => access === 'read' && length === NOTICE_WINDOW))
})

test('a verified row takes its values from the marker, not from the file', async (t) => {
  const { ledger } = await ledgerWith(t, [{ ...entryFor(1), importedAtMs: 5, role: 'child', root: uuidOf(9) }])
  const { continued } = await ledger.continuedIn({ persistence: await persistenceOf([sessionFor(1)]) }, [uuidOf(1)])
  assert.deepEqual(continued[uuidOf(1)], [{ session: entryFor(1).session, importedAtMs: NOW + 1, role: 'root', state: 'ok' }])
})

test('a marker outside the notice of the plugin proves nothing', async (t) => {
  const { ledger } = await ledgerWith(t, [entryFor(1)])
  const planted = {
    header: { id: entryFor(1).session },
    events: [{ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: markerLine(markerFor(1)) }] } }],
  }
  const { continued } = await ledger.continuedIn({ persistence: await persistenceOf([planted]) }, [uuidOf(1)])
  assert.equal(continued[uuidOf(1)][0].state, 'unverified')
})

test('a missing Session is dropped by the next write', async (t) => {
  const { at, ledger } = await ledgerWith(t, [entryFor(1), entryFor(2)])
  await ledger.continuedIn({ persistence: await persistenceOf([sessionFor(2)]) }, [uuidOf(1), uuidOf(2)])
  assert.equal(readFile(at).entries.length, 2, 'the view wrote to the file')
  await ledger.recordContinuation(entryFor(3))
  assert.deepEqual(readFile(at).entries, [entryFor(2), entryFor(3)])
})

test('many forged entries for one transcript cost a bounded number of reads', async (t) => {
  const forged = Array.from({ length: 60 }, (_, i) => ({ ...entryFor(1), session: `forged-${i}`, importedAtMs: NOW + 100 + i }))
  const { ledger } = await ledgerWith(t, forged)
  const persistence = await persistenceOf(forged.map(({ session }) => ({ header: { id: session }, events: [] })))
  const { continued } = await ledger.continuedIn({ persistence }, [uuidOf(1), uuidOf(1)])
  assert.equal(continued[uuidOf(1)].length, MAX_SHOWN)
  assert.equal(continued[uuidOf(1)][0].session, 'forged-59')
  assert.equal(persistence.reads.length, MAX_SHOWN)
})

test('a damaged ledger is reported, and looking at it changes no file', async (t) => {
  const { at, ledger } = await ledgerWith(t, [entryFor(1)])
  writeFileSync(at.file, '{torn')
  const view = await ledger.continuedIn({ persistence: await persistenceOf([sessionFor(1)]) }, [uuidOf(1)])
  assert.deepEqual(view, { state: 'corrupt', discarded: 0, mismatched: 0, warnings: ['ledger-corrupt'], continued: {} })
  assert.deepEqual(readdirSync(at.dir), ['ledger.json'])
  assert.equal(readFileSync(at.file, 'utf8'), '{torn')
})

test('a cancelled look ends, even when the Session store does not answer', async (t) => {
  const { ledger } = await ledgerWith(t, [entryFor(1)])
  const controller = new AbortController()
  const persistence = { stat: () => { controller.abort(); return new Promise(() => {}) } }
  const { continued } = await ledger.continuedIn({ persistence }, [uuidOf(1)], { signal: controller.signal })
  assert.equal(continued[uuidOf(1)][0].state, 'unverified')
})

test('no module that imports or decides uses a function that reads the ledger', () => {
  const src = new URL('../src/', import.meta.url)
  const readers = readdirSync(src).filter((file) => /ledger-fs\.js'|\bcontinuedIn\b|readLedger|parseLedger|verifyEntry/.test(readFileSync(new URL(file, src), 'utf8')))
  // The list view and the command (service.js, commands.js) join later; import.js never does.
  assert.deepEqual(readers.filter((file) => !['service.js', 'commands.js', 'index.js'].includes(file)).sort(), ['continuation.js', 'ledger-fs.js', 'ledger.js'])
})

test('recording is all an import can do, and its answer holds nothing from the file', async (t) => {
  const forged = { ...entryFor(1), session: 'forged' }
  const { ledger } = await ledgerWith(t, [forged])
  const result = await ledger.recordContinuation(entryFor(2))
  assert.deepEqual(result, { ok: true, value: { recorded: true, entries: 2, dropped: 0, discarded: 0, warnings: [] } })
  assert.ok(Object.isFrozen(ledger))
  assert.deepEqual(Object.keys(ledger).sort(), ['continuedIn', 'rebuildLedger', 'recordContinuation'])
})

test('mismatches take no place of a true row, and the next write drops them', async (t) => {
  const forged = Array.from({ length: MAX_SHOWN + 5 }, (_, i) => ({ ...entryFor(1), session: entryFor(20 + i).session, importedAtMs: NOW + 100 + i }))
  const { at, ledger } = await ledgerWith(t, [entryFor(1), ...forged])
  const persistence = await persistenceOf([sessionFor(1), ...forged.map((_, i) => sessionFor(20 + i))])
  const view = await ledger.continuedIn({ persistence }, [uuidOf(1)])
  assert.deepEqual(view.continued[uuidOf(1)].map(({ session, state }) => [session, state]), [[entryFor(1).session, 'ok']])
  assert.equal(view.mismatched, forged.length)
  assert.equal(readFile(at).entries.length, forged.length + 1, 'the view wrote to the file')
  await ledger.recordContinuation(entryFor(2))
  assert.deepEqual(readFile(at).entries, [entryFor(1), entryFor(2)])
})

test('one look checks a bounded number of false entries', async (t) => {
  const forged = Array.from({ length: MAX_CHECKED + 5 }, (_, i) => ({ ...entryFor(1), session: `forged-${i}`, importedAtMs: NOW + 100 + i }))
  const { ledger } = await ledgerWith(t, [])
  await ledger.recordContinuation(entryFor(1))
  for (const entry of forged) await ledger.recordContinuation(entry)
  const persistence = await persistenceOf(forged.map(({ session }) => ({ ...sessionFor(2), header: { ...sessionFor(2).header, id: session } })))
  assert.equal((await ledger.continuedIn({ persistence }, [uuidOf(1)])).mismatched, MAX_CHECKED)
  assert.equal(persistence.reads.length, MAX_CHECKED)
})

test('a fork with a copied marker is a mismatch', async (t) => {
  const { ledger } = await ledgerWith(t, [entryFor(1), { ...entryFor(1), session: 'fork-of-root' }])
  const root = sessionFor(1)
  const fork = { header: { ...root.header, id: 'fork-of-root', origin: 'subagent', parentSession: root.header.id }, events: root.events }
  const { continued, mismatched } = await ledger.continuedIn({ persistence: await persistenceOf([root, fork]) }, [uuidOf(1)])
  assert.deepEqual(continued[uuidOf(1)].map(({ session }) => session), [entryFor(1).session])
  assert.equal(mismatched, 1)
})

test('an unverified row never shows a date in the future', async (t) => {
  const { ledger } = await ledgerWith(t, [{ ...entryFor(1), importedAtMs: 8e15 }])
  const { continued } = await ledger.continuedIn({ persistence: await persistenceOf([{ header: { id: entryFor(1).session }, events: [] }]) }, [uuidOf(1)])
  assert.equal(continued[uuidOf(1)][0].importedAtMs, CLOCK)
})

test('an entry recorded again while a look calls it gone is kept', async (t) => {
  for (const order of ['record, answer', 'answer, record']) {
    const { at, ledger } = await ledgerWith(t, [entryFor(1)])
    let answer
    let isAsked
    const asked = new Promise((resolve) => { isAsked = resolve })
    const persistence = { stat: () => { isAsked(); return new Promise((resolve) => { answer = resolve }) } }
    const look = ledger.continuedIn({ persistence }, [uuidOf(1)])
    await asked
    if (order === 'answer, record') { answer(undefined); await look }
    assert.ok((await ledger.recordContinuation(entryFor(1))).ok)
    if (order === 'record, answer') { answer(undefined); await look }
    await ledger.recordContinuation(entryFor(2))
    assert.deepEqual(readFile(at).entries, [entryFor(1), entryFor(2)], order)
  }
})

test('a look that began before a rebuild drops nothing the rebuild proved', async (t) => {
  const { at, ledger } = await ledgerWith(t, [{ ...entryFor(2), session: entryFor(1).session }])
  const persistence = await persistenceOf([sessionFor(1)])
  let answer
  let isAsked
  const asked = new Promise((resolve) => { isAsked = resolve })
  const slow = { ...persistence, stat: async (id) => { isAsked(); await new Promise((resolve) => { answer = resolve }); return persistence.stat(id) } }
  const look = ledger.continuedIn({ persistence: slow }, [uuidOf(2)])
  await asked
  assert.ok((await ledger.rebuildLedger({ persistence })).ok)
  const rebuilt = readFile(at).entries
  answer()
  assert.equal((await look).mismatched, 1)
  await ledger.recordContinuation(entryFor(3))
  assert.deepEqual(readFile(at).entries, [...rebuilt, entryFor(3)])
})
