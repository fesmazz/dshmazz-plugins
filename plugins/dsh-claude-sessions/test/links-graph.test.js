import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildGraph, graphLines, linkReport, rootKey, MAX_ASSERTED, MAX_HEAD_PROBES } from '../src/links.js'
import { getCode } from '../src/codes.js'
import { child, fakeReader, localOf, openSet, related, reminderFor, reminderLink, rootModel, transcript, uuidOf } from './fixtures/make-links.js'
import './helpers/umask.js'

// Linked-sessions criterion 2: chains, ambiguity, unresolved links, relations,
// limits and order, over a fake reader.

const A = localOf(1)
const B = localOf(2)
const [U1, U2, U3] = [uuidOf(1), uuidOf(2), uuidOf(3)]

const build = (model, files, { reader, ...options } = {}) => buildGraph(rootModel(model), { ...fakeReader(files, reader), ...options })
const nodeOf = (graph, key) => graph.nodes.find((node) => node.key === key)
const outcome = (node) => [node.status, node.activeId, node.reason]
const kinds = (graph) => graph.edges.map(({ from, to, kind, count }) => [from, to, kind, count])
const AMBIGUOUS = ['ambiguous', null, 'ambiguous-link']

test('a node has the shape of the contract', async () => {
  const graph = await build({ links: [reminderLink(A, U1)] }, [{ uuid: U1, claims: [A], first: 1, last: 2.5, title: 'T', cwd: '/w' }])
  assert.deepEqual(graph, {
    root: { transcriptId: uuidOf(0), localId: null },
    nodes: [{
      key: A, localId: A, claudeIds: [U1], activeId: U1, folderKey: 'root-folder', status: 'resolved', reason: null, nameHint: null,
      cwdRecorded: '/w', title: 'T', lastAtMs: 2, evidence: ['reminder', 'side-notes'], hasTranscript: true,
    }],
    edges: [],
    stats: { linkedIds: 1, resolved: 1, ambiguous: 0, unresolved: 0 },
    limits: { truncated: false, reason: null },
  })
})

test('a resumed session is one chain and its newest transcript is active', async () => {
  const files = [{ uuid: U1, claims: [A], first: 30, last: 40 }, { uuid: U2, claims: [A], first: 10, last: 20 }]
  const graph = await build({ links: [reminderLink(A)] }, files)
  assert.deepEqual(outcome(graph.nodes[0]), ['resolved', U1, null])
  assert.deepEqual(graph.nodes[0].claudeIds, [U2, U1])
  assert.deepEqual(kinds(graph), [[A, A, 'resumed', 1]])
})

test('a parent that asserts an older transcript makes the chain ambiguous', async () => {
  const files = [{ uuid: U1, claims: [A], first: 10, last: 20 }, { uuid: U2, claims: [A], first: 30, last: 40 }]
  const older = await build({ links: [reminderLink(A, U1)] }, files)
  assert.deepEqual(outcome(older.nodes[0]), AMBIGUOUS)
  assert.deepEqual([older.nodes[0].claudeIds, older.nodes[0].folderKey, older.nodes[0].hasTranscript], [[U1, U2], null, true])
  assert.deepEqual(outcome((await build({ links: [reminderLink(A, U2)] }, files)).nodes[0]), ['resolved', U2, null])
})

test('claims with overlapping or unknown activity are ambiguous', async () => {
  for (const [last, first] of [[31, 30], [null, 30], [20, null]]) {
    const graph = await build({ links: [reminderLink(A)] }, [{ uuid: U1, claims: [A], first: 10, last }, { uuid: U2, claims: [A], first, last: 40 }])
    assert.deepEqual(outcome(graph.nodes[0]), AMBIGUOUS, `${last} ${first}`)
  }
})

test('two parents that assert different uuids are ambiguous, also when one is missing', async () => {
  const links = [reminderLink(A, U1), reminderLink(A, U2)]
  assert.deepEqual(outcome((await build({ links }, [{ uuid: U1, first: 1 }, { uuid: U2, first: 5 }])).nodes[0]), AMBIGUOUS)
  const missing = (await build({ links }, [{ uuid: U2, first: 5 }])).nodes[0]
  assert.deepEqual([outcome(missing), missing.claudeIds], [AMBIGUOUS, [U1, U2]])
})

test('a transcript that names itself otherwise contradicts the parent', async () => {
  const graph = await build({ links: [reminderLink(A, U1)] }, [{ uuid: U1, claims: [B] }])
  assert.deepEqual(outcome(graph.nodes[0]), AMBIGUOUS)
})

test('one transcript for two ids, in two folders, or flagged by the reader is ambiguous', async () => {
  const shared = await build({ links: [reminderLink(A, U1), reminderLink(B, U1)] }, [{ uuid: U1 }])
  assert.deepEqual(shared.nodes.map(outcome), [AMBIGUOUS, AMBIGUOUS])
  assert.equal(shared.stats.ambiguous, 2)
  const copies = [{ uuid: U1, claims: [A], first: 1, last: 2 }, { uuid: U1, claims: [A], first: 1, last: 2, folderKey: 'other' }]
  assert.deepEqual(outcome((await build({ links: [reminderLink(A)] }, copies)).nodes[0]), AMBIGUOUS)
  assert.deepEqual(outcome((await build({ links: [reminderLink(A, U1, { ambiguous: true })] }, [{ uuid: U1 }])).nodes[0]), AMBIGUOUS)
})

test('a list of claims that the index cut may miss the newest one', async () => {
  const files = Array.from({ length: 16 }, (_, i) => ({ uuid: uuidOf(i + 1), claims: [A], first: i * 10, last: i * 10 + 1 }))
  const model = { links: [reminderLink(A)] }
  assert.deepEqual(outcome((await build(model, files, { reader: { notes: ['related-cap'] } })).nodes[0]), AMBIGUOUS)
  assert.equal((await build(model, files)).nodes[0].status, 'resolved')
})

test('an unresolved link says why', async () => {
  const graph = await build({ links: [reminderLink(A), reminderLink(B, U1)] }, [])
  assert.deepEqual(outcome(nodeOf(graph, A)), ['unresolved', null, 'registry-only'])
  assert.deepEqual(outcome(nodeOf(graph, B)), ['unresolved', null, 'not-in-store'])
  assert.equal(nodeOf(graph, B).hasTranscript, false)
  for (const code of ['registry-only', 'not-in-store', 'ambiguous-link', 'link-node-limit', 'link-depth-limit']) assert.equal(getCode(code)?.owner, 'links')
})

test('a child in the folder of another linked session is found', async () => {
  const files = [{ uuid: U1, folderKey: 'other', claims: [A], first: 1, last: 2 }, { uuid: U2, folderKey: 'other', first: 3 }]
  const graph = await build({ links: [reminderLink(A), reminderLink(B, U2)] }, files)
  assert.deepEqual([nodeOf(graph, B).status, nodeOf(graph, B).folderKey], ['resolved', 'other'])
})

test('an incomplete or failed index is reported and leaves its ids unresolved', async () => {
  const model = { links: [reminderLink(A)] }
  for (const [reader, reason] of [[{ truncated: true, notes: ['probe-limit'] }, 'probe-limit'], [{ indexError: 'aborted' }, 'aborted'], [{ indexError: 'store-missing' }, 'store-missing']]) {
    const graph = await build(model, [], { reader })
    assert.deepEqual([outcome(graph.nodes[0]), graph.limits], [['unresolved', null, reason], { truncated: true, reason }])
  }
  const failed = await build({ links: [reminderLink(A, U1)] }, [{ uuid: U1 }], { reader: { probeError: 'aborted' } })
  assert.deepEqual([outcome(failed.nodes[0]), failed.limits.reason], [['unresolved', null, 'aborted'], 'aborted'])
})

test('the calls of the root give the started and messaged edges', async () => {
  const graph = await build({ calls: [
    ['SendMessage', { to: A, message: 'x' }], ['mcp__ccd_session_mgmt__send_message', { to: A }], ['send_message', { recipient: B }],
    ['mcp__ccd_session__hand_off_to_session', { to: A }], ['SendMessage', { to: 'worker' }], ['Bash', { to: A }], ['SendMessage', null],
    ['mcp__ccd_session__spawn_task', { to: A }],
  ] }, [])
  const root = rootKey(graph)
  assert.deepEqual(kinds(graph).sort(), [[root, A, 'messaged', 2], [root, A, 'started', 1], [root, B, 'messaged', 1]].sort())
  assert.deepEqual(graph.nodes.map((node) => node.evidence), [[], []])
})

test('the line types give uuid nodes that never resolve an id', async () => {
  const links = [reminderLink(A), related('continued-in', U1), related('derived-from', U2), related('derived-from', uuidOf(0))]
  const graph = await build({ links }, [{ uuid: U1, first: 1 }])
  assert.deepEqual(outcome(nodeOf(graph, A)), ['unresolved', null, 'registry-only'])
  assert.deepEqual([nodeOf(graph, `uuid:${U1}`).localId, outcome(nodeOf(graph, `uuid:${U1}`))], [null, ['resolved', U1, null]])
  assert.deepEqual(outcome(nodeOf(graph, `uuid:${U2}`)), ['unresolved', null, 'not-in-store'])
  assert.deepEqual(kinds(graph).map(([, to, kind]) => [to, kind]).sort(), [[`uuid:${U1}`, 'continued-in'], [`uuid:${U2}`, 'derived-from']].sort())
  assert.deepEqual(graph.stats, { linkedIds: 1, resolved: 0, ambiguous: 0, unresolved: 1 })
})

test('parent-reported relates two known sessions and nothing else', async () => {
  const list = JSON.stringify({ sessions: [{ sessionId: B, parentSessionId: A }, { sessionId: localOf(9), parentSessionId: A }, { sessionId: A, startedBy: B }] })
  const links = [reminderLink(A), reminderLink(B)]
  const graph = await build({ links, calls: [['mcp__ccd_session_mgmt__list_sessions', {}, list], ['mcp__ccd_session_mgmt__get_session', {}, list]] }, [])
  assert.deepEqual(kinds(graph), [[A, B, 'parent-reported', 1]])
  assert.equal(graph.nodes.length, 2)
  const elsewhere = await build({ links, calls: [['Bash', {}, list], ['mcp__ccd_session_mgmt__get_session', {}, `${list} cut`]] }, [])
  assert.deepEqual(elsewhere.edges, [])
})

test('links inside a child are followed, and a cycle ends', async () => {
  const files = [
    { uuid: U1, claims: [A], first: 1, last: 2, hints: [reminderLink(B, U2), related('continued-in', uuidOf(0))] },
    { uuid: U2, claims: [B], first: 3, last: 4, hints: [reminderLink(A, U1), reminderLink(B, U2)] },
  ]
  const graph = await build({ links: [reminderLink(A, U1)] }, files)
  assert.deepEqual(graph.nodes.map((node) => [node.key, node.status]), [[A, 'resolved'], [B, 'resolved']])
  assert.deepEqual(kinds(graph), [[A, rootKey(graph), 'continued-in', 1]])
  assert.deepEqual(graph.limits, { truncated: false, reason: null })
})

test('an answer found later can still make a resolved id ambiguous', async () => {
  const files = [{ uuid: U1, first: 1 }, { uuid: U2, first: 2, hints: [reminderLink(A, U3)] }, { uuid: U3, first: 3 }]
  const graph = await build({ links: [reminderLink(A, U1), reminderLink(B, U2)] }, files)
  assert.deepEqual(outcome(nodeOf(graph, A)), AMBIGUOUS)
  assert.equal(nodeOf(graph, B).status, 'resolved')
})

test('maxDepth and maxNodes cut the graph and say so', async () => {
  const chain = Array.from({ length: 5 }, (_, i) => ({ uuid: uuidOf(i + 1), claims: [localOf(i + 1)], first: i, last: i, hints: [reminderLink(localOf(i + 2))] }))
  const model = { links: [reminderLink(A)] }
  const deep = await build(model, chain)
  assert.deepEqual([deep.nodes.length, deep.limits], [3, { truncated: true, reason: 'link-depth-limit' }])
  assert.deepEqual((await build(model, chain, { maxDepth: 6 })).limits, { truncated: false, reason: null })
  assert.equal((await build(model, chain, { maxDepth: 0 })).nodes.length, 0)

  const many = (n) => ({ links: [related('derived-from', U1), ...Array.from({ length: n }, (_, i) => reminderLink(localOf(i + 1)))] })
  const full = await build(many(49), [])
  assert.deepEqual([full.nodes.length, full.limits.truncated], [50, false])
  const over = await build(many(50), [])
  assert.deepEqual([over.stats.linkedIds, over.limits], [50, { truncated: true, reason: 'link-node-limit' }])
  assert.deepEqual(over.edges, [], 'no edge may point to a node that was cut')
})

test('assertions and head probes are capped', async () => {
  const asserting = (n) => ({ links: Array.from({ length: n }, (_, i) => reminderLink(A, uuidOf(i + 1))) })
  assert.equal((await build(asserting(MAX_ASSERTED), [])).nodes[0].claudeIds.length, MAX_ASSERTED)
  const over = await build(asserting(MAX_ASSERTED + 1), [{ uuid: U1 }])
  assert.deepEqual([over.nodes[0].claudeIds.length, over.nodes[0].status], [MAX_ASSERTED, 'ambiguous'])

  const links = Array.from({ length: 40 * MAX_ASSERTED }, (_, i) => reminderLink(localOf(i % 40), uuidOf(i + 1)))
  const reader = fakeReader([])
  const graph = await buildGraph(rootModel({ links }), reader)
  assert.equal(reader.calls.probes.length, MAX_HEAD_PROBES)
  assert.deepEqual(graph.limits, { truncated: true, reason: 'probe-limit' })
  assert.equal(graph.nodes.every((node) => node.status === 'unresolved'), true)
})

test('the related index is read once, and only for linked ids', async () => {
  const none = fakeReader([{ uuid: U1 }])
  await buildGraph(rootModel({ links: [related('continued-in', U1)] }), none)
  assert.equal(none.calls.index, 0)
  const some = fakeReader([])
  await buildGraph(rootModel({ links: [reminderLink(A), reminderLink(B)] }), some)
  assert.equal(some.calls.index, 1)
})

test('the signal reaches both reader functions', async () => {
  const { signal } = new AbortController()
  const reader = fakeReader([{ uuid: U1 }])
  const seen = []
  const spy = (name) => (...args) => { seen.push([name, args.at(-1).signal]); return reader[name](...args) }
  await buildGraph(rootModel({ links: [reminderLink(A, U1)] }), { probeHeads: spy('probeHeads'), relatedIndex: spy('relatedIndex'), signal })
  assert.deepEqual(seen, [['relatedIndex', signal], ['probeHeads', signal]])
})

test('the order does not depend on the order of the evidence', async () => {
  const files = [{ uuid: U1, claims: [A], first: 9, last: 10 }, { uuid: U2, claims: [B], first: 1, last: 2 }]
  const links = [reminderLink(A, U1), reminderLink(localOf(7)), reminderLink(B, U2), related('derived-from', U3)]
  const forward = await build({ links }, files)
  assert.deepEqual(await build({ links: links.toReversed() }, files.toReversed()), forward)
  assert.deepEqual(forward.nodes.slice(0, 2).map((node) => node.key), [B, A])
})

test('names and titles are masked and cleaned, an oversized cwd is dropped', async () => {
  const secret = `sk-${'d'.repeat(32)}`
  const graph = await build({ links: [reminderLink(A, U1, { nameHint: `x\u202E ${secret}` })] }, [{ uuid: U1, claims: [A], first: 1, last: 2, title: `a\nb ${secret}`, cwd: `/${'w'.repeat(5000)}` }])
  const [node] = graph.nodes
  assert.equal(JSON.stringify(graph).includes(secret), false)
  assert.match(node.title, /^a b /)
  assert.equal(node.nameHint.includes('\u202E'), false)
  assert.equal(node.cwdRecorded, null)
})

test('the report lists every link with its status, reason and losses', async () => {
  const [C, D] = [localOf(3), localOf(4)]
  const files = [
    { uuid: U1, claims: [A], first: 0, last: 60_000 }, { uuid: U2, claims: [A], first: 120_000, last: 180_000 },
    { uuid: U3, claims: [B], first: 1, last: 9 }, { uuid: uuidOf(4), claims: [B], first: 5, last: 12 },
  ]
  const links = [reminderLink(A, null, { nameHint: 'api | worker' }), reminderLink(B), reminderLink(C), reminderLink(D, uuidOf(8))]
  const graph = await build({ links, calls: [['SendMessage', { to: A }], ['SendMessage', { to: A }]] }, files)
  const report = linkReport(graph, { sizes: new Map([[A, 3 * 1024 * 1024]]) })
  const lines = report.split('\n')
  assert.equal(lines[0], 'Linked sessions: 4 found, 1 resolved, 1 ambiguous, 2 unresolved.')
  assert.ok(lines.includes(`| ${A} | resolved (resumed, 2 transcripts) | api - worker | ${U2.slice(0, 8)} | 1970-01-01 00:03 UTC | 3.0 MiB |`), report)
  assert.match(linkReport(graph, { sizes: new Map(graph.nodes.map(({ key }) => [key, 2048])) }), /\| 2\.0 KiB \|/, 'a small size is not 0.0 MiB')
  assert.ok(lines.includes(`| ${C} | unresolved: no transcript names it; only the desktop app knows it | unknown | none | unknown | unknown |`))
  assert.ok(lines.includes(`| ${D} | unresolved: its transcript is not in the synced store | unknown | none | unknown | unknown |`))
  assert.ok(lines.includes(`- ${B}: ${U3}, ${uuidOf(4)}`))
  assert.deepEqual(graphLines(graph), [`transcript ${uuidOf(0).slice(0, 8)} messaged ${A} (2 times)`])
  assert.match(report, /Not available without the desktop app:/)
  assert.equal(report.includes('incomplete'), false)
})

test('the report of an empty or cut graph says so', async () => {
  assert.equal(linkReport(await build({}, [])), 'Linked sessions: 0 found, 0 resolved, 0 ambiguous, 0 unresolved.')
  assert.match(linkReport(await build({ links: [reminderLink(A), reminderLink(B)] }, [], { maxNodes: 1 })), /This list is incomplete: the limit of linked sessions was reached\./)
})

test('an incomplete index never resolves an id on its own', async () => {
  const cut = { reader: { truncated: true, notes: ['probe-limit'] } }
  const claimed = [{ uuid: U1, claims: [A], first: 1, last: 2 }]
  const alone = await build({ links: [reminderLink(A)] }, claimed, cut)
  assert.deepEqual([outcome(alone.nodes[0]), alone.nodes[0].claudeIds], [['unresolved', null, 'probe-limit'], [U1]])
  assert.deepEqual(alone.stats, { linkedIds: 1, resolved: 0, ambiguous: 0, unresolved: 1 })
  // The parent's own assertion still stands, and a known conflict stays ambiguous.
  assert.deepEqual(outcome((await build({ links: [reminderLink(A, U1)] }, claimed, cut)).nodes[0]), ['resolved', U1, null])
  const conflict = [...claimed, { uuid: U2, claims: [A], first: 1, last: 3 }]
  assert.deepEqual(outcome((await build({ links: [reminderLink(A)] }, conflict, cut)).nodes[0]), AMBIGUOUS)
})

test('the probe cap of the real reader cannot hide the newest transcript of an id', async () => {
  const root = transcript(uuidOf(0), { mtimeS: 1000 }).prompt('go').call('SendMessage', { to: A, message: 'x' })
  // The older activity has the newer file time, so a cap of one probe sees only that file.
  const files = [root, child(U1, A, { mtimeS: 3000 }), child(U2, A, { startMs: 60_000, mtimeS: 2000 })]
  const graphWith = (config) => openSet(files, ({ store, model }) => buildGraph(model, store), config)
  const cut = await graphWith({ 'limits.maxLinkProbes': 1 })
  assert.deepEqual([outcome(cut.nodes[0]), cut.limits], [['unresolved', null, 'probe-limit'], { truncated: true, reason: 'probe-limit' }])
  assert.match(linkReport(cut), /unresolved: the search stopped at its limit/)
  const whole = await graphWith({})
  assert.deepEqual([outcome(whole.nodes[0]), whole.nodes[0].claudeIds], [['resolved', U2, null], [U1, U2]])
})

test('the real reader gives no links of a linked session, and the report says so', async () => {
  const inner = child(U1, A).reminder(reminderFor(B, U2)).call('SendMessage', { to: B, message: 'x' })
  const files = [transcript(uuidOf(0)).prompt('go').reminder(reminderFor(A, U1)), inner, child(U2, B)]
  const graph = await openSet(files, ({ store, model }) => buildGraph(model, store))
  assert.deepEqual(graph.nodes.map((node) => [node.key, node.status]), [[A, 'resolved']])
  assert.deepEqual(graph.limits, { truncated: false, reason: null })
  assert.ok(linkReport(graph).includes('- Links inside a linked session are not followed: only the sessions that this transcript names are listed.'))
})

test('a reminder adds no edge and a started session without an id adds no node', async () => {
  const graph = await build({ links: [reminderLink(A)], calls: [['mcp__ccd_session__start_session', { title: 't', prompt: 'p' }]] }, [])
  assert.deepEqual([graph.nodes.map((node) => node.key), graph.edges], [[A], []])
})
