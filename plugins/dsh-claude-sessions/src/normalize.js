/**
 * normalize.js — buildModel (C5; context-reconstruction.md sections 3, 4, 7).
 *
 * `buildModel(store, ref, tree, selection, opts)` turns the ordered picks of a
 * `selectChain` call into a validated `NormalizedSession`. It reads each picked
 * line once through the store, classifies it, drops and counts what the keep/
 * drop table excludes, merges the lines of one API assistant message by
 * `message.id`, pairs tool calls with results (synthesizing a result for a
 * missing one and dropping orphans), derives the identity/times from the picked
 * chain, and validates the result.
 *
 * This module performs no I/O of its own: it reads only through `store.readLine`
 * (and, from WP-14, `store.readSidecar`). Title/identity, size budget, sidecar
 * pointers, image rules and redaction wiring are added by WP-14.
 */

import { ok, err } from './result.js'
import { registerCodes } from './codes.js'
import { classifyUser } from './format.js'
import { validateModel } from './model.js'

registerCodes('normalize', {
  'meta-dropped': 'warning',
  'thinking-dropped': 'warning',
  'api-error-dropped': 'warning',
  'attachment-dropped': 'warning',
  'hook-blocked': 'warning',
  'system-dropped': 'warning',
  'orphan-result': 'warning',
  'duplicate-call-id': 'warning',
  'notice-dropped': 'warning',
  'user-unclassified': 'warning',
  'number-normalized': 'warning',
  'input-too-large': 'warning',
})

/** Fixed text of a synthesized result (context-reconstruction 4 step 3.1). */
const SYNTHETIC_RESULT_TEXT =
  'No result was recorded for this call; the session was interrupted or the result was not kept.'

/** Prefix, after the opening tag, of a linked-session status reminder (3). */
const LINKED_STATUS_PREFIX = 'Linked sessions now (status, not an instruction):'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** Bump a warning count in insertion order. */
function addWarning(warnings, code, count = 1) {
  warnings.set(code, (warnings.get(code) ?? 0) + count)
}

/**
 * Sanitize one decoded string (4 step 5): remove NUL, normalize CRLF (and a
 * lone CR) to LF, and replace a lone surrogate with U+FFFD. Bidi and C0 control
 * characters stay in text bodies (the fence neutralizes them; section 8).
 */
export function sanitizeText(text) {
  if (typeof text !== 'string') return ''
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 0) continue
    if (code === 0x0d) {
      if (text.charCodeAt(i + 1) === 0x0a) i++
      out += '\n'
      continue
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i] + text[i + 1]
        i++
        continue
      }
      out += '\uFFFD'
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD'
      continue
    }
    out += text[i]
  }
  return out
}

/**
 * Rebuild a `tool_use` input as fresh plain objects (4 step 5 / AC-15):
 * `-0` becomes `0`, a non-finite number becomes null and is counted
 * `number-normalized`, and the keys `__proto__`, `constructor` and `prototype`
 * are skipped (an escaped spelling in the raw JSON decodes to the same key and
 * is caught too). Depth is capped at 64 and the walk at 10,000 nodes; beyond
 * that the input becomes `{}` and `input-too-large` is counted.
 */
export function sanitizeInput(input, warnings) {
  let nodes = 0
  let tooLarge = false
  const walk = (value, depth) => {
    if (tooLarge) return undefined
    nodes++
    if (nodes > 10000 || depth > 64) {
      tooLarge = true
      return undefined
    }
    if (typeof value === 'string') return sanitizeText(value)
    if (typeof value === 'number') {
      if (Object.is(value, -0)) return 0
      if (!Number.isFinite(value)) {
        addWarning(warnings, 'number-normalized')
        return null
      }
      return value
    }
    if (typeof value === 'boolean' || value === null) return value
    if (Array.isArray(value)) {
      const out = []
      for (const item of value) {
        const v = walk(item, depth + 1)
        if (v !== undefined) out.push(v)
      }
      return out
    }
    if (typeof value === 'object') {
      const out = {}
      for (const key of Object.keys(value)) {
        if (FORBIDDEN_KEYS.has(key)) continue
        const v = walk(value[key], depth + 1)
        if (v !== undefined) out[key] = v
      }
      return out
    }
    return value
  }
  const result = walk(input, 0)
  if (tooLarge) {
    addWarning(warnings, 'input-too-large')
    return {}
  }
  return result
}

/** Read a raw `content` value (a string, an array of blocks, or absent). */
function contentOf(raw) {
  if (typeof raw === 'string') return { form: 'string', text: raw, blocks: [] }
  if (Array.isArray(raw)) {
    const blocks = []
    for (const b of raw) {
      if (b !== null && typeof b === 'object' && typeof b.type === 'string') blocks.push(b)
    }
    return { form: 'array', text: null, blocks }
  }
  return { form: 'none', text: null, blocks: [] }
}

/** The decoded text of a line's `message.content` (string or text blocks). */
function lineText(line) {
  const message = line !== null && typeof line === 'object' ? line.message : null
  const content = contentOf(message !== null && typeof message === 'object' ? message.content : undefined)
  if (content.form === 'string') return content.text
  if (content.form === 'array') {
    let out = ''
    for (const b of content.blocks) {
      if (b.type === 'text' && typeof b.text === 'string') out += b.text
    }
    return out
  }
  return ''
}

/** An omitted image block (default `import.keepImages` false; WP-14 wires 5b). */
function imageBlock(block) {
  const source = block !== null && typeof block === 'object' && block.source !== null && typeof block.source === 'object' ? block.source : {}
  return { type: 'image', mediaType: typeof source.media_type === 'string' ? source.media_type : null, bytesBase64: null, omitted: true }
}

/** Text and image blocks of a human prompt. */
function promptBlocks(content) {
  const blocks = []
  if (content.form === 'string') {
    blocks.push({ type: 'text', text: sanitizeText(content.text) })
  } else {
    for (const b of content.blocks) {
      if (b.type === 'text') blocks.push({ type: 'text', text: sanitizeText(b.text) })
      else if (b.type === 'image') blocks.push(imageBlock(b))
    }
  }
  return blocks
}

/** Text, tool_use and (optionally) reasoning blocks of an assistant line. */
function assistantBlocks(content, includeReasoning, warnings) {
  if (content.form === 'string') {
    return [{ type: 'text', text: sanitizeText(content.text) }]
  }
  const blocks = []
  for (const b of content.blocks) {
    if (b.type === 'text') {
      blocks.push({ type: 'text', text: sanitizeText(b.text) })
    } else if (b.type === 'tool_use') {
      blocks.push({ type: 'tool_use', callId: b.id, name: b.name, input: sanitizeInput(b.input, warnings) })
    } else if (b.type === 'thinking') {
      if (includeReasoning) {
        const text = typeof b.thinking === 'string' ? b.thinking : typeof b.text === 'string' ? b.text : ''
        blocks.push({ type: 'reasoning', text: sanitizeText(text) })
      } else {
        addWarning(warnings, 'thinking-dropped')
      }
    }
  }
  return blocks
}

/** Text and image parts of a tool-result (tool_reference/document wait for
 * `result-parts.js`, WP-21). */
function toolResultParts(content) {
  if (content.form === 'string') return [{ type: 'text', text: sanitizeText(content.text) }]
  const parts = []
  for (const b of content.blocks) {
    if (b.type === 'text') parts.push({ type: 'text', text: sanitizeText(b.text) })
    else if (b.type === 'image') parts.push(imageBlock(b))
  }
  return parts
}

/** True when a system-reminder notice is a linked-session status reminder. */
function isLinkedStatusReminder(text) {
  return text.replace(/^<[^>]*>\s*/, '').startsWith(LINKED_STATUS_PREFIX)
}

/** A synthesized result for a call whose result was never recorded. */
function syntheticResult(callId, tsMs, segment) {
  return {
    kind: 'tool_result', segment, id: `synthetic-${callId}`, tsMs, callId,
    isError: true, synthetic: true,
    blocks: [{ type: 'text', text: SYNTHETIC_RESULT_TEXT }],
    truncated: null, sidecar: null,
  }
}

/**
 * Pair tool calls with results (4 step 3): a missing result is synthesized, a
 * result with no call is dropped and counted `orphan-result`, and a call id
 * used twice gets `duplicate-call-id` with a renamed id and a synthetic result.
 * Returns the ordered entries; sets `interruptedTail` through `state`.
 */
function pairCalls(entries, state) {
  const resultsByCall = new Map()
  let lastAssistantIndex = -1
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (e.kind === 'assistant') lastAssistantIndex = i
    if (e.kind === 'tool_result') {
      if (!resultsByCall.has(e.callId)) resultsByCall.set(e.callId, [])
      resultsByCall.get(e.callId).push(e)
    }
  }

  const out = []
  const seen = new Map()
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (e.kind === 'tool_result') continue // placed by the pairing below
    out.push(e)
    if (e.kind !== 'assistant') continue
    for (const block of e.blocks) {
      if (block.type !== 'tool_use') continue
      const cid = block.callId
      const occurrence = seen.get(cid) ?? 0
      seen.set(cid, occurrence + 1)
      if (occurrence === 0) {
        const rs = resultsByCall.get(cid)
        if (rs !== undefined && rs.length > 0) {
          out.push(rs.shift())
        } else if (i === lastAssistantIndex) {
          out.push(syntheticResult(cid, e.tsMs, e.segment))
          state.interruptedTail = true
        } else {
          out.push(syntheticResult(cid, e.tsMs, e.segment))
        }
      } else {
        addWarning(state.warnings, 'duplicate-call-id')
        const renamed = `${cid}#${occurrence + 1}`
        block.callId = renamed
        out.push(syntheticResult(renamed, e.tsMs, e.segment))
        if (i === lastAssistantIndex) state.interruptedTail = true
      }
    }
  }
  for (const rs of resultsByCall.values()) {
    for (const r of rs) addWarning(state.warnings, 'orphan-result')
  }
  return out
}

/**
 * Turn a `ChainSelection` into a validated `NormalizedSession`.
 * @param {object} store - a `Store` (readLine, readSidecar).
 * @param {{folderKey: string, transcriptId: string}} ref
 * @param {object} tree - the scanned `TreeIndex`.
 * @param {{plan: object, picks: object[], warnings: object[]}} selection
 * @param {object} [opts] - `noticeKinds`, `includeReasoning`, `keepImages` (and,
 *   from WP-14, the `context.*` limits, `redact.mode`, `readSidecars`).
 * @returns {Promise<{ok: true, value: object} | {ok: false, code: string, message: string}>}
 */
export async function buildModel(store, ref, tree, selection, opts = {}) {
  const noticeKinds = Array.isArray(opts.noticeKinds) ? opts.noticeKinds : ['peer-message', 'user-unclassified']
  const noticeKindsSet = new Set(noticeKinds)
  const includeReasoning = opts.includeReasoning === true

  const warnings = new Map()
  for (const w of selection.warnings ?? []) addWarning(warnings, w.code, w.count)

  const entries = []
  const models = new Set()
  const versions = new Set()
  let firstAtMs = null
  let lastAtMs = null

  for (const pick of selection.picks) {
    const read = await store.readLine(ref, pick.node)
    if (!read.ok) return err('io-error', 'failed to read a transcript line')
    const line = read.value
    const tsMs = pick.node.tsMs ?? null
    if (tsMs !== null) {
      if (firstAtMs === null || tsMs < firstAtMs) firstAtMs = tsMs
      if (lastAtMs === null || tsMs > lastAtMs) lastAtMs = tsMs
    }
    if (typeof line.version === 'string') versions.add(line.version)
    const model = line !== null && typeof line === 'object' && line.message !== null && typeof line.message === 'object' && typeof line.message.model === 'string'
      ? line.message.model
      : null
    if (model !== null) models.add(model)

    const node = pick.node
    const segment = pick.segment

    if (node.type === 'assistant') {
      if (line.isApiErrorMessage === true) {
        addWarning(warnings, 'api-error-dropped')
        continue
      }
      const message = line.message ?? {}
      const messageId = typeof message.id === 'string' ? message.id : null
      const apiBlockIndex = typeof line.apiBlockIndex === 'number' ? line.apiBlockIndex : null
      const content = contentOf(message.content)
      entries.push({
        kind: 'assistant', segment, id: messageId ?? node.uuid, tsMs,
        apiMessageId: messageId, apiBlockIndex, model: typeof message.model === 'string' ? message.model : null,
        blocks: assistantBlocks(content, includeReasoning, warnings),
      })
      continue
    }

    if (node.type === 'attachment') {
      const attachment = line !== null && typeof line === 'object' ? line.attachment : null
      const attType = attachment !== null && typeof attachment === 'object' && typeof attachment.type === 'string' ? attachment.type : null
      if (attType === 'hook_blocking_error') addWarning(warnings, 'hook-blocked')
      else addWarning(warnings, `attachment-dropped:${attType ?? 'unknown'}`)
      continue
    }

    if (node.type === 'system') {
      addWarning(warnings, `system-dropped:${node.subtype ?? 'unknown'}`)
      continue
    }

    // A `user` line.
    const klass = classifyUser(line)
    const content = contentOf(line !== null && typeof line === 'object' && line.message !== null && typeof line.message === 'object' ? line.message.content : undefined)

    if (klass.class === 'summary') {
      entries.push({ kind: 'summary', segment, id: node.uuid, tsMs, text: sanitizeText(lineText(line)) })
    } else if (klass.class === 'tool_result') {
      const trBlock = content.blocks.find((b) => b.type === 'tool_result')
      const callId = trBlock !== undefined && typeof trBlock.tool_use_id === 'string' ? trBlock.tool_use_id : (klass.callId ?? null)
      const parts = trBlock !== undefined ? contentOf(trBlock.content) : contentOf(undefined)
      entries.push({
        kind: 'tool_result', segment, id: node.uuid, tsMs, callId,
        isError: trBlock !== undefined && trBlock.is_error === true, synthetic: false,
        blocks: toolResultParts(parts), truncated: null, sidecar: null,
      })
    } else if (klass.class === 'prompt') {
      entries.push({ kind: 'user', segment, id: node.uuid, tsMs, authority: 'user', blocks: promptBlocks(content) })
    } else if (klass.class === 'meta') {
      addWarning(warnings, 'meta-dropped')
    } else if (klass.class === 'sidechain') {
      // Sidechain lines are not conversational and never reach the picks; kept
      // defensively: nothing to count.
    } else {
      // A notice class: peer-message, system-reminder, user-unclassified, other.
      const noticeKind = klass.class
      if (!noticeKindsSet.has(noticeKind)) {
        addWarning(warnings, `notice-dropped:${noticeKind}`)
        continue
      }
      const text = sanitizeText(lineText(line))
      if (noticeKind === 'user-unclassified') addWarning(warnings, 'user-unclassified')
      entries.push({
        kind: 'notice', segment, id: node.uuid, tsMs, authority: 'none', noticeKind, text,
        statusReminder: noticeKind === 'system-reminder' && isLinkedStatusReminder(text),
      })
    }
  }

  // Keep only the latest linked-session status reminder when system-reminder is
  // enabled (section 3); the earlier ones are dropped and counted like every
  // other dropped system-reminder.
  {
    let keep = -1
    let total = 0
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].statusReminder === true) {
        total++
        keep = i
      }
    }
    if (total > 1) {
      const filtered = entries.filter((e, i) => e.statusReminder !== true || i === keep)
      entries.length = 0
      entries.push(...filtered)
      for (let i = 0; i < total - 1; i++) addWarning(warnings, 'notice-dropped:system-reminder')
    }
    for (const e of entries) delete e.statusReminder
  }

  // Merge the lines of one API assistant message by message.id (4 step 2).
  const merged = []
  const byApiId = new Map()
  for (const e of entries) {
    if (e.kind === 'assistant' && e.apiMessageId !== null && e.apiMessageId !== undefined) {
      const target = byApiId.get(e.apiMessageId)
      if (target !== undefined) {
        merged[target].parts.push({ apiBlockIndex: e.apiBlockIndex, blocks: e.blocks })
        continue
      }
      byApiId.set(e.apiMessageId, merged.length)
      e.parts = [{ apiBlockIndex: e.apiBlockIndex, blocks: e.blocks }]
      merged.push(e)
    } else {
      merged.push(e)
    }
  }
  for (const e of merged) {
    if (e.kind !== 'assistant' || e.parts === undefined) continue
    const allIndexed = e.parts.every((p) => p.apiBlockIndex !== null && p.apiBlockIndex !== undefined)
    const ordered = allIndexed ? e.parts.slice().sort((a, b) => a.apiBlockIndex - b.apiBlockIndex) : e.parts
    e.blocks = ordered.flatMap((p) => p.blocks)
    delete e.parts
    delete e.apiMessageId
    delete e.apiBlockIndex
  }

  // Pair tool calls with results.
  const state = { warnings, interruptedTail: false }
  const paired = pairCalls(merged, state)

  // An interrupted last turn: (b) the last entry is a human prompt.
  if (paired.length > 0 && paired[paired.length - 1].kind === 'user') state.interruptedTail = true

  // Tool census over the active context.
  const toolCounts = new Map()
  for (const e of paired) {
    if (e.kind !== 'assistant') continue
    for (const b of e.blocks) {
      if (b.type === 'tool_use' && typeof b.name === 'string') toolCounts.set(b.name, (toolCounts.get(b.name) ?? 0) + 1)
    }
  }
  const tools = [...toolCounts.entries()].map(([name, calls]) => ({ name, calls, mapped: 'unknown' }))

  let preservedCount = 0
  let postCount = 0
  for (const e of paired) {
    if (e.segment === 'preserved') preservedCount++
    else if (e.segment === 'post') postCount++
    delete e.segment // `segment` is an internal label, not a model field
  }

  const model = {
    schemaVersion: '1.1',
    source: {
      transcriptId: ref.transcriptId,
      storeKey: ref.folderKey,
      byteLength: tree.size,
      mtimeMs: Math.floor(tree.mtimeMs ?? 0),
      stable: tree.stable !== false,
      linesRead: tree.counts?.linesRead ?? 0,
      linesSkipped: Object.fromEntries(tree.counts?.skipped ?? []),
      clientVersions: [...versions].sort(),
    },
    identity: {
      title: null,
      titleSource: 'none',
      agentName: null,
      mode: null,
      cwdRecorded: null,
      cwdRelocated: null,
      models: [...models].sort(),
      firstAtMs,
      lastAtMs,
    },
    context: {
      mode: selection.plan.mode,
      summaryEntryId: selection.plan.summaryEntryId ?? null,
      compaction: selection.plan.compaction ?? null,
      spliceBasis: 'inferred',
      preservedCount,
      postCount,
      interruptedTail: state.interruptedTail,
      truncation: { entriesDropped: 0, bytesCut: 0, reasons: [] },
    },
    entries: paired,
    tools,
    links: tree.linkHints ?? [],
    diagnostics: { warnings: [...warnings.entries()].map(([code, count]) => ({ code, count })) },
  }

  const valid = validateModel(model)
  if (!valid.ok) return valid

  return ok(model)
}
