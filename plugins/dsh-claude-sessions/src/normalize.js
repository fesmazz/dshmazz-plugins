/**
 * normalize.js — buildModel (C5; context-reconstruction.md sections 3, 4, 5, 6,
 * 7).
 *
 * `buildModel(store, ref, tree, selection, opts)` turns the ordered picks of a
 * `selectChain` call into a validated `NormalizedSession`. It reads each picked
 * line once through the store, classifies it, drops and counts what the keep/
 * drop table excludes, merges the lines of one API assistant message by
 * `message.id`, pairs tool calls with results (synthesizing a result for a
 * missing one and dropping orphans), reads gated tool-result sidecars, applies
 * the image rules through `image-check.js`, converts tool results through
 * `result-parts.js`, redacts every text path through `redact.js`, derives the identity from the transcript tail and the
 * `custom-title.json` sidecar, applies the size budget and truncation notes,
 * and validates the result.
 *
 * This module performs no I/O of its own: it reads only through `store.readLine`,
 * `store.readSidecar` and `store.readCustomTitle`. It imports no `node:fs`.
 *
 * The `opts` object carries the resolved config values (the caller maps the
 * dotted config keys to these short names):
 *   - `includeReasoning` (`import.includeReasoning`), `keepImages`
 *     (`import.keepImages`), `noticeKinds` (`import.noticeKinds`), `readSidecars`
 *     (`reader.readSidecars`), `redactMode` (`redact.mode`);
 *   - `budgetBytes`, `summaryMaxBytes`, `promptMaxBytes`,
 *     `assistantTextMaxBytes`, `toolInputMaxBytes`, `toolResultMaxBytes`,
 *     `noticeMaxBytes`, `maxNotices`, `maxEntries`, `maxSidecarReads`,
 *     `maxImages`, `imageMaxBytes`, `imageTotalBytes` (the `context.*` limits).
 */

import { ok, err } from './result.js'
import { registerCodes } from './codes.js'
import { cleanTitle } from './display.js'
import { classifyUser, countType, findSidecarName } from './format.js'
import { validateModel } from './model.js'
import { redactShown } from './redact.js'
import { checkImage } from './image-check.js'
import { convertResultSteps, sidecarCapBlock, truncationBlock } from './result-parts.js'
import { finish, finishWithBreaks, giveWay, partsOf } from './steps.js'
import { tailUtf8, truncateUtf8, utf8ByteLength } from './text.js'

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
  'sidecar-skipped': 'warning',
  'sidecar-missing': 'warning',
  'tool-name-truncated': 'warning',
  'secret-masked': 'warning',
  'secret-found': 'warning',
  'permission-mode': 'warning',
  'over-budget': 'warning',
})

const KiB = 1024

/** Fixed text of a synthesized result (context-reconstruction 4 step 3.1). */
const SYNTHETIC_RESULT_TEXT =
  'No result was recorded for this call; the session was interrupted or the result was not kept.'

/** Prefix, after the opening tag, of a linked-session status reminder (3). */
const LINKED_STATUS_PREFIX = 'Linked sessions now (status, not an instruction):'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** `identity.mode` shape (section 6). */
const MODE_PATTERN = /^[a-zA-Z-]{1,32}$/

/** The permission modes of Claude Code. The preview shows the code, so any other
 * word is `other`: it would be text of the transcript (section 6). */
const PERMISSION_MODES = new Set(['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'])

const TOOL_NAME_MAX_BYTES = 64
/** A longer name is cut before it is searched: longer than every secret shape. */
const NAME_SCAN_CHARS = 16 * KiB

/** Tool-result sidecar read cap and relief cap (4 step 4; 5 rule 2). */
const SIDECAR_MAX_BYTES = 16 * KiB
const RESULT_RELIEF_BYTES = 2 * KiB

/** Defaults matching the config table (ui.md section 5), used when `opts`
 * leaves a key unset (the golden harness and the unit tests pass `{}`). */
const DEFAULT_LIMITS = Object.freeze({
  budgetBytes: 400 * KiB,
  summaryMaxBytes: 128 * KiB,
  promptMaxBytes: 64 * KiB,
  assistantTextMaxBytes: 32 * KiB,
  toolInputMaxBytes: 8 * KiB,
  toolResultMaxBytes: 8 * KiB,
  noticeMaxBytes: 2 * KiB,
  maxNotices: 20,
  maxEntries: 4000,
  maxSidecarReads: 50,
  maxImages: 20,
  imageMaxBytes: 1 * KiB * KiB,
  imageTotalBytes: 8 * KiB * KiB,
})

/** Bump a warning count in insertion order. */
function addWarning(warnings, code, count = 1) {
  warnings.set(code, (warnings.get(code) ?? 0) + count)
}

/** Read an option with a default (opts may be null/undefined). */
function pickOpt(opts, key, fallback) {
  const v = opts !== null && typeof opts === 'object' ? opts[key] : undefined
  return v === undefined || v === null ? fallback : v
}

/**
 * Sanitize one decoded string (4 step 5): remove NUL, normalize CRLF (and a
 * lone CR) to LF, and replace a lone surrogate with U+FFFD. Bidi and C0 control
 * characters stay in text bodies (the fence neutralizes them; section 8).
 */
export function sanitizeText(text) {
  if (typeof text !== 'string') return ''
  // Half characters first: without the NUL between them two could become one character.
  return text.toWellFormed().replace(/\r\n?/g, '\n').replaceAll('\0', '')
}

/** A name or id as model text, or null when there is none left. */
const cleanName = (value) => (typeof value === 'string' ? sanitizeText(value) : '') || null

/** A recorded directory, or null. A path is never repaired: without its bad
 * characters it would name another directory. */
const recordedPath = (value) => (typeof value === 'string' && !value.includes('\u0000') && value.isWellFormed() ? value : null)

/**
 * Redact one string and fold the counts into the warnings map as
 * `secret-masked:<class>` (`mask`) or `secret-found:<class>` (`warn`). The
 * matched text is never returned (5a, INV-7). Every text of a model passes here, so a
 * fence around it later can put no secret together.
 */
function redactString(text, mode, keyName, warnings) {
  const { text: out, counts } = redactShown(text, mode, { keyName })
  countSecrets(counts, mode, warnings)
  return out
}

/** One recorded text as model text, in steps because a line can hold many of them. */
function* cleanText(text, ctx) {
  const clean = sanitizeText(text)
  const masked = redactString(clean, ctx.redactMode, undefined, ctx.warnings)
  yield partsOf(clean)
  return masked
}

function countSecrets(counts, mode, warnings) {
  const prefix = mode === 'warn' ? 'secret-found:' : 'secret-masked:'
  for (const [cls, count] of counts) addWarning(warnings, prefix + cls, count)
}

/**
 * The names of the keys of one object after masking. A masked name that is taken
 * gets a number, so no value is lost; a key without a secret always keeps its name.
 */
function keyNames(object, mask) {
  const last = new Map()
  return (key) => {
    const masked = mask(key)
    if (masked === key) return key
    let n = (last.get(masked) ?? 0) + 1
    const named = () => (n === 1 ? masked : `${masked}#${n}`)
    while (Object.hasOwn(object, named())) n++
    last.set(masked, n)
    return named()
  }
}

/**
 * Rebuild a `tool_use` input as fresh plain objects (4 step 5 / AC-15):
 * `-0` becomes `0`, a non-finite number becomes null, another number that is no
 * safe integer becomes its decimal text, because the model holds no fractions
 * (architecture 6.2 invariant 6); both are counted `number-normalized`. The keys `__proto__`, `constructor` and `prototype`
 * are skipped (an escaped spelling in the raw JSON decodes to the same key and
 * is caught too). Depth is capped at 64 and the walk at 10,000 nodes; beyond
 * that the input becomes `{}` and `input-too-large` is counted. When
 * `redactMode` is given, every string value is redacted with its object key as
 * the `key-name` context, and a secret in a key itself is masked too (5a).
 */
export const sanitizeInput = (input, warnings, redactMode) => finish(inputSteps(input, warnings, redactMode))

function* inputSteps(input, warnings, redactMode) {
  let nodes = 0
  let tooLarge = false
  function* walk(value, depth, keyName) {
    if (tooLarge) return undefined
    nodes++
    if (nodes > 10000 || depth > 64) {
      tooLarge = true
      return undefined
    }
    if (typeof value === 'string') {
      const clean = sanitizeText(value)
      if (redactMode === undefined) return clean
      const masked = redactString(clean, redactMode, keyName, warnings)
      yield partsOf(clean)
      return masked
    }
    if (typeof value === 'number') {
      if (Object.is(value, -0)) return 0
      if (!Number.isFinite(value)) {
        addWarning(warnings, 'number-normalized')
        return null
      }
      if (!Number.isSafeInteger(value)) {
        addWarning(warnings, 'number-normalized')
        return String(value)
      }
      return value
    }
    if (typeof value === 'boolean' || value === null) return value
    if (Array.isArray(value)) {
      const out = []
      for (const item of value) {
        const v = yield* walk(item, depth + 1, undefined)
        if (v !== undefined) out.push(v)
      }
      return out
    }
    if (typeof value === 'object') {
      const out = {}
      const nameOf = keyNames(value, (key) => (redactMode === undefined ? key : redactString(key, redactMode, undefined, warnings)))
      for (const k of Object.keys(value)) {
        if (FORBIDDEN_KEYS.has(k)) continue
        const v = yield* walk(value[k], depth + 1, k)
        if (v !== undefined) out[nameOf(k)] = v
        yield partsOf(k)
      }
      return out
    }
    return value
  }
  const result = yield* walk(input, 0, undefined)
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

/**
 * One image block (5b): omitted by default (`import.keepImages` false). When
 * kept, the block passes `checkImage` (type allowlist, magic bytes, dimensions
 * and caps) and the running counters advance; a refusal is counted by its code
 * and the image is omitted.
 */
function imageBlock(block, ctx) {
  const source = block !== null && typeof block === 'object' && block.source !== null && typeof block.source === 'object' ? block.source : {}
  const mediaType = cleanName(source.media_type)
  const bytesBase64 = typeof source.data === 'string' ? source.data : ''
  if (!ctx.keepImages) {
    return { type: 'image', mediaType, bytesBase64: null, omitted: true }
  }
  const checked = checkImage({ mediaType, bytesBase64 }, ctx.imageLimits, ctx.imageState)
  if (!checked.ok) {
    addWarning(ctx.warnings, checked.code)
    return { type: 'image', mediaType, bytesBase64: null, omitted: true }
  }
  ctx.imageState = checked.state
  return { type: 'image', mediaType: checked.value.mediaType, bytesBase64: checked.value.bytesBase64, omitted: false }
}

/** Text and image blocks of a human prompt. */
function* promptBlocks(content, ctx) {
  const blocks = []
  if (content.form === 'string') {
    blocks.push({ type: 'text', text: yield* cleanText(content.text, ctx) })
  } else {
    for (const b of content.blocks) {
      if (b.type === 'text') blocks.push({ type: 'text', text: yield* cleanText(b.text, ctx) })
      else if (b.type === 'image') blocks.push(imageBlock(b, ctx))
    }
  }
  return blocks
}

/** Text, tool_use and (optionally) reasoning blocks of an assistant line. */
function* assistantBlocks(content, ctx) {
  if (content.form === 'string') {
    return [{ type: 'text', text: yield* cleanText(content.text, ctx) }]
  }
  const blocks = []
  for (const b of content.blocks) {
    if (b.type === 'text') {
      blocks.push({ type: 'text', text: yield* cleanText(b.text, ctx) })
    } else if (b.type === 'tool_use') {
      const callId = cleanName(b.id)
      if (callId === null || callId !== b.id) ctx.badIds++
      // No result can belong to a call without an id.
      if (callId === null) continue
      blocks.push({ type: 'tool_use', callId, name: toolName(b.name, ctx), input: yield* inputSteps(b.input, ctx.warnings, ctx.redactMode) })
    } else if (b.type === 'thinking') {
      if (ctx.includeReasoning) {
        const text = typeof b.thinking === 'string' ? b.thinking : typeof b.text === 'string' ? b.text : ''
        blocks.push({ type: 'reasoning', text: yield* cleanText(text, ctx) })
      } else {
        addWarning(ctx.warnings, 'thinking-dropped')
      }
    }
  }
  return blocks
}

/**
 * A recorded name of a tool or a model as model text, or null when there is none left.
 * Names are shown before the user agrees, like titles, so a secret in one is masked
 * whatever `redact.mode` says. Each name is counted once.
 */
function shownName(value, ctx) {
  if (typeof value !== 'string') return null
  const recorded = value.slice(0, NAME_SCAN_CHARS)
  if (!ctx.names.has(recorded)) {
    const { text, counts } = redactShown(sanitizeText(recorded), 'mask', { isName: true })
    countSecrets(counts, ctx.redactMode, ctx.warnings)
    ctx.names.set(recorded, text || null)
  }
  return ctx.names.get(recorded)
}

/** The name of a tool, masked and then cut (T-20/AC-09). */
function toolName(name, ctx) {
  const shown = shownName(name, ctx) ?? ''
  const cut = truncateUtf8(shown, TOOL_NAME_MAX_BYTES)
  if (cut !== shown) addWarning(ctx.warnings, 'tool-name-truncated')
  return cut
}

/** Convert one recorded tool-result content (tool-mapping 4) with the cleaning,
 * image limits and running counters of this build. */
function* toolResultBlocks(content, ctx) {
  const { blocks, imageState } = yield* convertResultSteps(content, {
    clean: (text) => redactString(sanitizeText(text), ctx.redactMode, undefined, ctx.warnings),
    cleanName: (name) => shownName(name, ctx),
    warn: (code) => addWarning(ctx.warnings, code),
    keepImages: ctx.keepImages,
    imageLimits: ctx.imageLimits,
    imageState: ctx.imageState,
  })
  ctx.imageState = imageState
  return blocks
}

/** The cleaned text the tool itself wrote, without the placeholders of other
 * parts: only recorded text can point to a sidecar. Blocks and parts align. */
function recordedText(content, blocks) {
  if (typeof content === 'string') return blocks[0].text
  const parts = Array.isArray(content) ? content : [content]
  const own = blocks.filter((_, i) => parts[i]?.type === 'text')
  return own.map((b) => b.text ?? '').join('')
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
 * Build one tool-result entry, reading its sidecar when the text is a
 * `tool-results/<name>.txt` pointer and `reader.readSidecars` is on (4 step 4;
 * G12). Off (default): the in-line text is kept and `sidecar-skipped` counted.
 */
async function toolResultEntry(store, ref, node, segment, tsMs, callId, isError, content, ctx) {
  let blocks = await finishWithBreaks(toolResultBlocks(content, ctx))
  const name = findSidecarName(recordedText(content, blocks).trim())
  let truncated = null
  let sidecar = null

  if (name !== null) {
    if (!ctx.readSidecars || ctx.sidecarReads >= ctx.maxSidecarReads) {
      addWarning(ctx.warnings, 'sidecar-skipped')
    } else {
      ctx.sidecarReads++
      const read = await store.readSidecar(ref, name, { maxBytes: SIDECAR_MAX_BYTES })
      if (!read.ok) {
        addWarning(ctx.warnings, 'sidecar-missing')
      } else {
        sidecar = `tool-results/${name}`
        blocks = [{ type: 'text', text: redactString(sanitizeText(read.value.text), ctx.redactMode, undefined, ctx.warnings) }]
        // The store reports only that the sidecar exceeded the cap, not its
        // size, so `originalBytes` is a lower bound and the note says so.
        if (read.value.truncated) {
          truncated = { originalBytes: SIDECAR_MAX_BYTES }
          blocks.push(sidecarCapBlock(SIDECAR_MAX_BYTES))
        }
      }
    }
  }

  return {
    kind: 'tool_result', segment, id: node.uuid, tsMs, callId,
    isError, synthetic: false, blocks, truncated, sidecar,
    sidecarSkipped: name !== null && sidecar === null, // internal label for the truncation note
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
        // A recorded id can look like a renamed one.
        let n = occurrence + 1
        while (seen.has(`${cid}#${n}`)) n++
        const renamed = `${cid}#${n}`
        seen.set(cid, n)
        seen.set(renamed, 1)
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
 * Give an entry a new id when an earlier entry has the same one. The ids come from
 * three sources (line uuids, API message ids, ids made here), which can collide.
 * @returns {number} how many ids were changed.
 */
function makeIdsUnique(entries) {
  const last = new Map()
  let changed = 0
  for (const entry of entries) {
    const { id } = entry
    if (!last.has(id)) {
      last.set(id, 1)
      continue
    }
    let n = last.get(id) + 1
    while (last.has(`${id}#${n}`)) n++
    last.set(id, n)
    entry.id = `${id}#${n}`
    last.set(entry.id, 1)
    changed++
  }
  return changed
}

// ---- size budget and truncation (section 5) ----

/** Bytes of one entry's text, UTF-8 (the `context.budgetBytes` denominator). */
function entryBytes(e) {
  if (e.kind === 'summary' || e.kind === 'notice') return utf8ByteLength(typeof e.text === 'string' ? e.text : '')
  let total = 0
  for (const b of e.blocks ?? []) {
    if (b.type === 'text' || b.type === 'reasoning') total += utf8ByteLength(typeof b.text === 'string' ? b.text : '')
    else if (b.type === 'tool_use') total += utf8ByteLength(JSON.stringify(b.input ?? {})) + utf8ByteLength(typeof b.name === 'string' ? b.name : '')
  }
  return total
}

/** Keep the entries that pass, in place and in one pass over a list of any length. */
function keepEntries(entries, isKept) {
  let length = 0
  for (const e of entries) if (isKept(e)) entries[length++] = e
  entries.length = length
}

/** Cut one text of `size` bytes to the first 75% + last 25% of `cap` with an omission
 * note (5 rule 1); accumulates `bytesCut`. The caller records the reason. */
function cutText(text, size, cap, truncation) {
  const first = Math.floor(cap * 0.75)
  const last = cap - first
  const head = truncateUtf8(text, first)
  const tail = tailUtf8(text, last)
  const omitted = size - utf8ByteLength(head) - utf8ByteLength(tail)
  truncation.bytesCut += omitted
  return `${head}\n[${omitted} bytes omitted by the import]\n${tail}`
}

/** Cut one text to a cap with a reason, or return it unchanged. */
function capTextBlock(text, cap, truncation, reason, size = utf8ByteLength(text)) {
  if (size <= cap) return text
  truncation.reasons.add(reason)
  return cutText(text, size, cap, truncation)
}

/**
 * Cut one text block of a tool result. The first cut records the uncut size and
 * appends the truncation note, so in a result with `truncated` set the last
 * block is always that note; the note itself is never cut.
 * @returns {number} by how many bytes the entry changed.
 */
function capResultBlock(entry, block, cap, truncation, reason) {
  const isNote = entry.truncated !== null && block === entry.blocks.at(-1)
  const before = isNote ? 0 : utf8ByteLength(block.text)
  if (isNote || before <= cap) return 0
  const originalBytes = entry.truncated === null ? entryBytes(entry) : null
  block.text = capTextBlock(block.text, cap, truncation, reason, before)
  const change = utf8ByteLength(block.text) - before
  if (originalBytes === null) return change
  const note = truncationBlock(originalBytes, entry.sidecarSkipped === true)
  entry.truncated = { originalBytes }
  entry.blocks.push(note)
  return change + utf8ByteLength(note.text)
}

/** Shorten every string over `maxStrBytes` in a tool input (5 rule 1). */
function shortenStrings(value, maxStrBytes, truncation, reason) {
  if (typeof value === 'string') return capTextBlock(value, maxStrBytes, truncation, reason)
  if (Array.isArray(value)) return value.map((v) => shortenStrings(v, maxStrBytes, truncation, reason))
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const k of Object.keys(value)) out[k] = shortenStrings(value[k], maxStrBytes, truncation, reason)
    return out
  }
  return value
}

/** Per-block caps for one entry (5 rule 1, always applied). */
function capEntryBlocks(entry, limits, truncation) {
  if (entry.kind === 'summary') {
    entry.text = capTextBlock(typeof entry.text === 'string' ? entry.text : '', limits.summaryMaxBytes, truncation, 'block-cap')
  } else if (entry.kind === 'notice') {
    const cap = entry.noticeKind === 'user-unclassified' ? limits.promptMaxBytes : limits.noticeMaxBytes
    entry.text = capTextBlock(typeof entry.text === 'string' ? entry.text : '', cap, truncation, 'block-cap')
  } else {
    for (const b of entry.blocks ?? []) {
      if (b.type === 'text' && entry.kind === 'tool_result') {
        capResultBlock(entry, b, limits.toolResultMaxBytes, truncation, 'block-cap')
      } else if (b.type === 'text') {
        const cap = entry.kind === 'assistant' ? limits.assistantTextMaxBytes : limits.promptMaxBytes
        b.text = capTextBlock(typeof b.text === 'string' ? b.text : '', cap, truncation, 'block-cap')
      } else if (b.type === 'reasoning') {
        b.text = capTextBlock(typeof b.text === 'string' ? b.text : '', limits.assistantTextMaxBytes, truncation, 'block-cap')
      } else if (b.type === 'tool_use' && utf8ByteLength(JSON.stringify(b.input ?? {})) > limits.toolInputMaxBytes) {
        b.input = shortenStrings(b.input, 512, truncation, 'block-cap')
      }
    }
  }
}

/** The index of the start of each turn (a `user` entry). */
function turnStarts(entries) {
  const starts = []
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].kind === 'user') starts.push(i)
  }
  return starts
}

/**
 * Keep the newest `maxNotices` notices. A `user-unclassified` one is no notice of
 * Claude Code and is never dropped here.
 */
function dropNotices(entries, maxNotices, warnings) {
  const dropped = new Set()
  let count = 0
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.kind !== 'notice' || e.noticeKind === 'user-unclassified' || ++count <= maxNotices) continue
    addWarning(warnings, `notice-dropped:${e.noticeKind}`)
    dropped.add(e)
  }
  if (dropped.size > 0) keepEntries(entries, (e) => !dropped.has(e))
}

/**
 * Cut tool results to 2 KiB, the oldest first, until the total is within the budget
 * (5 rule 2). `sizes` holds the bytes of each entry and is kept up to date: to count
 * the whole list again after each cut is quadratic and stops the Host for seconds.
 * @returns {number} the new total.
 */
function* shrinkResults(entries, sizes, total, budgetBytes, truncation) {
  for (let i = 0; i < entries.length && total > budgetBytes; i++) {
    const e = entries[i]
    if (e.kind !== 'tool_result') continue
    yield
    for (const b of e.blocks) {
      if (b.type !== 'text') continue
      const change = capResultBlock(e, b, RESULT_RELIEF_BYTES, truncation, 'result-cap')
      sizes[i] += change
      total += change
      if (total <= budgetBytes) break
    }
  }
  return total
}

/**
 * Drop whole turns from the oldest end while over budget or over the entry cap
 * (5 rule 3): preserved turns first, then post (both are the oldest-first
 * order of the list), never the summary and never the last turn. Fills
 * `entriesDropped` and the `turn-drop` / `max-entries` reasons. The turns are only
 * counted in the loop and are taken out at once.
 */
function dropTurns(entries, sizes, total, limits, truncation) {
  const starts = turnStarts(entries)
  let count = entries.length
  let turn = 0
  for (; turn < starts.length - 1; turn++) {
    const overBudget = total > limits.budgetBytes
    const overEntries = count > limits.maxEntries
    if (!overBudget && !overEntries) break
    for (let i = starts[turn]; i < starts[turn + 1]; i++) total -= sizes[i]
    count -= starts[turn + 1] - starts[turn]
    if (overBudget) truncation.reasons.add('turn-drop')
    if (overEntries) truncation.reasons.add('max-entries')
  }
  if (turn === 0) return
  truncation.entriesDropped += entries.splice(starts[0], starts[turn] - starts[0]).length
}

/** Byte total of the newest turn (the last `user` entry to the end). */
function lastTurnBytes(entries) {
  const starts = turnStarts(entries)
  if (starts.length === 0) return 0
  let total = 0
  for (let i = starts[starts.length - 1]; i < entries.length; i++) total += entryBytes(entries[i])
  return total
}

/** Last resort (5 rule 4): cut the last turn's blocks to half caps and flag
 * `over-budget` if the last turn alone still exceeds the budget. */
function cutLastTurn(entries, limits, truncation, warnings) {
  const starts = turnStarts(entries)
  if (starts.length === 0) return
  const half = {
    ...limits,
    summaryMaxBytes: Math.floor(limits.summaryMaxBytes / 2),
    promptMaxBytes: Math.floor(limits.promptMaxBytes / 2),
    assistantTextMaxBytes: Math.floor(limits.assistantTextMaxBytes / 2),
    toolResultMaxBytes: Math.floor(limits.toolResultMaxBytes / 2),
    noticeMaxBytes: Math.floor(limits.noticeMaxBytes / 2),
  }
  for (let i = starts[starts.length - 1]; i < entries.length; i++) capEntryBlocks(entries[i], half, truncation)
  if (lastTurnBytes(entries) > limits.budgetBytes) addWarning(warnings, 'over-budget')
}

/**
 * Apply the size budget (section 5): per-block caps, the notice-count cap, tool
 * results to 2 KiB, whole-turn drops, the `maxEntries` cap and the last resort.
 * Mutates `entries` and fills `truncation`. In steps, for `finishWithBreaks`.
 */
function* applyBudget(entries, limits, warnings, truncation) {
  // 1. Per-block caps (always).
  for (const e of entries) {
    capEntryBlocks(e, limits, truncation)
    yield
  }

  // Notice-count cap (3): at most `maxNotices` non-user-unclassified notices.
  dropNotices(entries, limits.maxNotices, warnings)

  // 2. Tool results to 2 KiB, oldest first, until within budget.
  const sizes = entries.map(entryBytes)
  const total = yield* shrinkResults(entries, sizes, sizes.reduce((sum, size) => sum + size, 0), limits.budgetBytes, truncation)

  // 3. Drop oldest whole turns (budget and entry-count relief).
  dropTurns(entries, sizes, total, limits, truncation)

  // A notice after the summary records the dropped entries.
  if (truncation.entriesDropped > 0) {
    const at = entries.length > 0 && entries[0].kind === 'summary' ? 1 : 0
    entries.splice(at, 0, {
      kind: 'notice', id: 'truncation-notice', tsMs: null, authority: 'none',
      noticeKind: 'other',
      text: `${truncation.entriesDropped} earlier entries from this conversation are not included; the full history exists in the source transcript`,
    })
  }

  // 4. Last resort: the last turn alone still exceeds the budget.
  if (lastTurnBytes(entries) > limits.budgetBytes) cutLastTurn(entries, limits, truncation, warnings)
}

/**
 * Derive the identity (section 6): title order, agent name, mode, cwd. The text of a
 * prompt is never a title, because titles are shown before the user agrees (AC-16). Titles and
 * agent names reach the model provider and the session list, so secrets in them are
 * masked whatever `redact.mode` says (T-14). `cleanTitle` does it before the cut:
 * afterwards no pattern finds the part that is left.
 */
async function deriveIdentity(store, ref, tree, warnings) {
  const latest = tree.latest ?? {}
  const sidecar = await store.readCustomTitle(ref)
  const sidecarTitle = sidecar.ok ? sidecar.value : null

  const titleCandidates = [
    [sidecarTitle, 'custom-title'],
    [latest.customTitle?.value, 'custom-title'],
    [latest.agentName?.value, 'agent-name'],
  ]
  let title = null
  let titleSource = 'none'
  for (const [value, source] of titleCandidates) {
    const normalized = cleanTitle(value)
    if (normalized !== null) {
      title = normalized
      titleSource = source
      break
    }
  }

  const agentName = cleanTitle(latest.agentName?.value)

  const modeRaw = latest.mode?.value
  const mode = typeof modeRaw === 'string' && MODE_PATTERN.test(modeRaw) ? modeRaw : null

  const permissionRaw = latest.permissionMode?.value
  if (typeof permissionRaw === 'string') {
    addWarning(warnings, `permission-mode:${PERMISSION_MODES.has(permissionRaw) ? permissionRaw : 'other'}`)
  }

  return {
    title, titleSource, agentName, mode,
    cwdRecorded: recordedPath(latest.cwd?.value),
    cwdRelocated: recordedPath(latest.relocatedCwd?.value),
  }
}

/**
 * Turn a `ChainSelection` into a validated `NormalizedSession`.
 * @param {object} store - a `Store` (readLine, readSidecar, readCustomTitle).
 * @param {{folderKey: string, transcriptId: string}} ref
 * @param {object} tree - the scanned `TreeIndex`.
 * @param {{plan: object, picks: object[], warnings: object[]}} selection
 * @param {object} [opts] - resolved config values (see the module header).
 * @returns {Promise<{ok: true, value: object} | {ok: false, code: string, message: string}>}
 */
export async function buildModel(store, ref, tree, selection, opts = {}) {
  const noticeKinds = Array.isArray(pickOpt(opts, 'noticeKinds', ['peer-message', 'user-unclassified']))
    ? pickOpt(opts, 'noticeKinds', ['peer-message', 'user-unclassified'])
    : ['peer-message', 'user-unclassified']
  const noticeKindsSet = new Set(noticeKinds)
  const includeReasoning = pickOpt(opts, 'includeReasoning', false) === true
  const keepImages = pickOpt(opts, 'keepImages', false) === true
  const readSidecars = pickOpt(opts, 'readSidecars', false) === true
  const redactMode = pickOpt(opts, 'redactMode', 'mask') === 'warn' ? 'warn' : 'mask'

  const limits = {
    budgetBytes: pickOpt(opts, 'budgetBytes', DEFAULT_LIMITS.budgetBytes),
    summaryMaxBytes: pickOpt(opts, 'summaryMaxBytes', DEFAULT_LIMITS.summaryMaxBytes),
    promptMaxBytes: pickOpt(opts, 'promptMaxBytes', DEFAULT_LIMITS.promptMaxBytes),
    assistantTextMaxBytes: pickOpt(opts, 'assistantTextMaxBytes', DEFAULT_LIMITS.assistantTextMaxBytes),
    toolInputMaxBytes: pickOpt(opts, 'toolInputMaxBytes', DEFAULT_LIMITS.toolInputMaxBytes),
    toolResultMaxBytes: pickOpt(opts, 'toolResultMaxBytes', DEFAULT_LIMITS.toolResultMaxBytes),
    noticeMaxBytes: pickOpt(opts, 'noticeMaxBytes', DEFAULT_LIMITS.noticeMaxBytes),
    maxNotices: pickOpt(opts, 'maxNotices', DEFAULT_LIMITS.maxNotices),
    maxEntries: pickOpt(opts, 'maxEntries', DEFAULT_LIMITS.maxEntries),
    maxSidecarReads: pickOpt(opts, 'maxSidecarReads', DEFAULT_LIMITS.maxSidecarReads),
    maxImages: pickOpt(opts, 'maxImages', DEFAULT_LIMITS.maxImages),
    imageMaxBytes: pickOpt(opts, 'imageMaxBytes', DEFAULT_LIMITS.imageMaxBytes),
    imageTotalBytes: pickOpt(opts, 'imageTotalBytes', DEFAULT_LIMITS.imageTotalBytes),
  }

  const warnings = new Map()
  for (const w of selection.warnings ?? []) addWarning(warnings, w.code, w.count)

  const ctx = {
    redactMode,
    warnings,
    includeReasoning,
    keepImages,
    imageLimits: { imageMaxBytes: limits.imageMaxBytes, maxImages: limits.maxImages, imageTotalBytes: limits.imageTotalBytes },
    imageState: { kept: 0, totalBytes: 0 },
    readSidecars,
    maxSidecarReads: limits.maxSidecarReads,
    sidecarReads: 0,
    badIds: 0,
    /** Recorded names of tools and models, and how they are shown. */
    names: new Map(),
  }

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
    const version = cleanName(line.version)
    if (version !== null) versions.add(version)
    const model = shownName(line.message?.model, ctx)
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
      const shownId = cleanName(messageId)
      if (shownId !== messageId) ctx.badIds++
      const content = contentOf(message.content)
      const blocks = await finishWithBreaks(assistantBlocks(content, ctx))
      entries.push({
        kind: 'assistant', segment, id: shownId ?? node.uuid, tsMs,
        apiMessageId: messageId, apiBlockIndex, model,
        blocks,
      })
      continue
    }

    if (node.type === 'attachment') {
      const attachment = line !== null && typeof line === 'object' ? line.attachment : null
      const attType = cleanName(attachment?.type)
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
      entries.push({ kind: 'summary', segment, id: node.uuid, tsMs, text: redactString(sanitizeText(lineText(line)), redactMode, undefined, warnings) })
    } else if (klass.class === 'tool_result') {
      const trBlock = content.blocks.find((b) => b.type === 'tool_result')
      const callId = cleanName(trBlock?.tool_use_id) ?? cleanName(klass.callId)
      entries.push(await toolResultEntry(store, ref, node, segment, tsMs, callId, trBlock?.is_error === true, trBlock?.content, ctx))
    } else if (klass.class === 'prompt') {
      entries.push({ kind: 'user', segment, id: node.uuid, tsMs, authority: 'user', blocks: await finishWithBreaks(promptBlocks(content, ctx)) })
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
      const text = redactString(sanitizeText(lineText(line)), redactMode, undefined, warnings)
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
      const latest = entries[keep]
      keepEntries(entries, (e) => e.statusReminder !== true || e === latest)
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
    if (e.kind === 'assistant') {
      delete e.apiMessageId
      delete e.apiBlockIndex
    }
    if (e.kind !== 'assistant' || e.parts === undefined) continue
    const allIndexed = e.parts.every((p) => p.apiBlockIndex !== null && p.apiBlockIndex !== undefined)
    const ordered = allIndexed ? e.parts.slice().sort((a, b) => a.apiBlockIndex - b.apiBlockIndex) : e.parts
    e.blocks = ordered.flatMap((p) => p.blocks)
    delete e.parts
  }

  // Pair tool calls with results.
  const state = { warnings, interruptedTail: false }
  const paired = pairCalls(merged, state)

  // An interrupted last turn: (b) the last entry is a human prompt.
  if (paired.length > 0 && paired[paired.length - 1].kind === 'user') state.interruptedTail = true

  // Size budget and truncation notes (section 5).
  const truncation = { entriesDropped: 0, bytesCut: 0, reasons: new Set() }
  await finishWithBreaks(applyBudget(paired, limits, warnings, truncation))
  truncation.reasons = [...truncation.reasons]

  // Identity from the transcript tail and the title sidecar (section 6).
  const identity = await deriveIdentity(store, ref, tree, warnings)

  // Tool census over the active context.
  const toolCounts = new Map()
  for (const e of paired) {
    if (e.kind !== 'assistant') continue
    for (const b of e.blocks) {
      if (b.type === 'tool_use' && typeof b.name === 'string') toolCounts.set(b.name, (toolCounts.get(b.name) ?? 0) + 1)
    }
  }
  // `mapped` stays `unknown` here: the table is in C4, a layer above this one
  // (architecture 4.1), so the caller fills it from `classify(name).disposition`.
  const tools = [...toolCounts.entries()].map(([name, calls]) => ({ name, calls, mapped: 'unknown' }))

  let preservedCount = 0
  let postCount = 0
  for (const e of paired) {
    if (e.segment === 'preserved') preservedCount++
    else if (e.segment === 'post') postCount++
    delete e.segment // internal labels, not model fields
    delete e.sidecarSkipped
  }

  const skipped = new Map(tree.counts?.skipped ?? [])
  for (let n = ctx.badIds + makeIdsUnique(paired); n > 0; n--) countType(skipped, 'bad-id')

  const { compaction } = selection.plan
  const model = {
    schemaVersion: '1.1',
    source: {
      transcriptId: ref.transcriptId,
      storeKey: ref.folderKey,
      byteLength: tree.size,
      mtimeMs: Math.floor(tree.mtimeMs ?? 0),
      stable: tree.stable !== false,
      linesRead: tree.counts?.linesRead ?? 0,
      linesSkipped: Object.fromEntries(skipped),
      clientVersions: [...versions].sort(),
    },
    identity: {
      title: identity.title,
      titleSource: identity.titleSource,
      agentName: identity.agentName,
      mode: identity.mode,
      cwdRecorded: identity.cwdRecorded,
      cwdRelocated: identity.cwdRelocated,
      models: [...models].sort(),
      firstAtMs,
      lastAtMs,
    },
    context: {
      mode: selection.plan.mode,
      summaryEntryId: selection.plan.summaryEntryId ?? null,
      compaction: compaction ? { ...compaction, trigger: cleanName(compaction.trigger) } : null,
      spliceBasis: 'inferred',
      preservedCount,
      postCount,
      interruptedTail: state.interruptedTail,
      truncation,
    },
    entries: paired,
    tools,
    links: tree.linkHints ?? [],
    diagnostics: { warnings: [...warnings.entries()].map(([code, count]) => ({ code, count })) },
  }

  await giveWay()
  const valid = validateModel(model)
  if (!valid.ok) return valid

  return ok(model)
}
