/**
 * Reading the transcript of a confirmed linked session (C10; linked-sessions.md 6;
 * threat model T-40, T-59, AC-52).
 *
 * `readPage` gives the messages before a line, `searchLinked` the places where
 * words stand. Both open only the transcript that the user confirmed, and only
 * while it still is that one. What they return is quoted and has the secret shapes
 * masked like an import. Tool results and reasoning are left out.
 *
 * `createReadBudget` limits how often and how much a Session reads. A read that
 * would pass a limit gives an error and no part of the text.
 */

import { registerCodes } from './codes.js'
import { FLAGS, hasFlag, isConversational } from './context.js'
import { isoTime } from './display.js'
import { fence } from './fence.js'
import { classifyUser } from './format.js'
import { readCharge, scanCharge } from './gate.js'
import { confirmedFile, isSameFile } from './links-restore.js'
import { redactShown } from './redact.js'
import { err, isErr, ok } from './result.js'
import { truncateUtf8, utf8ByteLength } from './text.js'
import { displayName } from './toolmap.js'

registerCodes('links-read', { 'line-not-found': 'error' })

/** Hits of one search and bytes of one excerpt (linked-sessions 6). */
export const MAX_HITS = 20
export const EXCERPT_BYTES = 300
/** Text before a hit that is shown with it. */
const EXCERPT_LEAD = 80
/** Text of one message in a page. */
export const MAX_MESSAGE_BYTES = 16 * 1024
/** Trees and turns whose use is kept; the one that was not used for the longest time goes first. */
const MAX_COUNTERS = 1024

const aborted = () => err('aborted', 'The request was cancelled.')
/** The advice of the gate is for an import. Here no choice of linked sessions helps. */
const noRoom = (refused, message) => (refused.code === 'too-large' ? err('too-large', message) : refused)
const changed = () => err('child-changed', 'The transcript is not the one that was confirmed, or it changed while it was read. Read it again. If that fails too, import the original session again with `reimport`, confirm the linked session there and read it in the new Session.')

// ---- budget ----

/** Keep `value` as the newest of a map that has a bounded size. */
function remember(map, key, value) {
  map.delete(key)
  map.set(key, value)
  if (map.size > MAX_COUNTERS) map.delete(map.keys().next().value)
}

const tooManyReads = ({ calls }) => err('busy', `Linked sessions were read ${calls} times in this turn, which is the limit of links.readsPerTurn. Go on with what you have, or read more in the next turn.`)
/** Some of the calls that run may still be refused and taken back, so the limit is not reached for sure. */
const tooManyAtOnce = ({ calls, running }) => err('busy', `This read was not started: ${running} other reads of linked sessions are not finished, and with them the ${calls} reads that links.readsPerTurn allows in one turn are taken. One that ends as busy is given back, so try again when they have ended.`)

/** @param {Record<string, unknown>} config - `links.readsPerTurn` and `links.readBytesPerTree`. */
export function createReadBudget(config) {
  const turns = new Map()
  const bytes = new Map()
  return Object.freeze({
    /**
     * Count one call, before its work: calls that run at the same time then share
     * the limit. A Session whose turn is not known has one count for all.
     * @param {string} sessionId
     * @param {number} [turn]
     * @returns {object} Result of a function that has to be called when the call has
     *   ended: with `{isRead: true}` it stays counted, without it is taken back, for
     *   one that the gate did not let in.
     */
    countCall(sessionId, turn) {
      const last = turns.get(sessionId)
      const count = last !== undefined && last.turn === turn ? last : { turn, calls: 0, running: 0 }
      if (count.calls >= config['links.readsPerTurn']) return count.running > 0 ? tooManyAtOnce(count) : tooManyReads(count)
      count.calls++
      count.running++
      remember(turns, sessionId, count)
      return ok(({ isRead = false } = {}) => {
        count.running--
        if (!isRead) count.calls--
      })
    },
    /** Take the bytes of an answer from what the tree may still read. */
    take(rootId, size) {
      const used = bytes.get(rootId) ?? 0
      if (used + size > config['links.readBytesPerTree']) return err('too-large', 'This answer would pass links.readBytesPerTree, the text that a Session may read of its linked sessions. Nothing of it is shown. A page with a smaller `limit`, or a search in one linked session, may still fit.')
      remember(bytes, rootId, used + size)
      return ok(true)
    },
  })
}

// ---- lines ----

const isBlock = (block) => block !== null && typeof block === 'object'

/** The text of a message line and the names of the tools it calls. */
function textOf({ message }) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(isBlock).map(({ type, text, name }) => {
    if (type === 'text' && typeof text === 'string') return text
    return type === 'tool_use' ? `[called ${displayName(name, 1)}]` : ''
  }).filter((part) => part !== '').join('\n')
}

/** Whose words a line holds. Text that Claude Code put in is not the user's. */
function roleOf(node, line) {
  if (node.type === 'assistant') return 'assistant'
  const { class: kind } = classifyUser(line)
  return kind === 'prompt' ? 'user' : kind === 'summary' ? 'summary' : 'other'
}

/**
 * A name for each message. One uuid can stand in a transcript more than once; then
 * the later ones get a number, so that a page never goes on from the wrong one. No
 * recorded uuid looks like such a name, because the reader takes none with a `#`.
 * Lines are only added at the end, so a name stays the same.
 */
function withNames(nodes) {
  const counts = new Map()
  return nodes.map((node) => {
    const count = (counts.get(node.uuid) ?? 0) + 1
    counts.set(node.uuid, count)
    return { node, name: count === 1 ? node.uuid : `${node.uuid}#${count}` }
  })
}

/**
 * The messages of a confirmed transcript in the order of the file, as `{node, name}`.
 * The table of its lines stays charged until the work is done.
 */
async function openLines(services, entry, admission) {
  const { store, config } = services
  const { signal } = admission
  const file = await confirmedFile(services, entry, signal)
  if (isErr(file)) return file
  const charge = admission.reserve(scanCharge(config))
  if (isErr(charge)) return noRoom(charge, 'Opening a transcript needs more memory than import.budgetBytes allows. Raise import.budgetBytes, or lower limits.maxNodes.')
  const tree = await store.scan(file.value.ref, { signal })
  if (signal.aborted) return aborted()
  if (isErr(tree)) return tree
  const lines = withNames(tree.value.nodes.filter((node) => isConversational(node) && !hasFlag(node, FLAGS.META)))
  const unreadable = tree.value.nodes.filter((node) => hasFlag(node, FLAGS.OVERSIZE)).length

  /** One message, masked, or null for a line without text of its own. */
  async function read({ node, name }) {
    const line = await store.readLine(file.value.ref, node)
    if (signal.aborted) return aborted()
    if (isErr(line)) return changed()
    if (line.value.isApiErrorMessage === true) return ok(null)
    const { text } = redactShown(textOf(line.value), config['redact.mode'])
    return ok(text.trim() === '' ? null : { line: name, role: roleOf(node, line.value), at: isoTime(node.tsMs), text })
  }
  return ok({ lines, unreadable, read, release: charge.value, isSame: () => isSameFile(services, entry, file.value, signal) })
}

// ---- a page ----

function quotedMessage({ text, ...message }) {
  const cut = truncateUtf8(text, MAX_MESSAGE_BYTES)
  return { ...message, isCut: cut !== text, text: fence('linked-transcript', cut) }
}

/**
 * The last messages before a line, or the last ones of the transcript.
 * @param {object} services - `store`, `config`.
 * @param {{entry: object, before?: string, limit: number}} request - `entry` of the
 *   confirmed list, `limit` lines at most.
 * @param {object} admission - of the gate; it holds the lock of the transcript.
 * @returns {Promise<object>} Result of `{messages, nextBefore, unreadable}`;
 *   `nextBefore` is null at the start of the transcript.
 */
export async function readPage(services, { entry, before, limit }, admission) {
  const opened = await openLines(services, entry, admission)
  if (isErr(opened)) return opened
  const { lines, unreadable, read, isSame } = opened.value
  const end = before === undefined ? lines.length : lines.findIndex(({ name }) => name === before)
  if (end < 0) return err('line-not-found', 'The line in `before` is not a message of this transcript. Use the value that the last page gave.')
  const start = Math.max(0, end - limit)
  const page = lines.slice(start, end)
  const charge = admission.reserve(readCharge(page.reduce((sum, { node }) => sum + node.length, 0)))
  if (isErr(charge)) {
    return noRoom(charge, page.length > 1
      ? 'The messages of this page, with their images, need more memory than import.budgetBytes allows. Read fewer of them with a smaller `limit`.'
      : 'This message, with its images, needs more memory than import.budgetBytes allows. Raise import.budgetBytes, or find what you need in it with a `query`.')
  }
  const messages = []
  for (const line of page) {
    const message = await read(line)
    if (isErr(message)) return message
    if (message.value !== null) messages.push(quotedMessage(message.value))
  }
  if (!await isSame()) return changed()
  return ok({ messages, nextBefore: start === 0 ? null : page[0].name, unreadable })
}

// ---- a search ----

const escapeRegExp = (text) => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')

/** At most 300 bytes around a hit, never cut inside a character. */
function excerptAt(text, index) {
  const lead = [...text.slice(Math.max(0, index - EXCERPT_LEAD), index)]
  // The first one can be the second half of a character.
  if (/^[\uDC00-\uDFFF]$/.test(lead[0] ?? '')) lead.shift()
  return fence('linked-transcript', truncateUtf8(lead.join('') + text.slice(index, index + EXCERPT_BYTES), EXCERPT_BYTES))
}

/**
 * Find words in the messages of confirmed linked sessions, without regard to case.
 * The search stops at 20 hits and says so; when its time is over it gives an error.
 * @param {object} services - `store`, `config`.
 * @param {{entries: [string, object][], query: string, deadline: AbortSignal}} request
 * @param {object} admission - of the gate.
 * @returns {Promise<object>} Result of `{hits, isComplete, unreadable}`.
 */
export async function searchLinked(services, { entries, query, deadline }, admission) {
  const tooSlow = () => err('too-large', 'The search took longer than links.searchTimeMs, so it has no answer. Search one linked session with `linkedId`, or read its last pages.')
  const timed = { ...admission, signal: AbortSignal.any([admission.signal, deadline]) }
  // An abort is one of the caller, unless only the deadline is over.
  const settle = (result) => (isErr(result) && deadline.aborted && !admission.signal.aborted ? tooSlow() : result)
  const wanted = new RegExp(escapeRegExp(query), 'iu')
  const hits = []
  let unreadable = 0
  for (const [linkedId, entry] of entries) {
    const locked = admission.lock(entry.uuid)
    if (isErr(locked)) return locked
    const opened = await openLines(services, entry, timed)
    if (isErr(opened)) return { ...settle(opened), child: linkedId }
    unreadable += opened.value.unreadable
    for (const line of opened.value.lines) {
      const message = await opened.value.read(line)
      if (isErr(message)) return { ...settle(message), child: linkedId }
      const found = message.value === null ? null : wanted.exec(message.value.text)
      if (found === null) continue
      if (hits.length === MAX_HITS) return await opened.value.isSame() ? ok({ hits, isComplete: false, unreadable }) : { ...settle(changed()), child: linkedId }
      const { text, ...place } = message.value
      hits.push({ linkedId, ...place, text: excerptAt(text, found.index) })
    }
    if (!await opened.value.isSame()) return { ...settle(changed()), child: linkedId }
    opened.value.release()
    locked.value()
  }
  return ok({ hits, isComplete: true, unreadable })
}

/** The bytes of quoted text in an answer. */
export const quotedBytes = (rows) => rows.reduce((sum, { text }) => sum + utf8ByteLength(text), 0)
