/**
 * The link between a Claude transcript and its DSH Session (C7;
 * session-import.md 4.1, 5.1; threat model T-26, T-33, AC-22, AC-28).
 *
 * The Session id is derived from the transcript id. The marker and two more
 * machine-readable lines (the previewed skills and the confirmed linked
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
 * unbroken block of lines above, with the marker on the second line. The same
 * words anywhere else are plain text.
 *
 * `createLedger` keeps the list of continued Sessions outside the Claude store
 * (session-import.md 4.6). It reaches the file through the functions of
 * `ledger-fs.js` and the Sessions through DSH, both handed in.
 *
 * Everything else here is pure and total: no function throws and none performs
 * I/O.
 */

import { isSkillEntry } from './agents-skills.js'
import { LOCAL_ID_PATTERN } from './format.js'
import {
  cleanEntry, ledgerEntryOf, ledgerPathFor, ledgerRegions, parseLedger, serializeLedger, verifyEntry,
} from './ledger.js'
import { isValidFolderKey, isValidId } from './paths.js'
import { err, isErr, ok } from './result.js'

/** `source.kind` of every message this plugin writes into a Session. */
export const SOURCE_KIND = 'claude-sessions'
/** The seed notice is looked for in this many leading events. Since DSH 0.3 those of a restored child's start come first. */
export const NOTICE_WINDOW = 32
/** Highest re-import suffix; after it the caller answers `id-collision`. */
export const MAX_IMPORTS = 9
/** Entries in the skills line. */
export const MAX_SKILL_ENTRIES = 128
/** Default of `links.maxChildren`. */
const DEFAULT_MAX_CHILDREN = 8
/** A longer record line is not parsed: a hostile Session must not cost memory. */
const MAX_RECORD_CHARS = 1024 * 1024
const MAX_CWD_CHARS = 4096

const MARKER_PREFIX = 'claude-sessions-marker: '
const SKILLS_PREFIX = 'claude-sessions-skills: '
const LINKED_PREFIX = 'claude-sessions-linked: '
/** The marker stands right after the one line of the notice header. */
const MARKER_LINE = 1

const SCHEMA_RE = /^\d{1,4}\.\d{1,4}$/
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

/** The marker on its fixed line and the record lines that follow it without a gap. */
function recordLines(text) {
  if (typeof text !== 'string') return []
  const [marker = '', second = '', third = ''] = text.split('\n', MARKER_LINE + 3).slice(MARKER_LINE)
  if (!marker.startsWith(MARKER_PREFIX)) return []
  if (second.startsWith(SKILLS_PREFIX)) return third.startsWith(LINKED_PREFIX) ? [marker, second, third] : [marker, second]
  return second.startsWith(LINKED_PREFIX) ? [marker, second] : [marker]
}

function readRecord(text, prefix) {
  const line = recordLines(text).find((candidate) => candidate.startsWith(prefix))
  return line === undefined ? undefined : parseRecord(line, prefix)
}

/**
 * True when the text holds a marker line at its place, valid or not. A notice with a line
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

/**
 * The valid skill entries of a list, at most 128; a repeated name counts once.
 * @param {unknown} entries - `{name, source, relPath}` each, see `isSkillEntry`.
 */
export function cleanSkillEntries(entries) {
  if (!Array.isArray(entries)) return []
  const names = new Set()
  const isNew = ({ name }) => !names.has(name) && names.add(name)
  return entries.filter((entry) => isSkillEntry(entry) && isNew(entry)).slice(0, MAX_SKILL_ENTRIES)
}

/** The skills line for the previewed entries; invalid ones are left out. */
export function skillsLine(entries) {
  return SKILLS_PREFIX + JSON.stringify(cleanSkillEntries(entries).map(({ name, source, relPath }) => [name, source, relPath]))
}

/**
 * Read the previewed skills of a seed notice.
 * @returns {{name: string, source: 'user'|'project', relPath: string}[]} empty
 *   when the line is absent, or when any part of it is invalid or a name comes
 *   twice: a damaged list exposes nothing.
 */
export function readSkillEntries(text) {
  const raw = readRecord(text, SKILLS_PREFIX)
  if (!Array.isArray(raw) || !raw.every((item) => Array.isArray(item) && item.length === 3)) return []
  const entries = cleanSkillEntries(raw.map(([name, source, relPath]) => ({ name, source, relPath })))
  return entries.length === raw.length ? entries : []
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

/**
 * The linked-sessions line for a list that `checkLinked` returned. A directory
 * name is not plugin text, so the characters of tags are written as JSON escapes;
 * they can only stand inside a string, so the parsed value is the same.
 */
export function linkedLine(linked) {
  const escaped = JSON.stringify(linked).replace(/[<>|]/g, (character) => `\\u00${character.charCodeAt(0).toString(16)}`)
  return LINKED_PREFIX + escaped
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

// ---- ledger ----

/** Stored Sessions that a rebuild looks at. */
export const MAX_REBUILD_HEADERS = 20000
/** Continuations shown per transcript, the newest first. */
export const MAX_SHOWN = 10
/** Entries checked per transcript to find those: false ones are skipped, and
 * without a bound a forged file could make one look read every Session. */
export const MAX_CHECKED = 100
/** Others can change the folder of the ledger. The file may be healthy. */
const UNSAFE = 'ledger-place-unsafe'
/** The longest delay a timer takes. */
const MAX_TIMER_MS = 2 ** 31 - 1

/** The answer of a promise, or a throw as soon as the signal aborts. */
async function until(promise, signal) {
  if (signal === undefined) return promise
  let stop
  const aborted = new Promise((_, reject) => {
    stop = () => reject(new Error('aborted'))
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
  })
  try {
    return await Promise.race([promise, aborted])
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

/** The marker of a stored Session, or undefined. Only its first events are read. */
async function storedMarker(persistence, sessionId, signal) {
  const handle = await persistence.open(sessionId, 'read', { signal })
  try {
    const { events } = await handle.read(0, NOTICE_WINDOW, { signal })
    return readMarker(noticeTextOf(events))
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * True when a Session can be the one its marker speaks of. A subagent forked from
 * a continued Session starts with a copy of its events, marker included, and is
 * no import: a root must have the id of its transcript, a child must be a
 * subagent.
 */
function isOwnMarker(marker, header) {
  if (marker.role === 'child') return header.origin === 'subagent'
  return Array.from({ length: MAX_IMPORTS }, (_, i) => sessionIdFor(marker.transcript, i + 1)).includes(header.id)
}

/** Drop the forks of restored children: the same child marker as the parent. */
function withoutForks(found) {
  const transcripts = new Map(found.map(({ entry }) => [entry.session, entry.transcript]))
  return found.filter(({ entry, parent }) => entry.role === 'root' || transcripts.get(parent) !== entry.transcript)
}

/**
 * The ledger of one plugin instance. Make one per process: all writes go through
 * its queue. An import and its gate only ever call `recordContinuation`.
 *
 * @param {object} deps
 * @param {object} deps.config - a normalized configuration (`ledger.*`,
 *   `store.dir`, `instructions.userClaudeDir`).
 * @param {Record<string, string|undefined>} deps.env - for `DSH_HOME`.
 * @param {{readLedger: Function, writeLedgerAtomic: Function, setAside: Function}} deps.files -
 *   the module `ledger-fs.js`.
 * @param {() => number} deps.now - the clock, in milliseconds.
 * @param {(ms: number) => AbortSignal} [deps.deadline]
 */
export function createLedger({ config, env, files, now, deadline = (ms) => AbortSignal.timeout(ms) }) {
  const maxEntries = config['ledger.maxEntries']
  const maxBytes = config['ledger.maxBytes']
  const regions = ledgerRegions(config)
  const place = ledgerPathFor(config, env)
  /** Set once the path is refused: the ledger then stays off for this run. */
  let refused = isErr(place) ? place : undefined
  /** Sessions whose entry was seen to be false (no such Session, or another
   * transcript); the next write leaves the entry out. */
  const disproved = new Set()
  /** The number of the last record of each Session: a look that began before it
   * has judged an older state. */
  const recordedAs = new Map()
  let records = 0
  /** The same for the last rebuild, which judged every Session anew. */
  let rebuiltAs = 0
  /** Entries recorded while a rebuild scans, which it may not have seen. */
  let recent
  let queue = Promise.resolve()

  const isOff = () => !config['ledger.enabled'] || refused !== undefined

  /** Run one file call and remember a refused path. */
  async function onFile(call) {
    const result = await call({ regions, maxBytes })
    if (isErr(result) && result.code === 'ledger-path-refused') refused = result
    return result
  }

  /** Run after all earlier writes. */
  function enqueue(work) {
    const turn = queue.then(work)
    queue = turn.catch(() => {})
    return turn
  }

  /** Read the file and say in what state it is; `isBad` files may be set aside.
   * An `unreadable` file may be healthy: it is left alone. */
  async function load() {
    const empty = { entries: [], discarded: 0, warnings: [], isBad: false }
    const read = await onFile((access) => files.readLedger(place.value, access))
    if (isErr(read)) {
      if (refused !== undefined) return { ...empty, state: 'off', warnings: [read.code] }
      if (read.code === 'io-error' || read.code === UNSAFE) return { ...empty, state: 'unreadable', warnings: [read.code] }
      const warnings = read.code === 'ledger-untrusted' ? [read.code, 'ledger-corrupt'] : ['ledger-corrupt']
      return { ...empty, state: 'corrupt', warnings, isBad: true }
    }
    if (read.value === null) return { ...empty, state: 'missing' }
    const { entries, discarded, corrupt } = parseLedger(read.value, { maxEntries, nowMs: now() })
    if (corrupt) return { ...empty, state: 'corrupt', warnings: ['ledger-corrupt'], isBad: true }
    return { ...empty, state: 'ok', entries, discarded, warnings: discarded > 0 ? ['ledger-discarded'] : [] }
  }

  /** What a failed file call answers: its own code only when the user can act on it. */
  const failure = (result, message) => refused ?? (result.code === UNSAFE ? err(UNSAFE, 'the folder of the ledger must belong to the user alone (mode 0700)') : err('ledger-write-failed', message))

  /** Replace the file with `change(current entries that were not disproved)`. Runs
   * inside the queue. */
  async function rewrite(change) {
    const current = await load()
    if (refused !== undefined || current.state === 'unreadable') return failure({ code: current.warnings[0] }, 'the ledger could not be read')
    if (current.isBad) {
      const moved = await onFile((access) => files.setAside(place.value, access))
      if (isErr(moved)) return failure(moved, 'the damaged ledger could not be set aside')
    }
    const nowMs = now()
    const isLeftOut = new Set(disproved)
    const next = change(current.entries.filter(({ session }) => !isLeftOut.has(session)))
    const { text, entries, dropped } = serializeLedger(next, { maxEntries, maxBytes, nowMs })
    const written = await onFile((access) => files.writeLedgerAtomic(place.value, text, { ...access, nowMs }))
    if (isErr(written)) return failure(written, 'the ledger could not be written')
    for (const session of isLeftOut) disproved.delete(session)
    return ok({ entries, dropped, discarded: current.discarded, warnings: current.warnings })
  }

  const failed = () => err('ledger-write-failed', 'the ledger could not be updated')

  /**
   * Add one continuation, after its Session was written. Fail-soft: it never
   * throws, and a failure is a warning of the import, not an error.
   *
   * @param {object} entry - a `LedgerEntry` of `ledger.js`: exactly
   *   `ledgerEntryOf(marker, sessionId)` with the marker of the seed notice:
   *   `{ transcript, session, importedAtMs, role: 'root'|'child', root: uuid|null,
   *   counts: { entries, dropped, bytes }, rules: 'on'|'off' }`. Any other or
   *   missing field makes it invalid.
   * @returns {Promise<object>} Result of `{ recorded, entries, dropped, discarded,
   *   warnings }`, with `recorded: false` when the ledger is switched off; or
   *   `ledger-write-failed`, `ledger-path-refused` or `ledger-place-unsafe`, to be
   *   shown as a warning.
   */
  async function recordContinuation(entry) {
    if (!config['ledger.enabled']) return ok({ recorded: false, entries: 0, dropped: 0, discarded: 0, warnings: [] })
    if (refused !== undefined) return refused
    const clean = cleanEntry(entry)
    if (clean === undefined) return err('ledger-write-failed', 'the ledger entry is not valid')
    recent?.push(clean)
    recordedAs.set(clean.session, ++records)
    disproved.delete(clean.session)
    try {
      const written = await enqueue(() => rewrite((entries) => [...entries, clean]))
      return isErr(written) ? written : ok({ recorded: true, ...written.value })
    } catch {
      return failed()
    }
  }

  /**
   * The entries that the stored Sessions prove. A Session is read one at a time.
   * `unscanned` holds the Sessions that a bound left out.
   */
  async function scanSessions(persistence, signal) {
    const all = await until(persistence.list({ signal }), signal)
    const candidates = all.map(({ header }) => header)
      .filter(({ id, origin }) => typeof id === 'string' && (id.startsWith('claude-') || origin === 'subagent'))
      // Newest first, so that a bound costs the oldest.
      .sort((a, b) => b.createdAt - a.createdAt)
    const found = []
    let skipped = 0
    let scanned = 0
    for (const header of candidates.slice(0, MAX_REBUILD_HEADERS)) {
      const marker = await until(storedMarker(persistence, header.id, signal), signal).catch(() => undefined)
      if (signal.aborted) break
      scanned++
      const entry = marker !== undefined && isOwnMarker(marker, header) ? cleanEntry(ledgerEntryOf(marker, header.id)) : undefined
      if (entry === undefined) skipped++
      else found.push({ entry, parent: header.parentSession })
    }
    const entries = withoutForks(found).map(({ entry }) => entry)
    return { entries, skipped: skipped + found.length - entries.length, unscanned: new Set(candidates.slice(scanned).map(({ id }) => id)) }
  }

  /**
   * Write the ledger anew from the markers of the stored Sessions. For the typed
   * command only: no tool may reach it.
   * @param {{persistence: object}} services - DSH's `sessionPersistence`.
   * @param {{signal?: AbortSignal}} [options] - an abort writes nothing.
   * @returns {Promise<object>} Result of `{ entries, skipped, dropped, discarded,
   *   truncated, warnings }`; `truncated` when a bound cut the scan: the
   *   entries that the ledger had for the Sessions not reached then stay; or
   *   `busy`, `aborted`, `ledger-path-refused`, `ledger-place-unsafe` or
   *   `ledger-write-failed`.
   */
  async function rebuildLedger({ persistence }, { signal } = {}) {
    if (refused !== undefined) return refused
    if (isOff()) return err('ledger-write-failed', 'the ledger is switched off')
    if (recent !== undefined) return err('busy', 'a rebuild is running')
    recent = []
    try {
      const limit = deadline(Math.min(config['ledger.rebuildTimeMs'], MAX_TIMER_MS))
      const scan = await scanSessions(persistence, signal === undefined ? limit : AbortSignal.any([signal, limit]))
      if (signal?.aborted) return err('aborted', 'the rebuild was cancelled')
      const written = await enqueue(() => rewrite((entries) => [
        ...entries.filter(({ session }) => scan.unscanned.has(session)), ...scan.entries, ...recent,
      ]))
      if (isErr(written)) return written
      rebuiltAs = ++records
      return ok({ ...written.value, skipped: scan.skipped, truncated: scan.unscanned.size > 0 })
    } catch {
      return signal?.aborted ? err('aborted', 'the rebuild was cancelled') : failed()
    } finally {
      recent = undefined
    }
  }

  /**
   * The true rows among the entries of one transcript, given newest first. The
   * values shown come from the marker when there is one. A false entry takes no
   * place and is left out of the next write, unless it was recorded again after
   * record number `since`, or by a rebuild.
   */
  async function verified(entries, persistence, since, signal) {
    const rows = []
    let mismatched = 0
    for (const entry of entries.slice(0, MAX_CHECKED)) {
      if (rows.length === MAX_SHOWN) break
      let marker
      const state = await verifyEntry(entry, {
        stat: (session) => until(persistence.stat(session, { signal }), signal),
        readMarker: async (session) => (marker = await until(storedMarker(persistence, session, signal), signal)),
        isOwn: (own, { header }) => isOwnMarker(own, header),
      })
      if (state === 'mismatch') mismatched++
      if (state === 'ok' || state === 'unverified') {
        // Without a marker the date is a claim of the file, and no import is in the future.
        const { session, importedAtMs, role } = marker === undefined
          ? { ...entry, importedAtMs: Math.min(entry.importedAtMs, now()) }
          : ledgerEntryOf(marker, entry.session)
        rows.push({ session, importedAtMs, role, state })
      } else if (Math.max(recordedAs.get(entry.session) ?? 0, rebuiltAs) <= since && disproved.size < maxEntries) {
        disproved.add(entry.session)
      }
    }
    return { rows, mismatched }
  }

  /**
   * Which Sessions continue these transcripts, for the list and the preview. A
   * hint for the reader, checked against each Session; it decides nothing. It
   * writes nothing: a damaged file stays until the next record or rebuild.
   * @param {{persistence: object}} services
   * @param {string[]} transcripts - the ids of one page.
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<{state: 'ok'|'missing'|'corrupt'|'unreadable'|'off',
   *   discarded: number, mismatched: number, warnings: string[], continued: Record<string,
   *   {session: string, importedAtMs: number, role: string, state: 'ok'|'unverified'}[]>}>}
   */
  async function continuedIn({ persistence }, transcripts, { signal } = {}) {
    const off = { state: 'off', discarded: 0, mismatched: 0, warnings: refused === undefined ? [] : [refused.code], continued: {} }
    if (isOff()) return off
    const since = records
    const { state, entries, discarded, warnings } = await load()
    const continued = {}
    let mismatched = 0
    for (const transcript of new Set(transcripts)) {
      const own = entries.filter((entry) => entry.transcript === transcript).reverse()
      const checked = await verified(own, persistence, since, signal)
      mismatched += checked.mismatched
      if (checked.rows.length > 0) continued[transcript] = checked.rows
    }
    return { state, discarded, mismatched, warnings: mismatched > 0 ? [...warnings, 'ledger-mismatch'] : warnings, continued }
  }

  return Object.freeze({ recordContinuation, rebuildLedger, continuedIn })
}
