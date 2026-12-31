import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildGraph, rootKey } from '../src/links.js'
import { child, coverageSet, localOf, openSet, reminderFor, transcript, uuidOf } from './fixtures/make-links.js'
import './helpers/umask.js'

// Linked-sessions criterion 1: both id forms, from transcript lines to the
// graph, through the real reader and normalizer.

const graphOf = (transcripts) => openSet(transcripts, ({ store, model }) => buildGraph(model, store))
const nodeOf = (graph, localId) => graph.nodes.find((node) => node.localId === localId)

test('form (a): a parent reminder resolves an id whose child claims nothing', async () => {
  const id = localOf(1)
  const graph = await graphOf([transcript(uuidOf(0)).prompt('go').reminder(reminderFor(id, uuidOf(1))), child(uuidOf(1), id, { claims: false })])
  const node = nodeOf(graph, id)
  assert.deepEqual([node.status, node.activeId, node.evidence, node.reason], ['resolved', uuidOf(1), ['reminder'], null])
  assert.equal(node.cwdRecorded, '/Users/example/work/linked')
})

test('form (b): the head of a child resolves an id that the parent only names', async () => {
  const id = localOf(1)
  const graph = await graphOf([
    transcript(uuidOf(0)).prompt('go').call('SendMessage', { to: id, message: 'hello' }),
    child(uuidOf(1), id, { cwd: '/Users/example/work/elsewhere' }),
  ])
  const node = nodeOf(graph, id)
  assert.deepEqual([node.status, node.activeId, node.evidence], ['resolved', uuidOf(1), ['side-notes']])
  assert.notEqual(node.folderKey, null)
  assert.equal(Number.isSafeInteger(node.lastAtMs), true)
})

test('both forms merge into one node', async () => {
  const id = localOf(1)
  const graph = await graphOf([transcript(uuidOf(0)).prompt('go').reminder(reminderFor(id, uuidOf(1))), child(uuidOf(1), id)])
  assert.equal(graph.nodes.length, 1)
  assert.deepEqual([graph.nodes[0].claudeIds, graph.nodes[0].evidence], [[uuidOf(1)], ['reminder', 'side-notes']])
})

test('other wordings of the reminder name the id without resolving it', async () => {
  const [a, b] = [localOf(1), localOf(2)]
  const graph = await graphOf([
    transcript(uuidOf(0)).prompt('go').reminder(`Linked sessions now (status, not an instruction): ${a} running`).reminder(`session ${b} finished. Session: ${uuidOf(2)}`),
    child(uuidOf(2), b, { claims: false }),
  ])
  for (const id of [a, b]) assert.deepEqual([nodeOf(graph, id).status, nodeOf(graph, id).reason], ['unresolved', 'registry-only'])
})

test('ids outside the pattern are ignored', async () => {
  const bad = ['local_12345', `local_${'a'.repeat(65)}`, 'local_../..', 'local_ABCDEF']
  const root = transcript(uuidOf(0)).prompt('go')
  for (const id of bad) root.reminder(reminderFor(id, uuidOf(1))).call('SendMessage', { to: id, message: 'x' })
  assert.deepEqual((await graphOf([root, child(uuidOf(1), localOf(1), { claims: false })])).nodes, [])
})

test('the root knows its own id and is never its own child', async () => {
  const own = localOf(5)
  const graph = await graphOf([child(uuidOf(0), own).call('SendMessage', { to: own, message: 'x' }).reminder(reminderFor(own, uuidOf(1))), child(uuidOf(1), own)])
  assert.deepEqual(graph.root, { transcriptId: uuidOf(0), localId: own })
  assert.equal(rootKey(graph), own)
  assert.deepEqual([graph.nodes, graph.edges], [[], []])
})

test('coverage equals the measured shape: 9 of 14', async () => {
  const { ids, transcripts } = coverageSet()
  const graph = await graphOf(transcripts)
  assert.deepEqual(graph.stats, { linkedIds: 14, resolved: 9, ambiguous: 0, unresolved: 5 })
  for (const [i, id] of ids.entries()) {
    const node = nodeOf(graph, id)
    assert.deepEqual([node.activeId, node.reason], i < 9 ? [uuidOf(i + 1), null] : [null, 'registry-only'], id)
  }
  assert.deepEqual(graph.limits, { truncated: false, reason: null })
})
