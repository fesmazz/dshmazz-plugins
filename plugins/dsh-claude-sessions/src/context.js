/**
 * Active-chain selection (C2, context-reconstruction.md section 2).
 *
 * `selectChain(tree, opts)` turns a scanned `TreeIndex` node table into the
 * ordered list of lines that form the active context, as a pure function over
 * the node table: it never reads a file, never follows `logicalParentUuid`
 * (which would cross every older compaction), and never throws on hostile
 * input. The reader (C1) supplies the nodes and the parsed compaction
 * metadata; this module only walks `parentUuid` links.
 *
 * The result is a `ChainSelection = { plan, picks, warnings }`. `plan` is the
 * model's `ContextPlan` (architecture 6.1). Two of its fields are structural
 * and decided here — `mode`, `summaryEntryId`, `compaction` and the constant
 * `spliceBasis` — while `preservedCount`, `postCount`, `interruptedTail` and
 * `truncation` are filled by C5 (`buildModel`) after normalization
 * (context-reconstruction 2 step 6: the counts are entries, not nodes), so
 * they start at zero here.
 *
 * V1 marker. The splice order is `[summary] ++ preserved (head..tail) ++ post
 * chain (oldest to leaf)`; it is **inferred** from the observed parent links
 * and the summary's closing sentence, not from a primary source. This module
 * pins that order and sets `plan.spliceBasis` to `"inferred"`; the golden
 * test pins the order so a later correction is one visible change.
 */

import { ok, err } from './result.js'
import { registerCodes } from './codes.js'

registerCodes('context', {
  'no-conversation': 'error',
  'chain-break': 'warning',
  'no-boundary': 'warning',
  'splice-anchor-mismatch': 'warning',
  'preserved-unreachable': 'warning',
  'preserved-mismatch': 'warning',
  'trailing-notice-dropped': 'warning',
  'branching-seen': 'warning',
})

/**
 * Node `flags` bit set (transcript-reader.md interfaces). The reader builds
 * these bits from the line booleans of `format.js`; `selectChain` reads only
 * SIDECHAIN, META, COMPACT_SUMMARY, BOUNDARY, HAS_TOOL_RESULT and OVERSIZE.
 */
export const FLAGS = Object.freeze({
  SIDECHAIN: 1,
  META: 2,
  COMPACT_SUMMARY: 4,
  BOUNDARY: 8,
  HAS_TOOL_USE: 16,
  HAS_TOOL_RESULT: 32,
  PEER: 64,
  OVERSIZE: 128,
})

/** Hard walk guard (context-reconstruction 2 step 2). */
const MAX_WALK_STEPS = 1_000_000
/** Hard preserved-segment walk guard (context-reconstruction 2 step 4.2). */
const MAX_PRESERVED_STEPS = 10_000

/** True when `flags` carries `flag` (a missing flags field reads as zero). */
export function hasFlag(node, flag) {
  return ((node !== null && typeof node === 'object' ? node.flags ?? 0 : 0) & flag) === flag
}

/**
 * A conversational node (context-reconstruction 2 step 1 definition): type
 * `user` or `assistant`, no SIDECHAIN flag, and a `uuid`.
 */
export function isConversational(node) {
  return (
    (node.type === 'user' || node.type === 'assistant') &&
    !hasFlag(node, FLAGS.SIDECHAIN) &&
    node.uuid !== null &&
    node.uuid !== undefined
  )
}

/** Bump a warning count in insertion order. */
function addWarning(warnings, code, count = 1) {
  warnings.set(code, (warnings.get(code) ?? 0) + count)
}

/** A `Map` of counts into the `[{code, count}]` warnings array. */
function toWarnings(warnings) {
  return [...warnings.entries()].map(([code, count]) => ({ code, count }))
}

/** A fresh ContextPlan with the fields only C5 can fill left at zero. */
function emptyPlan() {
  return {
    mode: null,
    summaryEntryId: null,
    compaction: null,
    spliceBasis: 'inferred',
    preservedCount: 0,
    postCount: 0,
    interruptedTail: false,
    truncation: { entriesDropped: 0, bytesCut: 0, reasons: [] },
  }
}

/**
 * Walk `parentUuid` from `startIndex` toward the oldest end, collecting every
 * node type (attachments and system lines included; section 3 filters them).
 * Stops at a summary (mode `compacted`), a null parent (mode `whole`), or a
 * break — a missing parent, an oversize node, a cycle, or the step limit —
 * which records `chain-break` and reports `whole`.
 *
 * @returns {{walk: object[], mode: 'compacted'|'whole', summary: object|null}}
 */
function walkParents(tree, startIndex, warnings) {
  const nodes = tree.nodes
  const byUuid = tree.byUuid ?? new Map()
  const stepLimit = Math.min(MAX_WALK_STEPS, nodes.length)
  const visited = new Set()
  const walk = []
  let current = nodes[startIndex]
  let mode = null
  let summary = null
  let steps = 0

  for (;;) {
    walk.push(current)
    if (hasFlag(current, FLAGS.COMPACT_SUMMARY)) {
      mode = 'compacted'
      summary = current
      break
    }
    visited.add(current.uuid)
    const parentUuid = current.parentUuid
    if (parentUuid === null || parentUuid === undefined) {
      mode = 'whole'
      break
    }
    if (steps >= stepLimit) {
      addWarning(warnings, 'chain-break')
      mode = 'whole'
      break
    }
    const parentIndex = byUuid.get(parentUuid)
    if (parentIndex === undefined) {
      addWarning(warnings, 'chain-break')
      mode = 'whole'
      break
    }
    if (visited.has(parentUuid)) {
      addWarning(warnings, 'chain-break')
      mode = 'whole'
      break
    }
    const parent = nodes[parentIndex]
    if (hasFlag(parent, FLAGS.OVERSIZE)) {
      addWarning(warnings, 'chain-break')
      mode = 'whole'
      break
    }
    current = parent
    steps++
  }

  return { walk, mode, summary }
}

/** Children index: `parentUuid` -> child node indices in file order (2a). */
function buildChildrenIndex(tree) {
  const index = new Map()
  for (let i = 0; i < tree.nodes.length; i++) {
    const parent = tree.nodes[i].parentUuid
    if (parent === null || parent === undefined) continue
    const list = index.get(parent)
    if (list === undefined) index.set(parent, [i])
    else list.push(i)
  }
  return index
}

/**
 * Sibling lines of `node` to include: its children that are `user` lines with
 * HAS_TOOL_RESULT (parallel calls), and its children that are assistant lines
 * sharing the chain child's `message.id` (one real assistant message written
 * one line per content block, ordered by `apiBlockIndex` then file order).
 * Every other extra child (not the chain-child) is `branching-seen` and ignored.
 */
function siblingResultsOf(node, chainChild, tree, childrenIndex, chainUuids, warnings) {
  const siblings = []
  const chainMessageId = chainChild !== null && chainChild !== undefined && chainChild.type === 'assistant' ? chainChild.messageId : null
  for (const childIndex of childrenIndex.get(node.uuid) ?? []) {
    const child = tree.nodes[childIndex]
    if (chainUuids.has(child.uuid)) continue
    if (child.type === 'user' && hasFlag(child, FLAGS.HAS_TOOL_RESULT) && !hasFlag(child, FLAGS.SIDECHAIN)) {
      siblings.push(child)
    } else if (
      chainMessageId !== null && chainMessageId !== undefined &&
      child.type === 'assistant' && !hasFlag(child, FLAGS.SIDECHAIN) &&
      child.messageId === chainMessageId
    ) {
      siblings.push(child)
    } else {
      addWarning(warnings, 'branching-seen')
    }
  }
  siblings.sort((a, b) => (a.apiBlockIndex ?? a.i) - (b.apiBlockIndex ?? b.i) || a.i - b.i)
  return siblings
}

/**
 * Take an oldest-to-leaf chain of the main walk and place each node's sibling
 * tool results and same-`message.id` assistant parts right after its chain-child
 * result (2a), in file order. When `conversationalOnly` is set, keep only
 * conversational nodes and drop any COMPACT_SUMMARY or BOUNDARY node (the
 * preserved segment, 4.3 and 4.4).
 */
function assembleChain(chainNodes, tree, childrenIndex, warnings, conversationalOnly) {
  const chainUuids = new Set(chainNodes.map((node) => node.uuid))
  // Built from the front: an insert in the middle moves the rest of a long chain each time.
  const result = chainNodes.slice(0, 1)
  for (let p = 1; p < chainNodes.length; p++) {
    result.push(chainNodes[p])
    for (const sibling of siblingResultsOf(chainNodes[p - 1], chainNodes[p], tree, childrenIndex, chainUuids, warnings)) result.push(sibling)
  }
  if (!conversationalOnly) return result
  return result.filter(
    (node) =>
      isConversational(node) &&
      !hasFlag(node, FLAGS.COMPACT_SUMMARY) &&
      !hasFlag(node, FLAGS.BOUNDARY),
  )
}

/**
 * Walk the preserved segment from `tailUuid` to `headUuid` (inclusive) with
 * the same guards, at most MAX_PRESERVED_STEPS. Returns the head-to-tail chain
 * of conversational nodes with siblings added, or null (with the
 * `preserved-unreachable` warning) when the head is not reached.
 */
function walkPreserved(boundaryMeta, summaryNode, tree, childrenIndex, warnings) {
  const segment = boundaryMeta.preservedSegment ?? {}
  const headUuid = segment.headUuid
  const tailUuid = segment.tailUuid

  // Only the last compaction is observed, and there the anchor is the summary
  // itself (2 step 4.1). A present-but-different anchor is a warning, not a
  // stop: the walk still runs.
  if (segment.anchorUuid !== null && segment.anchorUuid !== undefined && segment.anchorUuid !== summaryNode.uuid) {
    addWarning(warnings, 'splice-anchor-mismatch')
  }

  const byUuid = tree.byUuid ?? new Map()
  if (headUuid === null || headUuid === undefined || tailUuid === null || tailUuid === undefined) {
    addWarning(warnings, 'preserved-unreachable')
    return null
  }
  const tailIndex = byUuid.get(tailUuid)
  if (tailIndex === undefined) {
    addWarning(warnings, 'preserved-unreachable')
    return null
  }

  const visited = new Set()
  const reversed = []
  let current = tree.nodes[tailIndex]
  let steps = 0
  let reached = false

  for (;;) {
    reversed.push(current)
    if (current.uuid === headUuid) {
      reached = true
      break
    }
    visited.add(current.uuid)
    const parentUuid = current.parentUuid
    if (parentUuid === null || parentUuid === undefined) break
    if (steps >= MAX_PRESERVED_STEPS) break
    const parentIndex = byUuid.get(parentUuid)
    if (parentIndex === undefined) break
    if (visited.has(parentUuid)) break
    const parent = tree.nodes[parentIndex]
    if (hasFlag(parent, FLAGS.OVERSIZE)) break
    current = parent
    steps++
  }

  if (!reached) {
    addWarning(warnings, 'preserved-unreachable')
    return null
  }

  reversed.reverse() // head-to-tail
  const chain = assembleChain(reversed, tree, childrenIndex, warnings, true)

  // Cross-check (4.5): the kept conversational uuids should be a subset of the
  // summary's preservedMessages list when one is present and small enough.
  const messages = boundaryMeta.preservedMessages ?? {}
  const authority = messages.uuids?.length > 0 ? messages.uuids : messages.allUuids
  if (authority !== undefined && authority.length > 0 && authority.length <= 5000) {
    const set = new Set(authority)
    for (const node of chain) if (!set.has(node.uuid)) addWarning(warnings, 'preserved-mismatch')
  }

  return chain
}

/**
 * Choose the active chain over a scanned node table.
 *
 * @param {object} tree - a `TreeIndex` (`nodes`, `byUuid`, `boundaries`).
 * @param {object} [opts] - accepted for the interface; v1 selection does not
 *   depend on options (budget and notice filtering belong to C5).
 * @returns {{ok: true, value: {plan, picks, warnings}} | {ok: false, code, message}}
 */
export function selectChain(tree, opts = {}) {
  const nodes = Array.isArray(tree?.nodes) ? tree.nodes : []
  const warnings = new Map()

  // 1. Leaf: the last conversational node that is neither a summary nor a meta
  // line. A trailing meta notice after it is counted and never part of the chain.
  let leafIndex = -1
  let trailingNotices = 0
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]
    if (!isConversational(node)) continue
    if (hasFlag(node, FLAGS.META)) {
      trailingNotices++
      continue
    }
    if (hasFlag(node, FLAGS.COMPACT_SUMMARY)) continue
    leafIndex = i
    break
  }
  if (leafIndex === -1) return err('no-conversation', 'no conversational node in the transcript')
  if (trailingNotices > 0) addWarning(warnings, 'trailing-notice-dropped', trailingNotices)

  // 2. Walk from the leaf to the latest compaction boundary.
  const { walk, mode, summary } = walkParents(tree, leafIndex, warnings)
  const childrenIndex = buildChildrenIndex(tree)
  const plan = emptyPlan()
  plan.mode = mode

  const picks = []

  if (mode === 'compacted') {
    plan.summaryEntryId = summary.uuid
    picks.push({ node: summary, segment: 'summary' })

    // 3. Boundary: the nearest BOUNDARY node before the summary in file order.
    const summaryIndex = nodes.indexOf(summary)
    let boundary = null
    for (let i = summaryIndex - 1; i >= 0; i--) {
      if (hasFlag(nodes[i], FLAGS.BOUNDARY)) {
        boundary = nodes[i]
        break
      }
    }
    if (boundary === null) {
      addWarning(warnings, 'no-boundary')
    } else {
      const boundaryMeta = tree.boundaries?.get(boundary.uuid) ?? {}
      plan.compaction = {
        trigger: boundaryMeta.trigger ?? null,
        preTokens: boundaryMeta.preTokens ?? null,
        postTokens: boundaryMeta.postTokens ?? null,
      }
      // 4. Preserved segment, conversational only.
      const preserved = walkPreserved(boundaryMeta, summary, tree, childrenIndex, warnings)
      if (preserved !== null) {
        for (const node of preserved) picks.push({ node, segment: 'preserved' })
      }
    }

    // 5. Post chain: the walk after the summary, every node type, oldest to leaf.
    const postWalk = walk.slice(0, -1).reverse() // walk is leaf-first; drop the summary
    const post = assembleChain(postWalk, tree, childrenIndex, warnings, false)
    for (const node of post) picks.push({ node, segment: 'post' })
  } else {
    // Whole mode: every conversational node on the walk, oldest to leaf.
    const whole = assembleChain(walk.slice().reverse(), tree, childrenIndex, warnings, true)
    for (const node of whole) picks.push({ node, segment: 'post' })
  }

  return ok({ plan, picks, warnings: toWarnings(warnings) })
}
