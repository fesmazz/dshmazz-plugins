import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readCharge } from '../src/gate.js'
import { child, localOf, reminderFor, uuidOf } from './fixtures/make-links.js'
import { makeRestore, statusOf } from './helpers/restore.js'
import { family, makeService, plain } from './helpers/service.js'

// AC-41: one confirmation of a named list under a total size cap; children, depth,
// bytes and probes are bounded; one budget covers the tree before a child is read.

const MiB = 1024 * 1024
/** A scan table of 0.2 MB, so that the charges of the lines decide. */
const SMALL = { 'limits.maxNodes': 1000 }
const tree = (count, options) => (at) => family(at.project, count, options).all

/** Record the reads of the store as `scan:<n>` and `line:<n>` by transcript number. */
function recorder() {
  const calls = []
  const number = (ref) => [...Array(20).keys()].find((n) => uuidOf(n) === ref.transcriptId)
  const watchStore = (store) => ({
    ...store,
    scan: (ref, ...rest) => { calls.push(`scan:${number(ref)}`); return store.scan(ref, ...rest) },
    readLine: (ref, ...rest) => { calls.push(`line:${number(ref)}`); return store.readLine(ref, ...rest) },
  })
  return { calls, watchStore, linesOfChildren: () => calls.filter((call) => call.startsWith('line:') && call !== 'line:0') }
}

test('the preview names the chosen list with its total and the cap', async (t) => {
  const { preview, tree: at } = makeService(t, { transcripts: tree(3) })
  const shown = await preview({ children: [localOf(3), localOf(1)] })
  const chosen = shown.tree.children.filter(({ isSelected }) => isSelected)
  assert.deepEqual(new Set(chosen.map(({ localId }) => localId)), new Set([localOf(1), localOf(3)]))
  const total = chosen.reduce((sum, { selectedBytes }) => sum + selectedBytes, shown.selectedBytes)
  assert.deepEqual(shown.tree.totals, { transcripts: 3, selectedBytes: total, maxTreeBytes: 128 * MiB, masked: 0 })
  for (const { localId, name, folderKey, cwd, counts } of chosen) {
    assert.ok(shown.text.includes(`- ${localId}: resolved, chosen; teammate name ${name}`))
    assert.ok(folderKey.length > 0 && cwd.local === at.project && counts.entries > 0)
  }
  assert.match(shown.text, /Chosen in total: 3 transcripts, .* of at most 128\.0 MiB\. All go to provider-x\/model-y\./)
})

test('nothing is chosen unless it is named', async (t) => {
  const shown = await makeService(t, { transcripts: tree(2) }).preview()
  assert.deepEqual([shown.links.selected, shown.tree.totals.transcripts], [0, 1])
})

test('a total over links.maxTreeBytes and more than links.maxChildren are too large', async (t) => {
  const one = await makeService(t, { transcripts: tree(2) }).preview({ children: [localOf(1)] })
  const cap = one.tree.totals.selectedBytes
  const setup = makeService(t, { transcripts: tree(2), config: { 'links.maxTreeBytes': cap } })
  // Path lengths differ a little between the two stores, so the cap is measured again.
  const alone = await setup.preview()
  assert.equal(alone.ok, true)
  assert.equal((await setup.preview({ children: [localOf(1), localOf(2)] })).code, 'too-large')
  const two = makeService(t, { transcripts: tree(3), config: { 'links.maxChildren': 2 } })
  assert.equal((await two.preview({ children: [localOf(1), localOf(2)] })).ok, true)
  const refused = await two.preview({ children: [localOf(1), localOf(2), localOf(3)] })
  assert.equal(refused.code, 'too-large')
})

test('at most links.maxChildren linked sessions are read, the named ones first', async (t) => {
  const { calls, watchStore } = recorder()
  const { preview } = makeService(t, { transcripts: tree(4), config: { 'links.maxChildren': 2 }, watchStore })
  const shown = await preview({ children: [localOf(4)] })
  assert.deepEqual(calls.filter((call) => call.startsWith('scan:')), ['scan:0', 'scan:4', 'scan:1'])
  const reasons = Object.fromEntries(shown.tree.children.map(({ localId, reason }) => [localId, reason]))
  assert.deepEqual([1, 2, 3, 4].map((n) => reasons[localOf(n)]), [null, 'not-previewed', 'not-previewed', null])
})

test('the whole chosen tree is charged before a line of a linked session is read', async (t) => {
  const { watchStore, linesOfChildren } = recorder()
  // Room for the root and one linked session, not for two.
  const setup = makeService(t, { transcripts: tree(2), config: { ...SMALL, 'import.budgetBytes': Math.floor(2.7 * MiB) }, watchStore })
  assert.equal(readCharge(0), MiB)
  const refused = await setup.preview({ children: [localOf(1), localOf(2)] })
  assert.equal(refused.code, 'too-large')
  assert.deepEqual(linesOfChildren(), [])
  // Everything was given back, and a session that was not named may stay unread.
  const shown = await setup.preview({ children: [localOf(2)] })
  assert.equal(shown.ok, true, shown.message)
  const other = shown.tree.children.find(({ localId }) => localId === localOf(1))
  assert.deepEqual([other.reason, other.counts], ['too-large', null])
  assert.ok(!linesOfChildren().includes('line:1'))
})

test('only a resolved linked session with an allowed directory can be chosen', async (t) => {
  const { preview, tree: at } = makeService(t, {
    transcripts: (dirs) => {
      const { root, all } = family(dirs.project, 1, { childCwd: () => '/Users/example/elsewhere' })
      root.reminder(reminderFor(localOf(5), uuidOf(5))).reminder(reminderFor(localOf(5), uuidOf(6))).reminder(reminderFor(localOf(9), uuidOf(9)))
      return [...all, ...[5, 6].map((n) => child(uuidOf(n), localOf(5), { cwd: dirs.project, claims: false }))]
    },
  })
  const refused = async (args, reason, childId = args.children?.[0]) => {
    const answer = await preview(args)
    assert.deepEqual([answer.code, answer.reason, answer.child], ['bad-arguments', reason, childId])
  }
  await refused({ children: [localOf(1)] }, 'cwd-unmapped')
  await refused({ children: [localOf(5)] }, 'ambiguous-link')
  await refused({ children: [localOf(9)] }, 'not-in-store')
  await refused({ children: [localOf(8)] }, 'not-listed')
  await refused({ map: { [localOf(5)]: uuidOf(7) } }, 'ambiguous-link', localOf(5))
  await refused({ map: { [localOf(5)]: uuidOf(0) } }, 'ambiguous-link', localOf(5))
  await refused({ children: [localOf(1)], cwds: { [localOf(1)]: at.home } }, 'cwd-not-allowed')
  const chosen = await preview({ children: [localOf(1), localOf(5)], cwds: { [localOf(1)]: at.nested }, map: { [localOf(5)]: uuidOf(6) } })
  assert.equal(chosen.ok, true, chosen.message)
  const row = (n) => chosen.tree.children.find(({ localId }) => localId === localOf(n))
  assert.deepEqual([row(1).cwd, row(5).transcriptId, row(5).evidence], [{ local: at.nested, how: 'user', problem: null }, uuidOf(6), ['reminder', 'user']])
})

test('two names of one transcript cannot both be chosen', async (t) => {
  const { preview } = makeService(t, {
    transcripts: (at) => {
      const root = plain(at.project)
      for (const n of [1, 2]) root.reminder(reminderFor(localOf(n), uuidOf(1)))
      return [root, child(uuidOf(1), localOf(1), { cwd: at.project, claims: false })]
    },
  })
  assert.equal((await preview({ children: [localOf(1), localOf(2)] })).reason, 'ambiguous-link')
})

test('a probe limit is reported, and what it hides cannot be chosen', async (t) => {
  // The ids are only named by calls, so the link needs the index of all heads.
  const transcripts = (at) => {
    const root = plain(at.project).call('SendMessage', { to: localOf(1), message: 'hi' })
    return [root, child(uuidOf(1), localOf(1), { cwd: at.project, mtimeS: 1000 }), child(uuidOf(2), localOf(2), { cwd: at.project, mtimeS: 2000 })]
  }
  const full = await makeService(t, { transcripts }).preview()
  assert.deepEqual([full.links.resolved, full.links.limit], [1, null])
  for (const config of [{ 'limits.maxLinkProbes': 1 }]) {
    const { preview } = makeService(t, { transcripts, config })
    const cut = await preview()
    assert.deepEqual([cut.links.resolved, cut.links.limit], [0, 'probe-limit'])
    assert.match(cut.text, /This list is incomplete \(probe-limit\)/)
    assert.equal((await preview({ children: [localOf(1)] })).reason, 'probe-limit')
  }
})

test('the node limit bounds the tree', async (t) => {
  const shown = await makeService(t, { transcripts: tree(4), config: { 'links.maxNodes': 2 } }).preview()
  assert.deepEqual([shown.links.found, shown.links.limit], [2, 'link-node-limit'])
  const none = await makeService(t, { transcripts: tree(1), config: { 'links.maxDepth': 0 } }).preview()
  assert.deepEqual([none.links.found, none.links.limit], [0, 'link-depth-limit'])
})

/** Hold the start of the teammates until `release` is called. */
function heldStart({ subagents }) {
  const { startActivation } = subagents
  let release
  let entered
  const [gate, isEntered] = [new Promise((resolve) => { release = resolve }), new Promise((resolve) => { entered = resolve })]
  subagents.startActivation = async (spec) => {
    const activation = await startActivation(spec)
    entered()
    await gate
    return activation
  }
  return { release, isEntered }
}

test('until the last start returns, a second restore is busy', async (t) => {
  // Room for the children of one call and not for a scan beside them.
  const setup = await makeRestore(t, { count: 3, children: [1, 2], config: SMALL })
  const agent = await setup.restart({ 'import.budgetBytes': Math.floor(2.5 * MiB) })
  const restore = (args) => setup.restore(args, { agent })
  const { release, isEntered } = heldStart(setup)
  let isDone = false
  const first = restore().then((result) => { isDone = true; return result })
  await isEntered
  assert.equal((await restore({ linkedIds: [localOf(1)] })).code, 'busy', 'the same child')
  assert.equal((await restore({ linkedIds: [localOf(2)] })).code, 'busy', 'one that waits for its turn')
  assert.equal((await setup.preview({}, { n: 3 })).code, 'busy', 'the budget')
  assert.equal(isDone, false)
  release()
  assert.deepEqual(statusOf(await first).map(([, status]) => status), ['restored', 'restored'])
  assert.equal((await setup.preview({}, { n: 3 })).ok, true, 'all was given back')
})

test('the whole call is charged before a line of the first child is read', async (t) => {
  const { watchStore, linesOfChildren, calls } = recorder()
  const setup = await makeRestore(t, { config: { ...SMALL, 'import.budgetBytes': Math.floor(3.3 * MiB) }, watchStore })
  const root = await setup.restart({ 'import.budgetBytes': Math.floor(1.5 * MiB) }, { watchStore })
  calls.length = 0
  assert.equal((await setup.restore({}, { agent: root })).code, 'too-large')
  assert.deepEqual([linesOfChildren(), setup.subagents.activations], [[], []])
  // Fewer of them fit, so the charge of the refused call was given back.
  assert.equal((await setup.restore({ linkedIds: [localOf(1)] }, { agent: root })).children[0].status, 'restored')
  const capped = await setup.restart({ 'links.maxTreeBytes': 10 })
  assert.equal((await setup.restore({ linkedIds: [localOf(2)] }, { agent: capped })).code, 'too-large')
})

test('the locks and the charge are given back after a child that fails', async (t) => {
  const setup = await makeRestore(t, { config: { ...SMALL, 'import.budgetBytes': Math.floor(3.3 * MiB) } })
  const { startActivation } = setup.subagents
  setup.subagents.startActivation = async () => { throw new Error('x') }
  for (let i = 0; i < 3; i++) assert.deepEqual(statusOf(await setup.restore()).map(([, status]) => status), ['failed:child-failed', 'failed:child-failed'])
  setup.subagents.startActivation = startActivation
  assert.deepEqual(statusOf(await setup.restore()).map(([, status]) => status), ['restored', 'restored'])
})
