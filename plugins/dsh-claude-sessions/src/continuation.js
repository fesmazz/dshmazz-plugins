/**
 * The link between a Claude transcript and its DSH Session (C7;
 * session-import.md 4.1, 5.1; threat model T-26, T-33, AC-22, AC-28).
 *
 * The Session id is derived from the transcript id. The marker and two more
 * machine-readable lines (the previewed skill names and the confirmed linked
 * sessions) stand in the seed notice, the first message of an imported Session:
 *
 *     <notice header>
 *     claude-sessions-marker: {...}
 *     claude-sessions-skills: [...]        (optional)
 *     claude-sessions-linked: {...}        (optional)
 *
 * They decide whether instructions and project rules reach a Session, so they
 * are read back strictly and only from that place: `noticeTextOf` picks the
 * plugin's own notice out of the events, and the readers accept only the
 * unbroken block of lines above. The same words anywhere else are plain text.
 *
 * The module is pure and total: no function throws and none performs I/O.
 */

import { LOCAL_ID_PATTERN } from './format.js'
import { isValidFolderKey, isValidId } from './paths.js'

/** `source.kind` of every message this plugin writes into a Session. */
export const SOURCE_KIND = 'claude-sessions'
/** The seed notice is looked for in this many leading events. */
export const NOTICE_WINDOW = 16
/** Highest re-import suffix; after it the caller answers `id-collision`. */
export const MAX_IMPORTS = 9
/** Names in the skills line. */
export const MAX_SKILL_NAMES = 128
/** Default of `links.maxChildren`. */
const DEFAULT_MAX_CHILDREN = 8
/** A longer record line is not parsed: a hostile Session must not cost memory. */
const MAX_RECORD_CHARS = 1024 * 1024
const MAX_CWD_CHARS = 4096

const MARKER_PREFIX = 'claude-sessions-marker: '
const SKILLS_PREFIX = 'claude-sessions-skills: '
const LINKED_PREFIX = 'claude-sessions-linked: '

const SCHEMA_RE = /^\d{1,4}\.\d{1,4}$/
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const TEAMMATE_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/
const HEAD_RE = /^[0-9a-f]{32}$/
/** Control, format (bidi, zero-width) and line-separator characters. */
const INVISIBLE_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isCount = (value) => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)

// ---- Session ids ----

/**
 * The Session id of the n-th import of a transcript.
 * @param {string} transcriptId - a lower-case uuid.
 * @param {number} [n] - 1 for the first import, 2 to 9 for a repeated one.
 * @returns {string|undefined} `claude-<uuid>` or `claude-<uuid>-<n>`; undefined
 *   for any other transcript id (`invalid-transcript-id`) or number, so that no
 *   transcript text can become part of a storage path.
 */
export function sessionIdFor(transcriptId, n = 1) {
  if (!isValidId(transcriptId) || !Number.isInteger(n) || n < 1 || n > MAX_IMPORTS) return undefined
  return n === 1 ? `claude-${transcriptId}` : `claude-${transcriptId}-${n}`
}

// ---- marker ----

/** Every marker field and its check. The marker is a closed schema: a field
 * that is not listed (a path, a cwd) makes it invalid. */
const MARKER_FIELDS = Object.freeze({
  v: (value) => value === 1,
  transcript: isValidId,
  importedAtMs: isCount,
  schema: (value) => typeof value === 'string' && SCHEMA_RE.test(value),
  mode: (value) => value === 'compacted' || value === 'whole',
  entries: isCount,
  dropped: isCount,
  bytes: isCount,
  stable: (value) => typeof value === 'boolean',
  rules: (value) => value === 'on' || value === 'off',
  role: (value) => value === 'root' || value === 'child',
  root: (value) => value === null || isValidId(value),
})

/**
 * The marker of one import: counts and switches, no content and no cwd.
 * @param {object} model - a validated `NormalizedSession`.
 * @param {{importedAtMs: number, rules?: 'on'|'off', role?: 'root'|'child',
 *   root?: string|null}} options - `root` is the root transcript id of a child.
 *   Rules are on unless they are switched off explicitly.
 * @returns {object} a `Marker` (session-import 2).
 */
export function markerOf(model, { importedAtMs, rules = 'on', role = 'root', root = null }) {
  return {
    v: 1,
    transcript: model.source.transcriptId,
    importedAtMs,
    schema: model.schemaVersion,
    mode: model.context.mode,
    entries: model.entries.length,
    dropped: model.context.truncation.entriesDropped,
    bytes: model.source.byteLength,
    stable: model.source.stable === true,
    rules: rules === 'off' ? 'off' : 'on',
    role,
    root: role === 'child' ? root : null,
  }
}

/** The marker as its one line of the seed notice. */
export function markerLine(marker) {
  return MARKER_PREFIX + JSON.stringify(marker)
}

/** The value of one record line, or undefined when it is not JSON. */
function parseRecord(line, prefix) {
  if (line.length > MAX_RECORD_CHARS) return undefined
  try {
    return JSON.parse(line.slice(prefix.length))
  } catch {
    return undefined
  }
}

/** The marker line and the record lines that follow it without a gap. */
function recordLines(text) {
  if (typeof text !== 'string') return []
  const lines = text.split('\n')
  const start = lines.findIndex((line) => line.startsWith(MARKER_PREFIX))
  if (start === -1) return []
  const [marker, second = '', third = ''] = lines.slice(start, start + 3)
  if (second.startsWith(SKILLS_PREFIX)) return third.startsWith(LINKED_PREFIX) ? [marker, second, third] : [marker, second]
  return second.startsWith(LINKED_PREFIX) ? [marker, second] : [marker]
}

function readRecord(text, prefix) {
  const line = recordLines(text).find((candidate) => candidate.startsWith(prefix))
  return line === undefined ? undefined : parseRecord(line, prefix)
}

/**
 * True when the text holds a marker line, valid or not. A notice with a line
 * that `readMarker` refuses is a damaged import, not an ordinary Session.
 */
export function hasMarkerLine(text) {
  return recordLines(text).length > 0
}

/**
 * Read the marker of a seed notice. Only the first marker line counts: when it
 * is invalid, a later one is not tried.
 * @param {string} text - the text of the plugin's own notice (`noticeTextOf`).
 * @returns {object|undefined} the `Marker`; a missing `rules` reads as `on` and a
 *   missing `role` as `root`.
 */
export function readMarker(text) {
  const raw = readRecord(text, MARKER_PREFIX)
  if (!isRecord(raw)) return undefined
  const marker = { rules: 'on', role: 'root', root: null, ...raw }
  if (!Object.keys(marker).every((key) => Object.hasOwn(MARKER_FIELDS, key))) return undefined
  if (!Object.entries(MARKER_FIELDS).every(([key, valid]) => valid(marker[key]))) return undefined
  if ((marker.role === 'child') !== (marker.root !== null)) return undefined
  return Object.fromEntries(Object.keys(MARKER_FIELDS).map((key) => [key, marker[key]]))
}

// ---- previewed skills ----

/** The valid, distinct skill names of a list, at most 128. */
export function cleanSkillNames(names) {
  if (!Array.isArray(names)) return []
  const valid = names.filter((name) => typeof name === 'string' && SKILL_NAME_RE.test(name))
  return [...new Set(valid)].slice(0, MAX_SKILL_NAMES)
}

/** The skills line for the previewed names; invalid names are left out. */
export function skillsLine(names) {
  return SKILLS_PREFIX + JSON.stringify(cleanSkillNames(names))
}

/**
 * Read the previewed skill names of a seed notice.
 * @returns {string[]} empty when the line is absent, or when any part of it is
 *   invalid: a damaged list exposes nothing.
 */
export function readSkillNames(text) {
  const raw = readRecord(text, SKILLS_PREFIX)
  const names = cleanSkillNames(raw)
  return Array.isArray(raw) && names.length === raw.length ? names : []
}

// ---- confirmed linked sessions ----

/** An absolute directory without `..`, control or invisible characters. */
function isConfirmedCwd(value) {
  return typeof value === 'string' && value.length > 1 && value.length <= MAX_CWD_CHARS &&
    value.startsWith('/') && !INVISIBLE_RE.test(value) && !value.split('/').includes('..')
}

const LINKED_FIELDS = Object.freeze({
  name: (value) => typeof value === 'string' && TEAMMATE_NAME_RE.test(value) && value !== 'lead',
  uuid: isValidId,
  folderKey: isValidFolderKey,
  bytes: isCount,
  head: (value) => typeof value === 'string' && HEAD_RE.test(value),
  cwd: isConfirmedCwd,
  role: (value) => value === 'child',
})

/**
 * Check a confirmed child list. The same check runs before the list is written
 * and after it is read, so a child that would be lost later is seen at import.
 * @param {object} linked - entries by `local_<id>`.
 * @param {number} [maxChildren] - `links.maxChildren`.
 * @returns {{linked: object, dropped: number}} the valid entries and the count of
 *   the others; a repeated teammate name is invalid, because names are addresses.
 */
export function checkLinked(linked, maxChildren = DEFAULT_MAX_CHILDREN) {
  const source = isRecord(linked) ? Object.entries(linked) : []
  const kept = []
  const names = new Set()
  for (const [localId, entry] of source) {
    if (kept.length >= maxChildren) break
    if (!LOCAL_ID_PATTERN.test(localId) || !isRecord(entry) || names.has(entry.name)) continue
    if (!Object.entries(LINKED_FIELDS).every(([key, valid]) => Object.hasOwn(entry, key) && valid(entry[key]))) continue
    names.add(entry.name)
    kept.push([localId, Object.fromEntries(Object.keys(LINKED_FIELDS).map((key) => [key, entry[key]]))])
  }
  return { linked: Object.fromEntries(kept), dropped: source.length - kept.length }
}

/** The linked-sessions line for a list that `checkLinked` returned. */
export function linkedLine(linked) {
  return LINKED_PREFIX + JSON.stringify(linked)
}

/**
 * Read the confirmed child list of a seed notice and count what was refused.
 * @param {string} text - the text of the plugin's own notice.
 * @param {{maxChildren?: number}} [options] - `links.maxChildren`.
 * @returns {{linked: object, dropped: number}}
 */
export function inspectLinked(text, { maxChildren } = {}) {
  return checkLinked(readRecord(text, LINKED_PREFIX), maxChildren)
}

/** The confirmed child list of a seed notice; `{}` when there is none. */
export function readLinked(text, options) {
  return inspectLinked(text, options).linked
}

// ---- position ----

/**
 * The text of the plugin's seed notice, or undefined for a Session that has
 * none. Only the first notice of this plugin within the leading events counts,
 * so a marker in a prompt, a tool result, another producer's message, a quoted
 * notice or a late event is never read.
 * @param {object[]} events - the Session events from sequence 0.
 */
export function noticeTextOf(events) {
  if (!Array.isArray(events)) return undefined
  const notice = events.slice(0, NOTICE_WINDOW).find((event) => event?.type === 'user/message' &&
    event.data?.source?.kind === SOURCE_KIND && event.data.source.form === 'notice')
  const content = notice?.data.content
  if (!Array.isArray(content) || content.length !== 1) return undefined
  return content[0]?.type === 'text' && typeof content[0].text === 'string' ? content[0].text : undefined
}
