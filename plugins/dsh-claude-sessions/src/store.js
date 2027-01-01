/**
 * store.js — store listing, resolution and the linked-session probes (C1;
 * transcript-reader.md 2 and 2.5).
 *
 * `createStore({seam, config, now})` returns the `Store` object the rest of
 * the plugin uses. Listing probes only the head and tail of each transcript
 * (never a whole file), `resolve` maps a uuid to a `Ref` and refuses a silent
 * pick when a uuid lives in two folders, `probeHeads` fingerprints the head
 * window of many transcripts for the confirmed-child binding (LS-V8), and
 * `relatedIndex` builds the bounded reverse index of `local_<id>` claims.
 *
 * This module performs no I/O of its own: every read goes through the injected
 * seam, so a test spy or the permission-model run sees each call.
 */

import { err, isErr, ok } from './result.js'
import { registerCodes } from './codes.js'
import { isValidFolderKey, isValidId, isValidName, mapFolderName } from './paths.js'
import { cleanTitle } from './display.js'
import { LOCAL_ID_PATTERN, parseCustomTitle } from './format.js'
import { scan as scanFile, readLine as readLineFile, probeHeads as probeHeadsFile, parseLines, parseTs, refSegments } from './reader.js'

registerCodes('reader', {
  'store-missing': 'error',
  'ambiguous-id': 'error',
  'sidecars-off': 'error',
  'outside-sync-window-possible': 'warning',
  'probe-limit': 'warning',
  'related-cap': 'warning',
})

/** The file beside a transcript that can hold its title. */
export const TITLE_SIDECAR = 'custom-title.json'
const TITLE_SIDECAR_BYTES = 4096
const RELATED_PER_ID_CAP = 16

const isToolResultName = (name) => typeof name === 'string' && name.endsWith('.txt') && isValidName(name.slice(0, -'.txt'.length))

/** Parse one transcript line object, or null (bad/blank/non-object). */
function parseLineObject(text) {
  if (text.trim() === '') return null
  let obj
  try {
    obj = JSON.parse(text)
  } catch {
    return null
  }
  return obj !== null && typeof obj === 'object' && !Array.isArray(obj) ? obj : null
}

/** First timestamp / cwd / version of a head window (reader spec 2.3). */
function headMeta(parsed) {
  let createdAtMs = null
  let cwd = null
  let version = null
  for (const line of parsed.lines) {
    const obj = parseLineObject(line.text)
    if (obj === null) continue
    if (createdAtMs === null) createdAtMs = parseTs(obj.timestamp)
    if (cwd === null && typeof obj.cwd === 'string') cwd = obj.cwd
    if (version === null && typeof obj.version === 'string') version = obj.version
  }
  return { createdAtMs, cwd, version }
}

/** Last timestamp / cwd / title-line values of a tail window (reader spec 2.3). */
function tailMeta(parsed) {
  let lastAtMs = null
  let cwd = null
  let customTitle = null
  let agentName = null
  let lastPrompt = null
  for (const line of parsed.lines) {
    const obj = parseLineObject(line.text)
    if (obj === null) continue
    const ts = parseTs(obj.timestamp)
    if (ts !== null) lastAtMs = ts
    if (typeof obj.cwd === 'string') cwd = obj.cwd
    if (typeof obj.customTitle === 'string') customTitle = obj.customTitle
    if (typeof obj.agentName === 'string') agentName = obj.agentName
    if (typeof obj.lastPrompt === 'string') lastPrompt = obj.lastPrompt
  }
  return { lastAtMs, cwd, customTitle, agentName, lastPrompt }
}

/** Title winner in 2.3 order, with secrets masked before the title is cut; `sidecarTitle` is the `custom-title.json` value. */
function pickTitle(sidecarTitle, meta) {
  for (const [value, source] of [
    [sidecarTitle, 'custom-title'],
    [meta.customTitle, 'custom-title'],
    [meta.agentName, 'agent-name'],
    [meta.lastPrompt, 'last-prompt'],
  ]) {
    const normalized = cleanTitle(value)
    if (normalized !== null) return { title: normalized, titleSource: source }
  }
  return { title: null, titleSource: 'none' }
}

/**
 * Build the store.
 *
 * @param {object} seam - the read seam (transcript-reader.md 1).
 * @param {Record<string, unknown>} config - normalized plugin config.
 * @param {() => number} [now] - injectable clock for the probe time budget.
 * @returns {object} the `Store`.
 */
export function createStore({ seam, config, now = Date.now }) {
  const readSidecars = config['reader.readSidecars'] === true
  const limits = {
    lineCapBytes: config['limits.lineCapBytes'],
    fileCapBytes: config['limits.fileCapBytes'],
    maxNodes: config['limits.maxNodes'],
    readChunkBytes: config['limits.readChunkBytes'],
    scanTimeMs: config['limits.scanTimeMs'],
    probeHeadBytes: config['limits.probeHeadBytes'],
    probeTailBytes: config['limits.probeTailBytes'],
    maxFolders: config['limits.maxFolders'],
    maxCandidates: config['limits.maxCandidates'],
    maxSidecarBytes: config['limits.maxSidecarBytes'],
    maxLinkHints: config['limits.maxLinkHints'],
    maxLinkProbes: config['limits.maxLinkProbes'],
    linkProbeTimeMs: config['limits.linkProbeTimeMs'],
  }

  /** Resolve the folder keys to scan; `null` filter scans the whole store. */
  async function folderKeysFor({ folderKeys, cwdHints }) {
    if (Array.isArray(folderKeys) && folderKeys.length > 0) {
      const keys = []
      const seen = new Set()
      for (const key of folderKeys) {
        if (isValidFolderKey(key) && !seen.has(key)) {
          seen.add(key)
          keys.push(key)
        }
      }
      return ok(keys)
    }
    if (Array.isArray(cwdHints) && cwdHints.length > 0) {
      const keys = []
      const seen = new Set()
      for (const hint of cwdHints) {
        const key = mapFolderName(hint)
        if (isValidFolderKey(key) && !seen.has(key)) {
          seen.add(key)
          keys.push(key)
        }
      }
      return ok(keys)
    }
    const entries = await seam.readdir('store', [])
    if (isErr(entries)) {
      if (entries.code === 'not-found') return err('store-missing', 'the store root is missing; set store.dir')
      return entries
    }
    return ok(entries.value.filter(isValidFolderKey).slice(0, limits.maxFolders))
  }

  /** Collect regular `<uuid>.jsonl` files across folders, newest first. */
  async function listFiles(folders) {
    const files = []
    for (const folderKey of folders) {
      const entries = await seam.readdir('store', [folderKey])
      if (isErr(entries)) continue
      for (const name of entries.value) {
        if (!name.endsWith('.jsonl')) continue
        const id = name.slice(0, -'.jsonl'.length)
        if (!isValidId(id)) continue
        const stat = await seam.lstat('store', [folderKey, name])
        if (isErr(stat) || !stat.value.isFile()) continue // symlinks and specials skipped
        files.push({ folderKey, transcriptId: id, mtimeMs: stat.value.mtimeMs, size: stat.value.size })
      }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs)
    return files
  }

  /** Open a transcript once and read its head and tail windows. */
  async function probeFile(ref) {
    const segments = refSegments(ref)
    if (isErr(segments)) return segments
    const opened = await seam.open('store', segments.value)
    if (isErr(opened)) return opened
    const fd = opened.value.fd
    try {
      const size = opened.value.stat.size
      const mtimeMs = opened.value.stat.mtimeMs
      const headLen = Math.min(size, limits.probeHeadBytes)
      const headBuffer = Buffer.alloc(headLen)
      if (headLen > 0) {
        const read = await seam.read(fd, headBuffer, 0, headLen, 0)
        if (isErr(read)) return read
      }
      const tailStart = Math.max(0, size - limits.probeTailBytes)
      const tailLen = size - tailStart
      const tailBuffer = Buffer.alloc(tailLen)
      if (tailLen > 0) {
        const read = await seam.read(fd, tailBuffer, 0, tailLen, tailStart)
        if (isErr(read)) return read
      }
      return ok({
        size,
        mtimeMs,
        head: { buffer: headBuffer, windowStart: 0, windowEnd: headLen },
        tail: { buffer: tailBuffer, windowStart: tailStart, windowEnd: size },
      })
    } finally {
      await seam.close(fd)
    }
  }

  async function list({ folderKeys, cwdHints, limit, signal } = {}) {
    if (signal !== undefined && signal !== null && signal.aborted) return err('aborted', 'listing was cancelled')
    const folders = await folderKeysFor({ folderKeys, cwdHints })
    if (isErr(folders)) return folders
    const files = await listFiles(folders.value)
    const cap = limit !== undefined && Number.isInteger(limit) && limit >= 0 ? limit : limits.maxCandidates

    const notes = []
    let truncated = files.length > cap
    if (truncated) files.length = cap

    const items = []
    for (const file of files) {
      if (signal !== undefined && signal !== null && signal.aborted) return err('aborted', 'listing was cancelled')
      const ref = { folderKey: file.folderKey, transcriptId: file.transcriptId }
      const probe = await probeFile(ref)
      if (isErr(probe)) {
        items.push({ id: file.transcriptId, folderKey: file.folderKey, bytes: file.size, mtimeMs: file.mtimeMs, createdAtMs: null, lastAtMs: file.mtimeMs, title: null, titleSource: 'none', cwdRecorded: null, partial: true })
        continue
      }
      const head = parseLines({ buffer: probe.value.head.buffer, windowStart: 0, windowEnd: probe.value.head.windowEnd, size: probe.value.size, head: true })
      const tail = parseLines({ buffer: probe.value.tail.buffer, windowStart: probe.value.tail.windowStart, windowEnd: probe.value.tail.windowEnd, size: probe.value.size, head: false })
      const hMeta = headMeta(head)
      const tMeta = tailMeta(tail)
      const sidecar = await readCustomTitle(ref)
      const sidecarTitle = isErr(sidecar) ? null : sidecar.value
      const { title, titleSource } = pickTitle(sidecarTitle, tMeta)
      const cwdRecorded = tMeta.cwd ?? hMeta.cwd
      items.push({
        id: file.transcriptId,
        folderKey: file.folderKey,
        bytes: file.size,
        mtimeMs: file.mtimeMs,
        createdAtMs: hMeta.createdAtMs,
        lastAtMs: tMeta.lastAtMs ?? file.mtimeMs,
        title,
        titleSource,
        cwdRecorded,
        partial: head.partial || tail.partial,
      })
    }
    return ok({ items, truncated, notes })
  }

  async function resolve({ transcriptId, folderKey } = {}) {
    if (!isValidId(transcriptId)) return err('bad-ref', 'bad reference')
    const notFound = () => err('not-found', 'transcript not found in the store (outside-sync-window-possible)')
    if (folderKey !== undefined && folderKey !== null) {
      if (!isValidFolderKey(folderKey)) return err('bad-ref', 'bad reference')
      const stat = await seam.stat('store', [folderKey, `${transcriptId}.jsonl`])
      if (isErr(stat)) return stat.code === 'not-found' ? notFound() : stat
      return ok({ folderKey, transcriptId })
    }
    const folders = await folderKeysFor({ folderKeys: null, cwdHints: null })
    if (isErr(folders)) return folders
    const found = []
    for (const key of folders.value) {
      const stat = await seam.stat('store', [key, `${transcriptId}.jsonl`])
      if (!isErr(stat)) found.push(key)
    }
    if (found.length === 0) return notFound()
    if (found.length > 1) return err('ambiguous-id', `transcript id appears in ${found.length} folders`)
    return ok({ folderKey: found[0], transcriptId })
  }

  async function stat(ref) {
    const segments = refSegments(ref)
    if (isErr(segments)) return segments
    const result = await seam.stat('store', segments.value)
    if (isErr(result)) return result
    return ok({ size: result.value.size, mtimeMs: result.value.mtimeMs, ctimeMs: result.value.ctimeMs })
  }

  async function readCustomTitle(ref) {
    const segments = refSegments(ref)
    if (isErr(segments)) return segments
    const opened = await seam.open('store', [segments.value[0], ref.transcriptId, TITLE_SIDECAR])
    if (isErr(opened)) return opened.code === 'not-found' ? ok(null) : opened
    try {
      const buffer = Buffer.alloc(TITLE_SIDECAR_BYTES)
      const read = await seam.read(opened.value.fd, buffer, 0, TITLE_SIDECAR_BYTES, 0)
      if (isErr(read)) return read
      return ok(parseCustomTitle(buffer.toString('utf8', 0, read.value.bytesRead)))
    } finally {
      await seam.close(opened.value.fd)
    }
  }

  /**
   * What a file beside a transcript is now, without its content: `custom-title.json` or
   * the `<name>.txt` of a tool result, which is refused as in `readSidecar`.
   */
  async function statSidecar(ref, name) {
    const isTitle = name === TITLE_SIDECAR
    if (!isTitle && !readSidecars) return err('sidecars-off', 'tool-result sidecars are disabled')
    if (!isTitle && !isToolResultName(name)) return err('bad-ref', 'bad reference')
    const segments = refSegments(ref)
    if (isErr(segments)) return segments
    const result = await seam.stat('store', [segments.value[0], ref.transcriptId, ...(isTitle ? [name] : ['tool-results', name])])
    if (isErr(result)) return result
    const { size, mtimeMs, ctimeMs, dev, ino } = result.value
    return ok({ size, mtimeMs, ctimeMs, dev, ino })
  }

  async function readSidecar(ref, name, { maxBytes } = {}) {
    if (!readSidecars) return err('sidecars-off', 'tool-result sidecars are disabled')
    if (!isToolResultName(name)) return err('bad-ref', 'bad reference')
    const segments = refSegments(ref)
    if (isErr(segments)) return segments
    const cap = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : limits.maxSidecarBytes
    const opened = await seam.open('store', [segments.value[0], ref.transcriptId, 'tool-results', name])
    if (isErr(opened)) return opened
    try {
      const buffer = Buffer.alloc(cap + 1)
      const read = await seam.read(opened.value.fd, buffer, 0, cap + 1, 0)
      if (isErr(read)) return read
      const bytesRead = read.value.bytesRead
      return ok({ text: buffer.toString('utf8', 0, Math.min(bytesRead, cap)), truncated: bytesRead > cap })
    } finally {
      await seam.close(opened.value.fd)
    }
  }

  async function scan(ref, opts = {}) {
    return scanFile(seam, ref, { signal: opts.signal, limits: opts.limits ?? limits, resume: opts.resume, now })
  }

  async function readLine(ref, node) {
    return readLineFile(seam, ref, node, limits)
  }

  async function probeHeads(refs, { signal } = {}) {
    return probeHeadsFile(seam, refs, { signal, limits })
  }

  async function relatedIndex({ folderKeys, signal } = {}) {
    if (signal !== undefined && signal !== null && signal.aborted) return err('aborted', 'probe was cancelled')
    const folders = await folderKeysFor({ folderKeys, cwdHints: null })
    if (isErr(folders)) return folders
    const files = await listFiles(folders.value)
    const notes = []
    let truncated = false
    const byLocalId = new Map()
    const startedAt = now()
    let probed = 0

    const toProbe = files.length > limits.maxLinkProbes
    const queue = files.slice(0, limits.maxLinkProbes)
    for (const file of queue) {
      if (signal !== undefined && signal !== null && signal.aborted) return err('aborted', 'probe was cancelled')
      if (now() - startedAt > limits.linkProbeTimeMs) {
        truncated = true
        break
      }
      const ref = { folderKey: file.folderKey, transcriptId: file.transcriptId }
      const probes = await probeHeadsFile(seam, [ref], { signal, limits })
      if (isErr(probes)) return probes
      probed++
      const probe = probes.value[0]
      const localIds = []
      for (const hint of probe.hints) {
        if (hint.localId !== null && LOCAL_ID_PATTERN.test(hint.localId) && !localIds.includes(hint.localId)) {
          localIds.push(hint.localId)
        }
      }
      if (localIds.length === 0) continue

      const entry = {
        ref,
        localIds,
        firstAtMs: probe.firstAtMs,
        lastAtMs: file.mtimeMs,
        cwdRecorded: probe.cwdRecorded,
        title: null,
      }
      // The tail window of a claiming file gives lastAtMs and the title (2.5).
      const tailRead = await probeFile(ref)
      if (!isErr(tailRead)) {
        const tail = parseLines({ buffer: tailRead.value.tail.buffer, windowStart: tailRead.value.tail.windowStart, windowEnd: tailRead.value.tail.windowEnd, size: tailRead.value.size, head: false })
        const meta = tailMeta(tail)
        if (meta.lastAtMs !== null) entry.lastAtMs = meta.lastAtMs
        if (meta.cwd !== null) entry.cwdRecorded = meta.cwd
        entry.title = pickTitle(null, meta).title
      }
      for (const id of localIds) {
        if (!byLocalId.has(id)) byLocalId.set(id, [])
        byLocalId.get(id).push(entry)
      }
    }

    if (toProbe || truncated) {
      truncated = true
      notes.push('probe-limit')
    }
    for (const [id, entries] of byLocalId) {
      entries.sort((a, b) =>
        (a.firstAtMs ?? 0) - (b.firstAtMs ?? 0) ||
        (a.lastAtMs ?? 0) - (b.lastAtMs ?? 0) ||
        (a.ref.transcriptId < b.ref.transcriptId ? -1 : a.ref.transcriptId > b.ref.transcriptId ? 1 : 0))
      if (entries.length > RELATED_PER_ID_CAP) {
        entries.length = RELATED_PER_ID_CAP
        notes.push('related-cap')
      }
    }
    return ok({ byLocalId, probed, truncated, notes })
  }

  return Object.freeze({
    list, resolve, stat, statSidecar, readCustomTitle, readSidecar, scan, readLine, probeHeads, relatedIndex,
  })
}
