/**
 * The list and preview caches (C11; ui.md 3 and 6; threat model T-34, T-63).
 *
 * A transcript is named only by a reference that a listing of this plugin gave
 * to the same Session in the same channel. Each listing has its own id, so a
 * later one cannot renumber it. A bare `#n` is for the command channel only, where
 * it means the newest listing that the command printed. Both caches live in memory
 * and hold ids, numbers and cleaned titles only.
 */

import { registerCodes } from './codes.js'
import { isValidId } from './paths.js'
import { err, ok } from './result.js'

registerCodes('ui-references', {
  'stale-list': 'error',
  'not-listed': 'error',
})

const LISTING_TTL_MS = 10 * 60 * 1000
const MAX_LISTINGS = 4
/** Rows of one listing. */
export const MAX_ROWS = 50
const MAX_PREVIEWS = 16

const REFERENCE_RE = /^(L[1-9][0-9]{0,8}-[0-9a-f]{4})#([1-9][0-9]{0,2})$/

const SHORT_RE = /^#([1-9][0-9]{0,2})$/

/** True for a text that can be a reference; it says nothing about the caches. */
export const isReference = (value) => typeof value === 'string' && (REFERENCE_RE.test(value) || SHORT_RE.test(value) || isValidId(value))

const stale = () => err('stale-list', 'This row is not in a current listing. Run the list again and use a reference from it.')

/**
 * @param {{now: () => number, random: () => string}} deps - `random` gives four
 *   hex characters.
 */
export function createListings({ now, random }) {
  const channels = { tool: new WeakMap(), command: new WeakMap() }

  function liveListings(session, channel) {
    const state = channels[channel].get(session)
    if (state === undefined) return new Map()
    for (const [id, { at }] of state.listings) if (now() - at > LISTING_TTL_MS) state.listings.delete(id)
    return state.listings
  }

  /** Keep a listing and return its id. Its rows count from 1. */
  function add(session, channel, refs) {
    const state = channels[channel].get(session) ?? { count: 0, listings: new Map() }
    channels[channel].set(session, state)
    const id = `L${++state.count}-${random()}`
    const listings = liveListings(session, channel)
    listings.set(id, { at: now(), refs: refs.slice(0, MAX_ROWS) })
    while (listings.size > MAX_LISTINGS) listings.delete(listings.keys().next().value)
    return id
  }

  /** The `{folderKey, transcriptId}` behind `L<k>#<n>`, a listed uuid or, for the command, `#<n>`. */
  function resolve(session, channel, reference) {
    const listings = liveListings(session, channel)
    const [, short] = SHORT_RE.exec(reference) ?? []
    if (short !== undefined) {
      if (channel !== 'command') return err('bad-arguments', 'A row number alone works only in the slash command. Use the whole reference, such as "L1-ab12#2".')
      const newest = [...listings.keys()].at(-1)
      return newest === undefined ? stale() : resolve(session, channel, `${newest}#${short}`)
    }
    const [, id, row] = REFERENCE_RE.exec(reference) ?? []
    if (id !== undefined) {
      const ref = listings.get(id)?.refs[Number(row) - 1]
      return ref === undefined ? stale() : ok(ref)
    }
    const found = new Map([...listings.values()].flatMap(({ refs }) => refs)
      .filter(({ transcriptId }) => transcriptId === reference).map((ref) => [ref.folderKey, ref]))
    if (found.size === 0) return err('not-listed', 'This transcript is not in a current listing. Run the list first.')
    if (found.size > 1) {
      return { ...err('ambiguous-id', 'This transcript is in more than one folder. Use the reference of its row.'), folderKeys: [...found.keys()] }
    }
    return ok(found.values().next().value)
  }

  return Object.freeze({ add, resolve })
}

/**
 * The previews that can still be confirmed. A preview counts only for the Session
 * and the channel it was made in.
 * @param {{now: () => number, ttlMs: number}} deps
 */
export function createPreviews({ now, ttlMs }) {
  let entries = []

  const isSame = (owner) => (entry) => entry.sessionId === owner.sessionId && entry.channel === owner.channel && entry.token === owner.token
  const drop = (owner) => { entries = entries.filter((entry) => !isSame(owner)(entry)) }

  return Object.freeze({
    /** Keep a preview and return the time at which it ends. */
    add(owner, preview) {
      drop(owner)
      const expiresAtMs = now() + ttlMs
      entries = [...entries, { ...owner, preview, expiresAtMs }].slice(-MAX_PREVIEWS)
      return expiresAtMs
    },
    find: (owner) => entries.find((entry) => isSame(owner)(entry) && now() < entry.expiresAtMs)?.preview,
    /** The newest preview of one Session and channel that `isWanted` accepts. */
    newest: ({ sessionId, channel }, isWanted) => entries
      .findLast((entry) => entry.sessionId === sessionId && entry.channel === channel && now() < entry.expiresAtMs && isWanted(entry.preview))?.preview,
    drop,
  })
}
