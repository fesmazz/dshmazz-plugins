/**
 * The continuation ledger as data (C7; session-import.md 4.6; threat model
 * T-51 to T-53, AC-44 to AC-46).
 *
 * The ledger is one JSON file that says which DSH Sessions continue which Claude
 * transcripts. It is a hint: the marker in the Session is the truth, every entry
 * is built from a marker, and no entry holds a title, a text, a path or a cwd.
 * The file is read as untrusted input against a closed schema.
 *
 * This module does no I/O. `ledger-fs.js` owns the file; `createLedger` in
 * `continuation.js` joins the two.
 */

import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { isValidId } from './paths.js'
import { err, ok } from './result.js'
import { registerCodes } from './codes.js'

registerCodes('ledger', {
  'ledger-path-refused': 'error',
  'ledger-untrusted': 'error',
  'ledger-corrupt': 'warning',
  'ledger-write-failed': 'warning',
  'ledger-discarded': 'warning',
  'ledger-mismatch': 'warning',
})

/** The only file name a ledger may have; a wrong `ledger.path` can hit no other file. */
export const LEDGER_FILE = 'ledger.json'
const LEDGER_DIR = 'claude-sessions'
/** Defaults of `ledger.maxEntries` and `ledger.maxBytes`. */
const DEFAULT_MAX_ENTRIES = 5000
export const DEFAULT_MAX_BYTES = 4 * 1024 * 1024

const SESSION_RE = /^[A-Za-z0-9_-]{1,64}$/

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isCount = (value) => Number.isSafeInteger(value) && value >= 0

// ---- path ----

/** The DSH data root by DSH's own rule: `$DSH_HOME` unless blank, else `~/.dsh`. */
function dataRoot(env, home) {
  const configured = env.DSH_HOME
  if (typeof configured !== 'string' || configured.trim() === '') return join(home, '.dsh')
  if (configured === '~') return home
  return configured.startsWith('~/') ? join(home, configured.slice(2)) : configured
}

/**
 * The ledger path, checked by its spelling only. `ledger-fs.js` checks the real
 * place before every use, because a link or a new repository can change it.
 * @param {object} config - a normalized configuration.
 * @param {Record<string, string|undefined>} env - for `DSH_HOME`.
 * @param {{home?: string}} [options]
 * @returns {object} Result of the path, or `ledger-path-refused`. A relative data
 *   root is refused: it would put the file wherever DSH was started.
 */
export function ledgerPathFor(config, env, { home = homedir() } = {}) {
  const refuse = (message) => err('ledger-path-refused', message)
  const raw = config['ledger.path'] || join(dataRoot(env, home), LEDGER_DIR, LEDGER_FILE)
  if (!isAbsolute(raw) || raw.includes('\0')) return refuse('the ledger path must be absolute')
  const path = resolve(raw)
  if (basename(path) !== LEDGER_FILE) return refuse(`the ledger file must be named ${LEDGER_FILE}`)
  if (ledgerRegions(config).some((region) => isInside(region, path))) return refuse('the ledger may not lie inside a Claude folder')
  return ok(path)
}

/** The folders that the plugin never writes to. */
export function ledgerRegions(config) {
  return [config['store.dir'], config['instructions.userClaudeDir']]
}

/** True when `path` is `base` or lies under it; both are normalized. */
export function isInside(base, path) {
  return path === base || path.startsWith(base.endsWith('/') ? base : `${base}/`)
}

// ---- entries ----

/**
 * @typedef {object} LedgerEntry
 * @property {string} transcript - uuid of the Claude transcript.
 * @property {string} session - id of the DSH Session that continues it.
 * @property {number} importedAtMs
 * @property {'root'|'child'} role
 * @property {string|null} root - transcript uuid of the root of a child, else null.
 * @property {{entries: number, dropped: number, bytes: number}} counts
 * @property {'on'|'off'} rules
 */

const COUNT_KEYS = ['entries', 'dropped', 'bytes']

const ENTRY_FIELDS = Object.freeze({
  transcript: isValidId,
  session: (value) => typeof value === 'string' && SESSION_RE.test(value),
  importedAtMs: isCount,
  role: (value) => value === 'root' || value === 'child',
  root: (value) => value === null || isValidId(value),
  counts: (value) => hasExactly(value, COUNT_KEYS) && COUNT_KEYS.every((key) => isCount(value[key])),
  rules: (value) => value === 'on' || value === 'off',
})
const ENTRY_KEYS = Object.keys(ENTRY_FIELDS)

function hasExactly(value, keys) {
  return isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}

/**
 * A copy of a valid entry, or undefined. An entry with a field that is not in
 * the schema is invalid, so that no text can hide in one.
 * @returns {LedgerEntry|undefined}
 */
export function cleanEntry(value) {
  if (!hasExactly(value, ENTRY_KEYS) || !ENTRY_KEYS.every((key) => ENTRY_FIELDS[key](value[key]))) return undefined
  if ((value.role === 'child') !== (value.root !== null)) return undefined
  const { entries, dropped, bytes } = value.counts
  return { ...Object.fromEntries(ENTRY_KEYS.map((key) => [key, value[key]])), counts: { entries, dropped, bytes } }
}

/**
 * The entry of one import. Every field but the Session id comes from the marker,
 * so a rebuild gives the same entry.
 * @param {object} marker - of `markerOf` or `readMarker`.
 * @param {string} sessionId
 * @returns {LedgerEntry}
 */
export function ledgerEntryOf(marker, sessionId) {
  const { transcript, importedAtMs, role, root, entries, dropped, bytes, rules } = marker
  return { transcript, session: sessionId, importedAtMs, role, root, counts: { entries, dropped, bytes }, rules }
}

/**
 * Oldest first; the Session id makes the order total. A date in the future is
 * false, so it counts as the oldest: such an entry never pushes out a new one.
 */
function byAge(nowMs) {
  const isFalse = ({ importedAtMs }) => importedAtMs > nowMs
  return (a, b) => isFalse(b) - isFalse(a) || a.importedAtMs - b.importedAtMs || (a.session < b.session ? -1 : 1)
}

/** One entry per Session, the last one wins, oldest first, at most `maxEntries`. */
function arrange(entries, maxEntries, nowMs) {
  const bySession = new Map(entries.map((entry) => [entry.session, entry]))
  const sorted = [...bySession.values()].sort(byAge(nowMs))
  return sorted.slice(Math.max(0, sorted.length - maxEntries))
}

// ---- file text ----

const FILE_KEYS = ['v', 'updatedAtMs', 'entries']

/**
 * Read the text of a ledger file.
 * @param {string} text - untrusted.
 * @param {{maxEntries?: number, nowMs?: number}} [options] - `nowMs` tells which
 *   dates lie in the future.
 * @returns {{entries: LedgerEntry[], discarded: number, corrupt: boolean}}
 *   `corrupt` when the text is no ledger at all; `discarded` counts the entries
 *   that were invalid, repeated or over the cap.
 */
export function parseLedger(text, { maxEntries = DEFAULT_MAX_ENTRIES, nowMs = Infinity } = {}) {
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    raw = undefined
  }
  if (!hasExactly(raw, FILE_KEYS) || raw.v !== 1 || !isCount(raw.updatedAtMs) || !Array.isArray(raw.entries)) {
    return { entries: [], discarded: 0, corrupt: true }
  }
  const entries = arrange(raw.entries.map(cleanEntry).filter(Boolean), maxEntries, nowMs)
  return { entries, discarded: raw.entries.length - entries.length, corrupt: false }
}

/**
 * The text of a ledger file. The oldest entries go first when a cap is reached;
 * the byte cap holds here too, or the next read would refuse the file.
 * @param {LedgerEntry[]} entries
 * @param {{maxEntries?: number, maxBytes?: number, nowMs: number}} options
 * @returns {{text: string, entries: number, dropped: number}}
 */
export function serializeLedger(entries, { maxEntries = DEFAULT_MAX_ENTRIES, maxBytes = DEFAULT_MAX_BYTES, nowMs }) {
  const kept = arrange(entries, maxEntries, nowMs).map((entry) => JSON.stringify(entry))
  const head = `{"v":1,"updatedAtMs":${nowMs},"entries":[`
  const tail = ']}\n'
  // Entries are ASCII by schema, so characters are bytes; one more for each comma.
  let size = head.length + tail.length + kept.reduce((sum, line) => sum + line.length + 1, 0)
  let first = 0
  while (first < kept.length && size > maxBytes) size -= kept[first++].length + 1
  const lines = kept.slice(first)
  return { text: head + lines.join(',') + tail, entries: lines.length, dropped: entries.length - lines.length }
}

// ---- verification ----

/**
 * Check one entry against its Session.
 * @param {LedgerEntry} entry
 * @param {{stat: (session: string) => Promise<unknown>,
 *   readMarker: (session: string) => Promise<object|undefined>,
 *   isOwn?: (marker: object, stat: unknown) => boolean}} session - `stat` answers
 *   undefined when there is no such Session; `isOwn` is false for a marker that the
 *   Session only copied.
 * @returns {Promise<'ok'|'gone'|'mismatch'|'unverified'>} a Session that cannot
 *   be asked is `unverified`, never `gone`.
 */
export async function verifyEntry(entry, { stat, readMarker, isOwn = () => true }) {
  try {
    const found = await stat(entry.session)
    if (found === undefined) return 'gone'
    const marker = await readMarker(entry.session)
    if (marker === undefined) return 'unverified'
    return marker.transcript === entry.transcript && isOwn(marker, found) ? 'ok' : 'mismatch'
  } catch {
    return 'unverified'
  }
}
