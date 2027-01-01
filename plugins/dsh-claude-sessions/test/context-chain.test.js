import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selectChain, FLAGS, hasFlag, isConversational } from '../src/context.js'
import { parseCompactMetadata } from '../src/format.js'
import { hasCode } from '../src/codes.js'
import { startWork } from './helpers/work-time.js'

const F = FLAGS

/** A minimal scanned Node (transcript-reader.md) with just the fields C2 reads. */
function node(i, type, uuid, parent = null, flags = 0, subtype = null) {
  return { i, offset: i, length: 1, type, subtype, uuid, parentUuid: parent, logicalParentUuid: null, tsMs: null, flags }
}

/** Build a `TreeIndex` from hand-built nodes (no files). */
function tree(nodes, boundaries = new Map()) {
  const byUuid = new Map()
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].uuid !== null && nodes[i].uuid !== undefined) byUuid.set(nodes[i].uuid, i)
  }
  return { nodes, byUuid, boundaries }
}

const uuids = (picks) => picks.map((p) => p.node.uuid)
const segments = (picks) => picks.map((p) => p.segment)

/** A one-compaction tree: preserved u1→a1→u2, boundary B, summary S, post p1→a2. */
function compactedTree() {
  const nodes = [
    node(0, 'user', 'u1', null),
    node(1, 'assistant', 'a1', 'u1'),
    node(2, 'user', 'u2', 'a1'),
    node(3, 'system', 'B', null, F.BOUNDARY, 'compact_boundary'),
    node(4, 'user', 'S', null, F.COMPACT_SUMMARY),
    node(5, 'user', 'p1', 'S'),
    node(6, 'assistant', 'a2', 'p1'),
  ]
  const meta = parseCompactMetadata({
    trigger: 'manual',
    preTokens: 100,
    postTokens: 200,
    preservedSegment: { headUuid: 'u1', anchorUuid: 'S', tailUuid: 'u2' },
  })
  return tree(nodes, new Map([['B', meta]]))
}

test('whole mode returns every conversational node on the walk, oldest to leaf', () => {
  const r = selectChain(tree([
    node(0, 'user', 'u1', null),
    node(1, 'assistant', 'a1', 'u1'),
    node(2, 'user', 'u2', 'a1'),
  ]))
  assert.equal(r.ok, true)
  const { plan, picks, warnings } = r.value
  assert.equal(plan.mode, 'whole')
  assert.equal(plan.summaryEntryId, null)
  assert.equal(plan.compaction, null)
  assert.deepEqual(warnings, [])
  assert.deepEqual(segments(picks), ['post', 'post', 'post'])
  assert.deepEqual(uuids(picks), ['u1', 'a1', 'u2'])
})

test('compacted mode: summary, preserved head-to-tail, post chain (V1 splice order)', () => {
  const r = selectChain(compactedTree())
  assert.equal(r.ok, true)
  const { plan, picks, warnings } = r.value
  assert.equal(plan.mode, 'compacted')
  assert.equal(plan.summaryEntryId, 'S')
  assert.equal(plan.spliceBasis, 'inferred') // V1: the splice order is inferred
  assert.deepEqual(plan.compaction, { trigger: 'manual', preTokens: 100, postTokens: 200 })
  assert.deepEqual(warnings, [])
  assert.deepEqual(segments(picks), ['summary', 'preserved', 'preserved', 'preserved', 'post', 'post'])
  assert.deepEqual(uuids(picks), ['S', 'u1', 'a1', 'u2', 'p1', 'a2'])
})

test('the walk stops at the summary and never follows its parent', () => {
  // The summary's parent is an attachment (observed); it must not be collected.
  const nodes = [
    node(0, 'attachment', 'att', null),
    node(1, 'system', 'B', null, F.BOUNDARY, 'compact_boundary'),
    node(2, 'user', 'S', 'att', F.COMPACT_SUMMARY),
    node(3, 'user', 'p1', 'S'),
  ]
  const meta = parseCompactMetadata({ preservedSegment: { headUuid: 'att', anchorUuid: 'S', tailUuid: 'att' } })
  const r = selectChain(tree(nodes, new Map([['B', meta]])))
  assert.equal(r.ok, true)
  assert.ok(!uuids(r.value.picks).includes('att'), 'the summary parent attachment is not collected')
})

test('the preserved segment keeps only conversational nodes and drops attachments', () => {
  const nodes = [
    node(0, 'user', 'u1', null), // preserved head
    node(1, 'assistant', 'a1', 'u1'),
    node(2, 'attachment', 'att1', 'a1'), // interleaved attachment: dropped
    node(3, 'user', 'u2', 'att1'), // preserved tail
    node(4, 'system', 'B', null, F.BOUNDARY, 'compact_boundary'),
    node(5, 'user', 'S', null, F.COMPACT_SUMMARY),
    node(6, 'user', 'p1', 'S'),
  ]
  const meta = parseCompactMetadata({ preservedSegment: { headUuid: 'u1', anchorUuid: 'S', tailUuid: 'u2' } })
  const r = selectChain(tree(nodes, new Map([['B', meta]])))
  assert.equal(r.ok, true)
  const preserved = r.value.picks.filter((p) => p.segment === 'preserved').map((p) => p.node.uuid)
  assert.deepEqual(preserved, ['u1', 'a1', 'u2'])
  assert.deepEqual(r.value.warnings, [])
})

test('sibling tool results of a parallel call are added after the chain-child, in file order', () => {
  const nodes = [
    node(0, 'user', 'u1', null),
    node(1, 'assistant', 'A', 'u1', F.HAS_TOOL_USE),
    node(2, 'user', 'R1', 'A', F.HAS_TOOL_RESULT), // the result that continues the chain
    node(3, 'user', 'R2', 'A', F.HAS_TOOL_RESULT),
    node(4, 'user', 'R3', 'A', F.HAS_TOOL_RESULT),
    node(5, 'user', 'u3', 'R1'),
  ]
  const r = selectChain(tree(nodes))
  assert.equal(r.ok, true)
  assert.deepEqual(uuids(r.value.picks), ['u1', 'A', 'R1', 'R2', 'R3', 'u3'])
  assert.deepEqual(r.value.warnings, [])
})

test('sibling tool results are collected inside the preserved segment too', () => {
  const nodes = [
    node(0, 'user', 'u1', null),
    node(1, 'assistant', 'A', 'u1', F.HAS_TOOL_USE),
    node(2, 'user', 'R1', 'A', F.HAS_TOOL_RESULT),
    node(3, 'user', 'R2', 'A', F.HAS_TOOL_RESULT),
    node(4, 'user', 'u2', 'R1'), // preserved tail
    node(5, 'system', 'B', null, F.BOUNDARY, 'compact_boundary'),
    node(6, 'user', 'S', null, F.COMPACT_SUMMARY),
    node(7, 'user', 'p1', 'S'),
  ]
  const meta = parseCompactMetadata({ preservedSegment: { headUuid: 'u1', anchorUuid: 'S', tailUuid: 'u2' } })
  const r = selectChain(tree(nodes, new Map([['B', meta]])))
  assert.equal(r.ok, true)
  const preserved = r.value.picks.filter((p) => p.segment === 'preserved').map((p) => p.node.uuid)
  assert.deepEqual(preserved, ['u1', 'A', 'R1', 'R2', 'u2'])
})

test('a trailing peer message after the last answer is dropped and counted (G27)', () => {
  const nodes = [
    node(0, 'user', 'u1', null),
    node(1, 'assistant', 'a1', 'u1'),
    node(2, 'user', 'peer', 'a1', F.META), // peer message, isMeta
  ]
  const r = selectChain(tree(nodes))
  assert.equal(r.ok, true)
  assert.deepEqual(uuids(r.value.picks), ['u1', 'a1'])
  assert.deepEqual(r.value.warnings, [{ code: 'trailing-notice-dropped', count: 1 }])
})

test('a parent cycle stops the walk with chain-break', () => {
  const nodes = [
    node(0, 'user', 'a', 'c'),
    node(1, 'assistant', 'b', 'a'),
    node(2, 'user', 'c', 'b'),
  ]
  const r = selectChain(tree(nodes))
  assert.equal(r.ok, true)
  assert.equal(r.value.plan.mode, 'whole')
  assert.deepEqual(r.value.warnings, [{ code: 'chain-break', count: 1 }])
  assert.deepEqual(uuids(r.value.picks), ['a', 'b', 'c'])
})

test('a self-loop terminates with chain-break', () => {
  const r = selectChain(tree([node(0, 'user', 'x', 'x')]))
  assert.equal(r.ok, true)
  assert.deepEqual(r.value.warnings, [{ code: 'chain-break', count: 1 }])
})

test('a missing parent stops the walk with chain-break', () => {
  const nodes = [
    node(0, 'user', 'u1', 'missing'),
    node(1, 'assistant', 'a1', 'u1'),
  ]
  const r = selectChain(tree(nodes))
  assert.equal(r.ok, true)
  assert.equal(r.value.plan.mode, 'whole')
  assert.deepEqual(r.value.warnings, [{ code: 'chain-break', count: 1 }])
  assert.deepEqual(uuids(r.value.picks), ['u1', 'a1'])
})

test('an oversize parent stops the walk with chain-break (G14)', () => {
  const nodes = [
    node(0, 'user', 'u1', null),
    node(1, 'assistant', 'A', 'u1', F.OVERSIZE),
    node(2, 'user', 'u2', 'A'),
  ]
  const r = selectChain(tree(nodes))
  assert.equal(r.ok, true)
  assert.deepEqual(r.value.warnings, [{ code: 'chain-break', count: 1 }])
  assert.deepEqual(uuids(r.value.picks), ['u2'])
})

test('no conversational node is the no-conversation error', () => {
  const empty = selectChain(tree([]))
  assert.equal(empty.ok, false)
  assert.equal(empty.code, 'no-conversation')

  const onlyMeta = selectChain(tree([
    node(0, 'user', 'peer', null, F.META),
  ]))
  assert.equal(onlyMeta.ok, false)
  assert.equal(onlyMeta.code, 'no-conversation')
})

test('a summary without a boundary warns no-boundary and has no preserved segment', () => {
  const nodes = [
    node(0, 'user', 'S', null, F.COMPACT_SUMMARY),
    node(1, 'user', 'p1', 'S'),
  ]
  const r = selectChain(tree(nodes))
  assert.equal(r.ok, true)
  assert.equal(r.value.plan.mode, 'compacted')
  assert.equal(r.value.plan.compaction, null)
  assert.deepEqual(r.value.warnings, [{ code: 'no-boundary', count: 1 }])
  assert.deepEqual(segments(r.value.picks), ['summary', 'post'])
})

test('a boundary whose anchor differs from the summary warns splice-anchor-mismatch', () => {
  const nodes = [
    node(0, 'user', 'u1', null),
    node(1, 'system', 'B', null, F.BOUNDARY, 'compact_boundary'),
    node(2, 'user', 'S', null, F.COMPACT_SUMMARY),
    node(3, 'user', 'p1', 'S'),
  ]
  const meta = parseCompactMetadata({ preservedSegment: { headUuid: 'u1', anchorUuid: 'other', tailUuid: 'u1' } })
  const r = selectChain(tree(nodes, new Map([['B', meta]])))
  assert.equal(r.ok, true)
  assert.deepEqual(r.value.warnings, [{ code: 'splice-anchor-mismatch', count: 1 }])
})

test('an unreachable preserved segment is omitted whole with preserved-unreachable', () => {
  const nodes = [
    node(0, 'user', 'u1', null),
    node(1, 'system', 'B', null, F.BOUNDARY, 'compact_boundary'),
    node(2, 'user', 'S', null, F.COMPACT_SUMMARY),
    node(3, 'user', 'p1', 'S'),
  ]
  // tailUuid does not reach headUuid through parent links.
  const meta = parseCompactMetadata({ preservedSegment: { headUuid: 'u1', anchorUuid: 'S', tailUuid: 'p1' } })
  const r = selectChain(tree(nodes, new Map([['B', meta]])))
  assert.equal(r.ok, true)
  assert.ok(r.value.warnings.some((w) => w.code === 'preserved-unreachable'))
  assert.ok(!r.value.picks.some((p) => p.segment === 'preserved'))
  // The summary and post chain are still returned.
  assert.deepEqual(segments(r.value.picks), ['summary', 'post'])
})

test('a preserved segment outside the summary list is counted preserved-mismatch', () => {
  const nodes = [
    node(0, 'user', 'u1', null),
    node(1, 'user', 'u2', 'u1'), // preserved tail
    node(2, 'system', 'B', null, F.BOUNDARY, 'compact_boundary'),
    node(3, 'user', 'S', null, F.COMPACT_SUMMARY),
    node(4, 'user', 'p1', 'S'),
  ]
  const meta = parseCompactMetadata({
    preservedSegment: { headUuid: 'u1', anchorUuid: 'S', tailUuid: 'u2' },
    preservedMessages: { uuids: ['u1'] }, // u2 is missing from the list
  })
  const r = selectChain(tree(nodes, new Map([['B', meta]])))
  assert.equal(r.ok, true)
  assert.ok(r.value.warnings.some((w) => w.code === 'preserved-mismatch'))
})

test('a non-tool-result extra child is branching-seen and ignored', () => {
  const nodes = [
    node(0, 'user', 'u1', null),
    node(1, 'assistant', 'A', 'u1'),
    node(2, 'assistant', 'rewind', 'A'), // a fork that is not a tool result
    node(3, 'user', 'u2', 'rewind'), // dead branch: continues from the fork
    node(4, 'user', 'u3', 'A'), // the branch the leaf (last node) continues
  ]
  const r = selectChain(tree(nodes))
  assert.equal(r.ok, true)
  assert.ok(r.value.warnings.some((w) => w.code === 'branching-seen'))
  assert.deepEqual(uuids(r.value.picks), ['u1', 'A', 'u3'])
})

test('every code C2 introduces is registered', () => {
  for (const code of ['no-conversation', 'chain-break', 'no-boundary', 'splice-anchor-mismatch', 'preserved-unreachable', 'preserved-mismatch', 'trailing-notice-dropped', 'branching-seen']) {
    assert.equal(hasCode(code), true, `code ${code} is not registered`)
  }
})

test('the flag helpers read the SIDECHAIN, META, COMPACT_SUMMARY and HAS_TOOL_RESULT bits', () => {
  const n = node(0, 'user', 'x', null, F.META | F.HAS_TOOL_RESULT)
  assert.equal(hasFlag(n, F.META), true)
  assert.equal(hasFlag(n, F.HAS_TOOL_RESULT), true)
  assert.equal(hasFlag(n, F.SIDECHAIN), false)
  assert.equal(hasFlag(n, F.COMPACT_SUMMARY), false)
  assert.equal(isConversational(n), true)
  assert.equal(isConversational(node(1, 'system', 'y', null)), false)
  assert.equal(isConversational(node(2, 'user', 'z', null, F.SIDECHAIN)), false)
})

test('a chain over the 1,000,000-step guard stops with chain-break in bounded time', { timeout: 60000 }, () => {
  // A linear chain of 1,000,002 nodes: the walk is cut at 1,000,000 steps before
  // it reaches the root, so the limit — not the null parent — ends it.
  const N = 1_000_002
  const nodes = new Array(N)
  for (let i = 0; i < N; i++) {
    nodes[i] = node(i, 'assistant', String(i), i === 0 ? null : String(i - 1))
  }
  const r = selectChain(tree(nodes))
  assert.equal(r.ok, true)
  assert.equal(r.value.plan.mode, 'whole')
  assert.deepEqual(r.value.warnings, [{ code: 'chain-break', count: 1 }])
  assert.equal(r.value.picks.length, N - 1)
})

test('a long chain in which every call has a result beside it costs linear time', () => {
  // prompt, then call i with its result and the next call: the result is a sibling each time.
  const calls = 300_000
  const nodes = [node(0, 'user', 'p')]
  for (let i = 0; i < calls; i++) {
    nodes.push(node(nodes.length, 'assistant', `c${i}`, i === 0 ? 'p' : `c${i - 1}`))
    nodes.push(node(nodes.length, 'user', `r${i}`, `c${i}`, F.HAS_TOOL_RESULT))
  }
  nodes.push(node(nodes.length, 'assistant', 'end', `c${calls - 1}`))
  const index = tree(nodes)
  const done = startWork()
  const { value: { picks } } = selectChain(index)
  done()
  assert.equal(picks.length, nodes.length)
  assert.deepEqual(uuids(picks.slice(0, 5)), ['p', 'c0', 'c1', 'r0', 'c2'])
})
