/**
 * The transcript line-type table and its pure readers (transcript-format.md
 * 1.3, 3.1, 3.2, 3.4, 3.5 and 3.6).
 *
 * This module is the L0 "format leaf": it imports no module and performs no
 * I/O (acceptance criterion 1 of transcript-format.md). It owns:
 *
 *   - `KNOWN_TYPES`: the 29 observed line-type names with a `treatment`
 *     (`conversation`, `metadata`, `link` or `drop`) and the key names the
 *     reader reads per type (unknown keys are always ignored).
 *   - the id and type sanitizers of 3.1 (`sanitizeType`, `sanitizeId`,
 *     `isUuid`) and the bounded skip-count helper (`countType`).
 *   - `classifyUser`: the ordered, default-deny classification of a `user`
 *     line (3.2). Only rule 5 yields `authority: "user"`.
 *   - `parseCompactMetadata`: the tolerant compaction-metadata reader (3.6
 *     criterion 6).
 *   - the link-hint extractor of 3.5 and the sidecar readers of 3.4.
 *
 * Everything is total: a hostile line never makes a function throw.
 */

/** 29 observed line-type names -> treatment and read keys (transcript-format 1.3). */
export const KNOWN_TYPES = Object.freeze({
  // conversation: kept as tree nodes (system only for the compact_boundary).
  user: { treatment: 'conversation', keys: ['uuid', 'parentUuid', 'message', 'isMeta', 'isSidechain', 'isCompactSummary', 'isVisibleInTranscriptOnly', 'origin', 'turnOrigin', 'promptSource', 'hostSaysNotTyped', 'mayNotBeTyped', 'textNotTyped', 'mayBeFromLink', 'fromConnector', 'timestamp', 'cwd', 'version', 'sessionId'] },
  assistant: { treatment: 'conversation', keys: ['uuid', 'parentUuid', 'message', 'isSidechain', 'isApiErrorMessage', 'apiBlockIndex', 'timestamp', 'cwd', 'version', 'sessionId'] },
  system: { treatment: 'conversation', keys: ['subtype', 'uuid', 'parentUuid', 'logicalParentUuid', 'compactMetadata', 'isMeta', 'isSidechain', 'content', 'level', 'timestamp', 'cwd', 'sessionId'] },
  // metadata: feed tree.latest / identity, never entries.
  'custom-title': { treatment: 'metadata', keys: ['customTitle', 'sessionId'] },
  'agent-name': { treatment: 'metadata', keys: ['agentName', 'sessionId'] },
  'last-prompt': { treatment: 'metadata', keys: ['lastPrompt', 'leafUuid', 'sessionId'] },
  relocated: { treatment: 'metadata', keys: ['relocatedCwd', 'sessionId'] },
  mode: { treatment: 'metadata', keys: ['mode', 'sessionId'] },
  'permission-mode': { treatment: 'metadata', keys: ['permissionMode', 'sessionId'] },
  // link: whole line types that name other Claude sessions (3.5).
  'continued-in': { treatment: 'link', keys: ['continuedInSessionId', 'sessionId', 'timestamp'] },
  'derived-from': { treatment: 'link', keys: ['sessions', 'v', 'sessionId'] },
  // drop: counted by type name; nothing is read except the hint scan of 3.5.
  attachment: { treatment: 'drop', keys: ['attachment', 'uuid', 'parentUuid', 'isSidechain', 'cwd', 'sessionId', 'timestamp', 'version', 'rendered', 'renderedRole', 'renderedInHumanTurn', 'renderedBesideToolResult', 'slug', 'userType', 'entrypoint', 'gitBranch', 'dataFlowOn', 'session_id'] },
  'queue-operation': { treatment: 'drop', keys: ['operation', 'content', 'commandUuid', 'deliveryId', 'reason', 'sessionId', 'timestamp'] },
  'api-request': { treatment: 'drop', keys: [] },
  'api-request-shape': { treatment: 'drop', keys: [] },
  'api-request-blob': { treatment: 'drop', keys: [] },
  'api-request-route': { treatment: 'drop', keys: [] },
  'file-history-snapshot': { treatment: 'drop', keys: [] },
  'file-history-delta': { treatment: 'drop', keys: [] },
  'tools-used': { treatment: 'drop', keys: [] },
  'cost-state': { treatment: 'drop', keys: [] },
  'call-started': { treatment: 'drop', keys: [] },
  'bridge-session': { treatment: 'drop', keys: [] },
  'atis-latch': { treatment: 'drop', keys: [] },
  'artifact-comment-monitor': { treatment: 'drop', keys: [] },
  'artifact-autoreact-ledger': { treatment: 'drop', keys: [] },
  'frame-link': { treatment: 'drop', keys: [] },
  'data-flow-incomplete': { treatment: 'drop', keys: [] },
  'data-flow-records': { treatment: 'drop', keys: [] },
})

/** A valid line type (3.1): 1 to 40 characters of `[A-Za-z0-9_.:-]`. */
export const TYPE_PATTERN = /^[A-Za-z0-9_.:-]+$/
export const TYPE_MAX_LENGTH = 40

/** Type names that could pollute or confuse a plain object (3.1, T-16). */
export const FORBIDDEN_TYPES = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']))

/** A node id: 1 to 64 characters of `[A-Za-z0-9._:-]` (3.1). */
export const ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/

/** A lower-case transcript file id (8-4-4-4-12 hex; transcript-format 1.1). */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** A linked-session id (transcript-format 3.5; `Verify` length range). */
export const LOCAL_ID_PATTERN = /^local_[0-9a-f]{6,64}$/

/** At most this many distinct count keys are kept; the rest fold into `other`. */
export const MAX_COUNT_KEYS = 64

/**
 * Sanitize a raw `type` value (3.1). Returns the type string, or null when the
 * line must be skipped and counted under `other`.
 */
export function sanitizeType(value) {
  if (typeof value !== 'string') return null
  if (value.length === 0 || value.length > TYPE_MAX_LENGTH) return null
  if (!TYPE_PATTERN.test(value)) return null
  if (FORBIDDEN_TYPES.has(value)) return null
  return value
}

/**
 * Sanitize a node id (`uuid`/`parentUuid`, 3.1). Returns the id, or null when
 * it must be treated as absent (the caller counts `bad-id` when the raw value
 * was present).
 */
export function sanitizeId(value) {
  if (typeof value !== 'string') return null
  return ID_PATTERN.test(value) ? value : null
}

/** True for a lower-case transcript uuid. */
export function isUuid(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

/**
 * Bump a skip count in a `Map<string, number>`, keeping at most
 * `MAX_COUNT_KEYS` distinct keys; later distinct names fold into the reserved
 * `other` bucket. The Map can therefore never grow past a tiny constant no
 * matter how many distinct hostile type names arrive (3.1, criterion 3).
 */
export function countType(counts, name) {
  const key = String(name)
  if (counts.has(key)) {
    counts.set(key, counts.get(key) + 1)
    return counts
  }
  if (counts.size < MAX_COUNT_KEYS) {
    counts.set(key, 1)
    return counts
  }
  counts.set('other', (counts.get('other') ?? 0) + 1)
  return counts
}

// ---- classifyUser (transcript-format 3.2) ----

const DEMOTING_FLAGS = ['hostSaysNotTyped', 'mayNotBeTyped', 'textNotTyped', 'mayBeFromLink', 'fromConnector']

/** Read `message.content`: a string, an array of blocks, or absent. */
function readContent(line) {
  const message = line.message
  const content = message !== null && typeof message === 'object' ? message.content : undefined
  if (typeof content === 'string') return { form: 'string', text: content, blocks: [] }
  if (Array.isArray(content)) {
    const blocks = []
    for (const b of content) {
      if (b !== null && typeof b === 'object' && typeof b.type === 'string') blocks.push(b)
    }
    return { form: 'array', text: null, blocks }
  }
  return { form: 'none', text: null, blocks: [] }
}

function hasToolResult(content) {
  return content.form === 'array' && content.blocks.some((b) => b.type === 'tool_result')
}

function firstToolResultCallId(content) {
  const block = content.form === 'array' ? content.blocks.find((b) => b.type === 'tool_result') : undefined
  return block !== undefined && typeof block.tool_use_id === 'string' ? block.tool_use_id : null
}

/** True when the content is a string or only `text` (and optionally `image`) blocks. */
function isPlainContent(content, allowImages) {
  if (content.form === 'string') return true
  if (content.form === 'array') {
    return content.blocks.every((b) => b.type === 'text' || (allowImages && b.type === 'image'))
  }
  return false
}

function beginsWithCommandTag(content) {
  return content.form === 'string' && content.text.startsWith('<command-name')
}

/** The decoded text of a line (string content, or its text blocks joined). */
function lineText(line) {
  const content = readContent(line)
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
 * Classify a `user` line (transcript-format 3.2). Ordered rules, first match
 * wins; the result is default-deny: only a human-marked, non-demoted, plain
 * line is a `prompt` with `authority: "user"`. Everything else is a notice
 * class, a drop class, or a `tool_result` / `summary`.
 *
 * @param {object} line - a parsed transcript line object.
 * @returns {{class: string, authority?: 'user', callId?: string|null}}
 */
export function classifyUser(line) {
  const obj = line !== null && typeof line === 'object' && !Array.isArray(line) ? line : {}
  const isCompactSummary = obj.isCompactSummary === true
  const isSidechain = obj.isSidechain === true
  const isMeta = obj.isMeta === true
  const turnOrigin = obj.turnOrigin
  const origin = obj.origin
  const originKind = origin !== null && typeof origin === 'object' ? origin.kind : undefined
  const content = readContent(obj)

  // 1. Compaction summary.
  if (isCompactSummary) return { class: 'summary' }
  // 2. A tool-result line (callId from tool_use_id).
  if (hasToolResult(content)) return { class: 'tool_result', callId: firstToolResultCallId(content) }
  // 3. Sidechain.
  if (isSidechain) return { class: 'sidechain' }
  // 4. Injected classes (checked before the meta drop: they are conversation
  //    context, not plain meta).
  if (turnOrigin === 'peer' || originKind === 'peer') return { class: 'peer-message' }
  if (turnOrigin === 'host_synthetic') return { class: 'system-reminder' }
  if (turnOrigin === 'task_notification' || turnOrigin === 'scheduled' || originKind === 'task-notification') {
    return { class: 'other' }
  }
  // 5. Human prompt: both marks human, no demoting flag, not meta, plain text.
  if (originKind === 'human' && turnOrigin === 'human') {
    const demoted = DEMOTING_FLAGS.some((flag) => obj[flag] === true)
    if (!demoted && !isMeta && isPlainContent(content, true)) {
      return { class: 'prompt', authority: 'user' }
    }
    // A demoted, meta or non-plain human line falls through to rules 6-8.
  }
  // 6. Any other meta line.
  if (isMeta) return { class: 'meta' }
  // 7. No `turnOrigin` and no `origin`, plain, non-meta, not a command echo.
  const hasMarks = (turnOrigin !== undefined && turnOrigin !== null) || (origin !== undefined && origin !== null)
  if (!hasMarks && !isMeta && isPlainContent(content, false) && !beginsWithCommandTag(content)) {
    return { class: 'user-unclassified' }
  }
  // 8. Anything else (slash echoes, other shapes).
  return { class: 'other' }
}

// ---- parseCompactMetadata (transcript-format 1.6, criterion 6) ----

const COMPACT_ARRAY_CAP = 5000

function readStringKey(value, key) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value[key]
  return typeof v === 'string' ? v : null
}

function readNonNegativeInt(value, key) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value[key]
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null
}

function readOwnObject(value, key) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  if (!Object.hasOwn(value, key)) return null
  const v = value[key]
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : null
}

/** Read an id array, filtering invalid ids and capping the count (never hangs
 * on a multi-megabyte array: iteration stops at the cap). */
function readIdArray(value, cap) {
  if (!Array.isArray(value)) return []
  const out = []
  for (let i = 0; i < value.length && out.length < cap; i++) {
    const id = sanitizeId(value[i])
    if (id !== null) out.push(id)
  }
  return out
}

/**
 * Tolerant reader for a `compact_boundary` `compactMetadata` value (1.6). It
 * reads the observed key names (`trigger`, `preTokens`, `postTokens`,
 * `durationMs`, `preservedSegment`, `preservedMessages`) and ignores every
 * other key (the discovered-tool list and running-turn fields have no measured
 * key name: `Verify`). Arrays are capped at 5,000 and never throw.
 */
export function parseCompactMetadata(value) {
  const src = value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const seg = readOwnObject(src, 'preservedSegment') ?? {}
  const msgs = readOwnObject(src, 'preservedMessages') ?? {}
  return Object.freeze({
    trigger: readStringKey(src, 'trigger'),
    preTokens: readNonNegativeInt(src, 'preTokens'),
    postTokens: readNonNegativeInt(src, 'postTokens'),
    durationMs: readNonNegativeInt(src, 'durationMs'),
    preservedSegment: Object.freeze({
      headUuid: sanitizeId(seg.headUuid),
      anchorUuid: sanitizeId(seg.anchorUuid),
      tailUuid: sanitizeId(seg.tailUuid),
    }),
    preservedMessages: Object.freeze({
      anchorUuid: sanitizeId(msgs.anchorUuid),
      uuids: Object.freeze(readIdArray(msgs.uuids, COMPACT_ARRAY_CAP)),
      allUuids: Object.freeze(readIdArray(msgs.allUuids, COMPACT_ARRAY_CAP)),
    }),
  })
}

// ---- link hints (transcript-format 3.5) ----

const LOCAL_ID_SEARCH = /(?:^|[^A-Za-z0-9_])local_([0-9a-f]{6,64})(?![0-9a-f])/g
const UUID_SEARCH = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
const REMINDER_PHRASE = 'Claude Code session is'
const SIDE_NOTES_RE = /side-session-notes\/local_([0-9a-f]{6,64})(?![0-9a-f])/

/** Every `local_<hex>` id in a decoded text, unique and in first-seen order. */
export function findLocalIds(text) {
  if (typeof text !== 'string') return []
  const ids = []
  const seen = new Set()
  LOCAL_ID_SEARCH.lastIndex = 0
  let m
  while ((m = LOCAL_ID_SEARCH.exec(text)) !== null) {
    const id = 'local_' + m[1]
    if (!seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  return ids
}

/** A uuid in the same sentence as the reminder phrase, or null. */
export function findReminderUuid(text) {
  if (typeof text !== 'string') return null
  const idx = text.indexOf(REMINDER_PHRASE)
  if (idx === -1) return null
  const start = idx + REMINDER_PHRASE.length
  let end = text.length
  for (let i = start; i < text.length; i++) {
    if (text[i] === '.' || text[i] === '\n') {
      end = i
      break
    }
  }
  const tail = text.slice(start, end)
  UUID_SEARCH.lastIndex = 0
  const m = UUID_SEARCH.exec(tail)
  return m ? m[0] : null
}

/** The `local_<id>` after a `side-session-notes/` segment, or null. */
export function findSideNotesLocalId(text) {
  if (typeof text !== 'string') return null
  const m = SIDE_NOTES_RE.exec(text)
  return m ? 'local_' + m[1] : null
}

function linkRef(via, asserter, localId, claudeId) {
  return Object.freeze({ localId, claudeId, via, asserter, ambiguous: false, nameHint: null })
}

function reminderRefs(text) {
  const ids = findLocalIds(text)
  const uuid = findReminderUuid(text)
  if (ids.length === 0 && uuid === null) return []
  const refs = []
  let consumed = 0
  if (uuid !== null) {
    refs.push(linkRef('reminder', 'parent-reminder', ids[0] ?? null, uuid))
    consumed = 1
  }
  for (let i = consumed; i < ids.length; i++) {
    refs.push(linkRef('reminder', 'parent-reminder', ids[i], null))
  }
  return refs
}

/**
 * Extract link evidence from a line (3.5). Evidence comes only from the line
 * classes Claude Code injects: `system-reminder` user lines (form a, and the
 * id-only status reminders that feed the graph unresolved), `environment`
 * attachments and the first `queue-operation` line (form b), and the
 * `continued-in` / `derived-from` line types. A hint inside a `tool_result`,
 * assistant text, a prompt, a `user-unclassified` line or a peer message
 * creates nothing (peer `from` is a notice hint, never graph evidence,
 * linked-sessions 4). Only ids are stored, never a path.
 *
 * @param {object} line - a parsed transcript line object.
 * @param {{firstQueueOperation?: boolean}} [opts]
 * @returns {{localId: string|null, claudeId: string|null, via: string, asserter: string, ambiguous: boolean, nameHint: string|null}[]}
 */
export function extractLinkHints(line, { firstQueueOperation = false } = {}) {
  const obj = line !== null && typeof line === 'object' && !Array.isArray(line) ? line : {}
  const type = obj.type

  if (type === 'continued-in') {
    const claudeId = isUuid(obj.continuedInSessionId) ? obj.continuedInSessionId : null
    return claudeId === null ? [] : [linkRef('continued-in', 'continued-in', null, claudeId)]
  }

  if (type === 'derived-from') {
    const refs = []
    if (Array.isArray(obj.sessions)) {
      for (const s of obj.sessions) {
        if (isUuid(s)) refs.push(linkRef('derived-from', 'derived-from', null, s))
      }
    }
    return refs
  }

  if (type === 'attachment') {
    const att = obj.attachment
    const attType = att !== null && typeof att === 'object' ? att.type : undefined
    if (attType !== 'environment') return []
    const localId = findSideNotesLocalId(typeof obj.rendered === 'string' ? obj.rendered : '')
    return localId === null ? [] : [linkRef('side-notes', 'child-head', localId, null)]
  }

  if (type === 'queue-operation') {
    if (!firstQueueOperation) return []
    const localId = findSideNotesLocalId(typeof obj.content === 'string' ? obj.content : '')
    return localId === null ? [] : [linkRef('side-notes', 'child-head', localId, null)]
  }

  if (type === 'user' && classifyUser(obj).class === 'system-reminder') {
    return reminderRefs(lineText(obj))
  }

  return []
}

// ---- sidecar readers (transcript-format 3.4) ----

const SIDECAR_NAME_RE = /(?:^|[^A-Za-z0-9._-])tool-results\/([A-Za-z0-9._-]{1,128}\.txt)(?![A-Za-z0-9._/-])/

/**
 * Read the one key of a `custom-title.json` body (3.4): `customTitle`, when it
 * is a string. Invalid JSON, a non-object or a non-string value → null.
 */
export function parseCustomTitle(text) {
  if (typeof text !== 'string') return null
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return typeof value.customTitle === 'string' ? value.customTitle : null
}

/**
 * Find a `tool-results/<name>.txt` pointer name in a result text (3.4). Only a
 * name matching `^[A-Za-z0-9._-]{1,128}\.txt$` is accepted; the name (with its
 * `.txt`) is returned, and nothing else of the text is kept.
 */
export function findSidecarName(text) {
  if (typeof text !== 'string') return null
  const m = SIDECAR_NAME_RE.exec(text)
  return m ? m[1] : null
}
