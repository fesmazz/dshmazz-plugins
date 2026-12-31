/**
 * reader.js — streaming scan, node table, resume and read-by-offset (C1;
 * transcript-reader.md 3).
 *
 * `scan` streams a transcript once with bounded memory into a `TreeIndex`
 * (offsets and metadata only; line bodies are never kept), honouring the line,
 * file, node and time caps and an `AbortSignal`. A scan may resume from a
 * previous `TreeIndex` when the file only grew and its head is unchanged.
 * `readLine` re-reads one line by offset and re-checks its `uuid` so a stale
 * index is caught. `probeHeads` reads only the head window of many transcripts
 * for the linked-session reverse index.
 *
 * No `node:fs` here: every read goes through the injected seam. The node
 * `flags` bit set equals `context.js` FLAGS (the values are pinned by the
 * reader spec's interface block); it is re-declared here because this module
 * is the C1 producer and must not depend upward on C2.
 */

import { createHash } from 'node:crypto'
import { err, isErr, ok } from './result.js'
import { registerCodes } from './codes.js'
import { isValidFolderKey, isValidId } from './paths.js'
import {
  KNOWN_TYPES, countType, sanitizeId, sanitizeType, classifyUser,
  parseCompactMetadata, extractLinkHints,
} from './format.js'

registerCodes('reader', {
  'file-too-large': 'error',
  'too-many-nodes': 'error',
  'scan-timeout': 'error',
  'aborted': 'error',
  'stale-index': 'error',
  'rescan': 'warning',
})

/** Node `flags` bit set (transcript-reader.md interfaces; equals `context.js`). */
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

/** Scan-time head fingerprint: SHA-256 of the first ≤4096 bytes, 16 hex chars. */
const HEAD_FINGERPRINT_BYTES = 4096
const HEAD_FINGERPRINT_CHARS = 16
/** Probe-time head fingerprint (LS-V8): SHA-256 of the head window, 32 hex chars. */
const PROBE_FINGERPRINT_CHARS = 32
/** Side-data census caps (reader spec 3.3). */
const MAX_VERSIONS = 64
const MAX_MODELS = 32
const MAX_PROBE_LINES = 200

const NEWLINE = 0x0a
const CARRIAGE_RETURN = 0x0d

/** Parse an observed ISO-8601 `timestamp` to milliseconds, or null. */
export function parseTs(value) {
  if (typeof value !== 'string' || value.length === 0) return null
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? null : ms
}

/** A `Ref` to its store segments, or a typed `bad-ref`. */
export function refSegments(ref) {
  if (ref === null || typeof ref !== 'object' || Array.isArray(ref)) return err('bad-ref', 'bad reference')
  const { folderKey, transcriptId } = ref
  if (!isValidFolderKey(folderKey)) return err('bad-ref', 'bad reference')
  if (!isValidId(transcriptId)) return err('bad-ref', 'bad reference')
  return ok([folderKey, `${transcriptId}.jsonl`])
}

/** True when a parsed line is a conversation-like line (user or assistant). */
function isConversationLike(type) {
  return type === 'user' || type === 'assistant'
}

/** True when `message.content` carries at least one `tool_use` block. */
function hasToolUse(obj) {
  const message = obj.message
  if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) return false
  return message.content.some((block) => block !== null && typeof block === 'object' && block.type === 'tool_use')
}

/** Read a node id, counting `bad-id` when the raw value was present but invalid. */
function readNodeId(obj, key, skipped) {
  const raw = obj[key]
  if (raw === undefined || raw === null) return null
  const id = sanitizeId(raw)
  if (id === null) countType(skipped, 'bad-id')
  return id
}

/** Read a string key, or null. */
function stringKey(obj, key) {
  const value = obj[key]
  return typeof value === 'string' ? value : null
}

/**
 * Split one window of transcript bytes into complete lines.
 *
 * `buffer` holds `[windowStart, windowEnd)` of the file. For a head window
 * (`head`), the trailing segment without a newline is incomplete and dropped.
 * For a tail window, the first segment is partial and dropped unless the
 * window starts at file offset 0. Returns `{ lines, partial }` where `lines`
 * is `[{ start, length, text }]` (start/length are file offsets) and `partial`
 * is true when the window yielded no complete line.
 */
export function parseLines({ buffer, windowStart, windowEnd, size, head }) {
  const lines = []
  let lineStart = 0
  for (let i = 0; i < buffer.length; i++) {
    if (buffer[i] !== NEWLINE) continue
    // A complete line is [lineStart, i). For a tail window the first segment
    // is partial unless the window itself starts at file offset 0.
    if (!head && windowStart > 0 && lineStart === 0) {
      lineStart = i + 1
      continue
    }
    const start = windowStart + lineStart
    const length = i - lineStart
    let text = buffer.toString('utf8', lineStart, i)
    if (text.endsWith('\r')) text = text.slice(0, -1)
    lines.push({ start, length, text })
    lineStart = i + 1
  }
  return { lines, partial: lines.length === 0, end: windowStart + lineStart }
}

/** SHA-256 hex of `buffer`, truncated to `chars` characters. */
function fingerprint(buffer, chars) {
  return createHash('sha256').update(buffer).digest('hex').slice(0, chars)
}

/**
 * Parse the complete lines of a window into transcript objects, skipping the
 * unparseable ones. `limit` caps how many lines are parsed (probe windows).
 */
function parseWindowObjects({ buffer, windowStart, windowEnd, size, head, limit }) {
  const { lines, partial } = parseLines({ buffer, windowStart, windowEnd, size, head })
  const objects = []
  for (const line of lines) {
    if (objects.length >= limit) break
    if (line.text.trim() === '') continue
    let obj
    try {
      obj = JSON.parse(line.text)
    } catch {
      continue
    }
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) continue
    objects.push(obj)
  }
  return { objects, partial, lineCount: lines.length }
}

/**
 * Read the head window of `ref` (at most `probeHeadBytes`), returning its
 * bytes, size, mtime, fingerprint and the parsed objects. `head` fingerprints
 * use the full window with `PROBE_FINGERPRINT_CHARS` characters (LS-V8), or only
 * its first `headBytes` bytes.
 */
async function readHeadWindow(seam, segments, limits, headBytes) {
  const opened = await seam.open('store', segments)
  if (isErr(opened)) return opened
  const fd = opened.value.fd
  try {
    const size = opened.value.stat.size
    const want = Math.min(size, limits.probeHeadBytes)
    const buffer = Buffer.alloc(want)
    let bytesRead = 0
    if (want > 0) {
      const read = await seam.read(fd, buffer, 0, want, 0)
      if (isErr(read)) return read
      bytesRead = read.value.bytesRead
    }
    const view = buffer.subarray(0, bytesRead)
    return ok({
      size,
      mtimeMs: opened.value.stat.mtimeMs,
      head: fingerprint(view.subarray(0, headBytes), PROBE_FINGERPRINT_CHARS),
      parsed: parseWindowObjects({ buffer: view, windowStart: 0, windowEnd: bytesRead, size, head: true, limit: MAX_PROBE_LINES }),
    })
  } finally {
    await seam.close(fd)
  }
}

/**
 * Stream `ref` into a `TreeIndex` once, with bounded memory.
 *
 * @param {object} seam - the read seam.
 * @param {{folderKey: string, transcriptId: string}} ref
 * @param {{signal?: AbortSignal, limits: object, resume?: object, now?: () => number}} [opts]
 * @returns {Promise<Result<TreeIndex>>}
 */
export async function scan(seam, ref, { signal, limits, resume, now = Date.now } = {}) {
  const segments = refSegments(ref)
  if (isErr(segments)) return segments

  const opened = await seam.open('store', segments.value)
  if (isErr(opened)) return opened
  const fd = opened.value.fd
  const size0 = opened.value.stat.size
  const mtime0 = opened.value.stat.mtimeMs

  try {
    if (signal !== undefined && signal !== null && signal.aborted) return err('aborted', 'scan was cancelled')
    if (size0 > limits.fileCapBytes) return err('file-too-large', 'transcript exceeds the file size cap')

    // Head fingerprint for this scan (16 hex chars of the first ≤4096 bytes),
    // read once and reused for both the resume check and the returned index.
    const headLen = Math.min(size0, HEAD_FINGERPRINT_BYTES)
    const headBuffer = Buffer.alloc(headLen)
    if (headLen > 0) {
      const headRead = await seam.read(fd, headBuffer, 0, headLen, 0)
      if (isErr(headRead)) return headRead
    }
    const headFingerprint = fingerprint(headBuffer, HEAD_FINGERPRINT_CHARS)

    // Resume decision (reader spec 3.2). A prior index continues only when the
    // file merely grew and its head is unchanged; otherwise we re-scan fully.
    let startOffset = 0
    let rescanReason = null
    let base = null // previous tables, when resuming
    if (resume !== null && resume !== undefined && typeof resume === 'object') {
      if (size0 < resume.resume.offset) {
        rescanReason = 'shrunk'
      } else if (resume.headFingerprint === undefined || resume.headFingerprint === null) {
        rescanReason = 'head-changed'
      } else if (headFingerprint !== resume.headFingerprint) {
        rescanReason = 'head-changed'
      } else if (resume.resume.offset === 0) {
        startOffset = 0
      } else {
        const oneByte = Buffer.alloc(1)
        const alignRead = await seam.read(fd, oneByte, 0, 1, resume.resume.offset - 1)
        if (isErr(alignRead) || alignRead.value.bytesRead !== 1 || oneByte[0] !== NEWLINE) {
          rescanReason = 'misaligned'
        } else {
          startOffset = resume.resume.offset
        }
      }
      if (rescanReason === null && startOffset > 0) {
        base = {
          nodes: resume.nodes,
          byUuid: resume.byUuid,
          boundaries: resume.boundaries,
          latest: resume.latest,
          versions: resume.versions,
          models: resume.models,
          linkHints: resume.linkHints,
          linesRead: resume.counts?.linesRead ?? 0,
          skipped: resume.counts?.skipped,
        }
      }
    }

    const nodes = base !== null ? [...base.nodes] : []
    const byUuid = base !== null ? new Map(base.byUuid ?? []) : new Map()
    const boundaries = base !== null ? new Map(base.boundaries ?? []) : new Map()
    const latest = base !== null ? { ...base.latest } : {}
    const versions = base !== null ? new Set(base.versions ?? []) : new Set()
    const models = base !== null ? new Set(base.models ?? []) : new Set()
    const linkHints = base !== null ? [...base.linkHints] : []
    const skipped = base !== null ? new Map(base.skipped ?? []) : new Map()
    let linesRead = base !== null ? base.linesRead : 0

    const notes = []
    if (rescanReason !== null) notes.push(`rescan:${rescanReason}`)
    for (const warning of opened.value.warnings ?? []) {
      if (warning === 'foreign-owner') notes.push('foreign-owner')
    }

    let firstLine = startOffset === 0
    let seenQueueOperation = false
    const chunk = Buffer.alloc(limits.readChunkBytes)
    const lineSlices = []
    let lineBytes = 0
    let oversize = false
    let lineStartOffset = startOffset
    const startedAt = now()
    let pos = startOffset

    const appendSlice = (slice) => {
      if (slice.length === 0) return
      if (oversize) {
        lineBytes += slice.length
        return
      }
      const remaining = limits.lineCapBytes - lineBytes
      if (slice.length <= remaining) {
        // Copy: the shared chunk buffer is reused by the next read, so a view
        // would be overwritten before a multi-chunk line is decoded.
        lineSlices.push(Buffer.from(slice))
        lineBytes += slice.length
      } else {
        if (remaining > 0) lineSlices.push(Buffer.from(slice.subarray(0, remaining)))
        lineBytes += slice.length
        oversize = true
        lineSlices.length = 0
      }
    }

    const processLine = (lineEnd) => {
      const length = lineEnd - lineStartOffset
      if (oversize) {
        countType(skipped, 'oversize')
        nodes.push({ i: nodes.length, offset: lineStartOffset, length, type: 'oversize', subtype: null, uuid: null, parentUuid: null, logicalParentUuid: null, tsMs: null, flags: FLAGS.OVERSIZE })
        linesRead++
        return
      }
      if (length === 0) {
        // A bare newline (empty line).
        countType(skipped, 'blank')
        linesRead++
        return
      }
      let text = lineSlices.length === 1 ? lineSlices[0].toString('utf8') : Buffer.concat(lineSlices).toString('utf8')
      if (firstLine) {
        text = text.replace(/^\uFEFF/, '')
        firstLine = false
      }
      if (text.trim() === '') {
        countType(skipped, 'blank')
        linesRead++
        return
      }
      let obj
      try {
        obj = JSON.parse(text)
      } catch {
        countType(skipped, 'bad')
        linesRead++
        return
      }
      if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
        countType(skipped, 'bad')
        linesRead++
        return
      }
      buildNode(obj, lineStartOffset, length)
      linesRead++
    }

    const buildNode = (obj, offset, length) => {
      const type = sanitizeType(obj.type)
      if (type === null) {
        countType(skipped, 'other')
        return
      }
      const entry = KNOWN_TYPES[type]
      if (entry === undefined) {
        countType(skipped, type)
        return
      }
      collectSide(obj, type)
      if (type === 'user' || type === 'assistant') {
        const uuid = readNodeId(obj, 'uuid', skipped)
        const parentUuid = readNodeId(obj, 'parentUuid', skipped)
        let flags = 0
        const message = obj.message !== null && typeof obj.message === 'object' ? obj.message : null
        const messageId = type === 'assistant' && message !== null && typeof message.id === 'string' ? message.id : null
        const apiBlockIndex = type === 'assistant' && typeof obj.apiBlockIndex === 'number' ? obj.apiBlockIndex : null
        if (obj.isSidechain === true) flags |= FLAGS.SIDECHAIN
        if (type === 'user') {
          if (obj.isMeta === true) flags |= FLAGS.META
          if (obj.isCompactSummary === true) flags |= FLAGS.COMPACT_SUMMARY
          const klass = classifyUser(obj).class
          if (klass === 'tool_result') flags |= FLAGS.HAS_TOOL_RESULT
          if (klass === 'peer-message') flags |= FLAGS.PEER
        } else if (hasToolUse(obj)) {
          flags |= FLAGS.HAS_TOOL_USE
        }
        pushNode({ type, subtype: null, uuid, parentUuid, logicalParentUuid: null, offset, length, flags, obj, messageId, apiBlockIndex })
      } else if (type === 'system') {
        if (obj.subtype !== 'compact_boundary') {
          countType(skipped, 'system')
          return
        }
        const uuid = readNodeId(obj, 'uuid', skipped)
        const parentUuid = readNodeId(obj, 'parentUuid', skipped)
        const logicalParentUuid = readNodeId(obj, 'logicalParentUuid', skipped)
        let flags = FLAGS.BOUNDARY
        if (obj.isSidechain === true) flags |= FLAGS.SIDECHAIN
        const index = pushNode({ type: 'system', subtype: 'compact_boundary', uuid, parentUuid, logicalParentUuid, offset, length, flags, obj })
        if (uuid !== null) boundaries.set(uuid, parseCompactMetadata(obj.compactMetadata))
        return index
      } else if (type === 'attachment') {
        const uuid = readNodeId(obj, 'uuid', skipped)
        const parentUuid = readNodeId(obj, 'parentUuid', skipped)
        let flags = 0
        if (obj.isSidechain === true) flags |= FLAGS.SIDECHAIN
        pushNode({ type: 'attachment', subtype: null, uuid, parentUuid, logicalParentUuid: null, offset, length, flags, obj })
      } else if (entry.treatment === 'drop') {
        // The remaining drop types (queue-operation, api-request*, the
        // file-history/cost/tool bookkeeping lines and so on) produce no node:
        // they are counted by name (context-reconstruction 3 "the rest are
        // counted by name"; the count lands in source.linesSkipped).
        countType(skipped, type)
      }
      // metadata and link types are handled by collectSide and produce no node.
    }

    const pushNode = (node) => {
      const index = nodes.length
      nodes.push({
        i: index, offset: node.offset, length: node.length, type: node.type, subtype: node.subtype,
        uuid: node.uuid, parentUuid: node.parentUuid, logicalParentUuid: node.logicalParentUuid,
        tsMs: parseTs(node.obj?.timestamp), flags: node.flags,
        messageId: node.messageId ?? null, apiBlockIndex: node.apiBlockIndex ?? null,
      })
      if (node.uuid !== null) {
        if (byUuid.has(node.uuid)) countType(skipped, 'dup-uuid')
        byUuid.set(node.uuid, index)
      }
      return index
    }

    const collectSide = (obj, type) => {
      const version = stringKey(obj, 'version')
      if (version !== null && versions.size < MAX_VERSIONS) versions.add(version)
      const model = obj.message !== null && typeof obj.message === 'object' ? stringKey(obj.message, 'model') : null
      if (model !== null && models.size < MAX_MODELS) models.add(model)
      if (linkHints.length < limits.maxLinkHints) {
        const hints = extractLinkHints(obj, { firstQueueOperation: !seenQueueOperation })
        for (const hint of hints) {
          if (linkHints.length >= limits.maxLinkHints) break
          linkHints.push(hint)
        }
      }
      if (type === 'queue-operation') seenQueueOperation = true
      if (isConversationLike(type)) {
        const cwd = stringKey(obj, 'cwd')
        if (cwd !== null) latest.cwd = { value: cwd, nodeIndex: nodes.length }
      } else if (type === 'custom-title' && stringKey(obj, 'customTitle') !== null) {
        latest.customTitle = { value: obj.customTitle, nodeIndex: null }
      } else if (type === 'agent-name' && stringKey(obj, 'agentName') !== null) {
        latest.agentName = { value: obj.agentName, nodeIndex: null }
      } else if (type === 'last-prompt' && stringKey(obj, 'lastPrompt') !== null) {
        latest.lastPrompt = { value: obj.lastPrompt, nodeIndex: null }
      } else if (type === 'mode' && stringKey(obj, 'mode') !== null) {
        latest.mode = { value: obj.mode, nodeIndex: null }
      } else if (type === 'permission-mode' && stringKey(obj, 'permissionMode') !== null) {
        latest.permissionMode = { value: obj.permissionMode, nodeIndex: null }
      } else if (type === 'relocated' && stringKey(obj, 'relocatedCwd') !== null) {
        latest.relocatedCwd = { value: obj.relocatedCwd, nodeIndex: null }
      }
    }

    // Split one chunk view (file bytes `[chunkPos, chunkPos + view.length)`)
    // into lines and feed them to `processLine`.
    const processChunk = (view, chunkPos) => {
      let searchStart = 0
      for (;;) {
        const nl = view.indexOf(NEWLINE, searchStart)
        if (nl === -1) break
        appendSlice(view.subarray(searchStart, nl))
        processLine(chunkPos + nl)
        lineStartOffset = chunkPos + nl + 1
        lineSlices.length = 0
        lineBytes = 0
        oversize = false
        searchStart = nl + 1
      }
      appendSlice(view.subarray(searchStart))
    }

    // The head window is also the first chunk when scanning from the start, so
    // at most `size0` bytes are read in total (the head is never read twice;
    // AC-03). A resumed scan has already used the head read for its check.
    if (startOffset === 0) {
      if (headLen > 0) processChunk(headBuffer, 0)
      pos = headLen
      if (nodes.length > limits.maxNodes) return err('too-many-nodes', 'transcript exceeds the node count cap')
      if (now() - startedAt > limits.scanTimeMs) return err('scan-timeout', 'scan exceeded the time budget')
    }

    // Read the remaining `size0 - pos` bytes at most, chunk by chunk.
    while (pos < size0) {
      if (signal !== undefined && signal !== null && signal.aborted) return err('aborted', 'scan was cancelled')
      const want = Math.min(limits.readChunkBytes, size0 - pos)
      const read = await seam.read(fd, chunk, 0, want, pos)
      if (isErr(read)) return read
      const bytesRead = read.value.bytesRead
      if (bytesRead === 0) break
      processChunk(chunk.subarray(0, bytesRead), pos)
      pos += bytesRead
      if (nodes.length > limits.maxNodes) return err('too-many-nodes', 'transcript exceeds the node count cap')
      if (now() - startedAt > limits.scanTimeMs) return err('scan-timeout', 'scan exceeded the time budget')
    }

    // A trailing partial line (no final newline) is a counted skip (AC-03).
    if (lineStartOffset < size0) countType(skipped, 'torn-tail')
    const resumeOffset = lineStartOffset < size0 ? lineStartOffset : size0

    // Stability: re-check size, mtime and file identity after the read.
    let stable = true
    const fstatAfter = await seam.fstat(fd)
    const statAfter = await seam.stat('store', segments.value)
    if (isErr(fstatAfter) || isErr(statAfter)) {
      stable = false
    } else if (fstatAfter.value.size !== size0 || fstatAfter.value.mtimeMs !== mtime0) {
      stable = false
    } else if (statAfter.value.dev !== opened.value.stat.dev || statAfter.value.ino !== opened.value.stat.ino) {
      stable = false
    }

    return ok({
      ref,
      size: size0,
      mtimeMs: mtime0,
      headFingerprint,
      resume: { offset: resumeOffset, size: size0, mtimeMs: mtime0 },
      stable,
      nodes,
      byUuid,
      boundaries,
      latest,
      versions: [...versions].sort().slice(0, MAX_VERSIONS),
      models: [...models].sort().slice(0, MAX_MODELS),
      linkHints,
      counts: { linesRead, skipped },
      notes,
    })
  } finally {
    await seam.close(fd)
  }
}

/**
 * Re-read one line by its node offsets and re-check the `uuid` (reader spec
 * 3.4). A mismatch, an out-of-range offset or a cap breach is `stale-index`.
 */
export async function readLine(seam, ref, node, limits) {
  const segments = refSegments(ref)
  if (isErr(segments)) return segments
  if (node === null || typeof node !== 'object' || !Number.isInteger(node.offset) || !Number.isInteger(node.length)) {
    return err('stale-index', 'the stored offset no longer matches the transcript')
  }
  const opened = await seam.open('store', segments.value)
  if (isErr(opened)) return opened
  try {
    const size = opened.value.stat.size
    if (node.offset < 0 || node.offset >= size || node.length < 0 || node.length > limits.lineCapBytes) {
      return err('stale-index', 'the stored offset no longer matches the transcript')
    }
    const buffer = Buffer.alloc(node.length)
    const read = await seam.read(opened.value.fd, buffer, 0, node.length, node.offset)
    if (isErr(read)) return read
    let text = buffer.toString('utf8', 0, read.value.bytesRead)
    if (node.offset === 0) text = text.replace(/^\uFEFF/, '')
    if (text.endsWith('\r')) text = text.slice(0, -1)
    let obj
    try {
      obj = JSON.parse(text)
    } catch {
      return err('stale-index', 'the stored offset no longer matches the transcript')
    }
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
      return err('stale-index', 'the stored offset no longer matches the transcript')
    }
    if (node.uuid !== null && node.uuid !== undefined) {
      if (sanitizeId(obj.uuid) !== node.uuid) return err('stale-index', 'the stored offset no longer matches the transcript')
    }
    return ok(obj)
  } finally {
    await seam.close(opened.value.fd)
  }
}

/**
 * Probe the head of many transcripts (reader spec 2.5). Returns one `HeadProbe`
 * per ref: `{ ref, firstAtMs, cwdRecorded, hints, partial, bytes, head }`. The
 * `head` fingerprint is SHA-256 of the head window (first 32 hex chars, LS-V8)
 * and `bytes` is the file size, so a confirmed child list can bind to the exact
 * transcript. Hints come only from an `environment` attachment and the first
 * `queue-operation` line; a window with no complete line is `partial: true`.
 * `headBytes` takes the fingerprint over that many bytes at most: a transcript that
 * was smaller than the window when it was confirmed can then be compared after it grew.
 */
export async function probeHeads(seam, refs, { signal, limits, headBytes } = {}) {
  const results = []
  for (const ref of refs) {
    if (signal !== undefined && signal !== null && signal.aborted) return err('aborted', 'probe was cancelled')
    const segments = refSegments(ref)
    if (isErr(segments)) return segments
    const head = await readHeadWindow(seam, segments.value, limits, headBytes)
    if (isErr(head)) {
      // An unreadable ref is reported as partial/unclaimed, never an error here.
      results.push({ ref, firstAtMs: null, cwdRecorded: null, hints: [], partial: true, bytes: 0, head: null })
      continue
    }
    let firstAtMs = null
    let cwdRecorded = null
    const hints = []
    let sawQueueOperation = false
    for (const obj of head.value.parsed.objects) {
      const type = sanitizeType(obj.type)
      if (firstAtMs === null && isConversationLike(type)) firstAtMs = parseTs(obj.timestamp)
      if (cwdRecorded === null && isConversationLike(type)) cwdRecorded = stringKey(obj, 'cwd')
      // Only the two child-head forms produce a hint (reader spec 2.5): an
      // `environment` attachment and the first `queue-operation` line.
      if (type === 'queue-operation') {
        if (!sawQueueOperation) {
          sawQueueOperation = true
          for (const hint of extractLinkHints(obj, { firstQueueOperation: true })) {
            if (hint.localId !== null) hints.push(hint)
          }
        }
      } else if (type === 'attachment') {
        const att = obj.attachment
        const attType = att !== null && typeof att === 'object' ? att.type : undefined
        if (attType === 'environment') {
          for (const hint of extractLinkHints(obj)) if (hint.localId !== null) hints.push(hint)
        }
      }
    }
    results.push({
      ref,
      firstAtMs,
      cwdRecorded,
      hints,
      partial: head.value.parsed.partial,
      bytes: head.value.size,
      head: head.value.head,
    })
  }
  return ok(results)
}
