/**
 * What is known now about the linked sessions of each continued Session (C10;
 * linked-sessions.md 7): the outcome of its restores and its last link report. It
 * is in memory only, for the lines that the instruction provider adds. After a
 * restart every linked session is pending again, because its tool limit has to be set
 * again before it can work. One that is on no confirmed list is found among the
 * teammates of the Session (`setFound`).
 */

import { linkedText } from './notice-template.js'

/** Sessions that are kept; the one that was not used for the longest time goes first. */
const MAX_SESSIONS = 1024

export function createLinkBoard() {
  /** Session id to `{states, found, graph}`; `states` is `{name, status}` by local id. */
  const boards = new Map()

  function change(sessionId, fields) {
    const board = { states: {}, found: {}, graph: undefined, ...boards.get(sessionId), ...fields }
    boards.delete(sessionId)
    boards.set(sessionId, board)
    if (boards.size > MAX_SESSIONS) boards.delete(boards.keys().next().value)
  }

  return Object.freeze({
    /** Keep the rows of a restore (`restoreLinked`). */
    setRows(sessionId, rows) {
      const states = rows.map(({ localId, name, status }) => [localId, { name, status: status.startsWith('failed') ? 'failed' : 'restored' }])
      change(sessionId, { states: { ...boards.get(sessionId)?.states, ...Object.fromEntries(states) } })
    },
    /** Keep the restored linked sessions that are not on the confirmed list, as `[localId, {name}]`. */
    setFound(sessionId, entries) { change(sessionId, { found: Object.fromEntries(entries) }) },
    /** Keep the graph of the transcript that the Session continues. */
    setGraph(sessionId, graph) { change(sessionId, { graph }) },
    /**
     * The lines for the provider text of a Session; '' when there is none.
     * @param {string} sessionId
     * @param {object} linked - the confirmed list by local id.
     */
    textFor(sessionId, linked) {
      const { states = {}, found = {}, graph } = boards.get(sessionId) ?? {}
      const pending = Object.fromEntries(Object.entries({ ...found, ...linked }).map(([localId, { name }]) => [localId, { name, status: 'pending' }]))
      return linkedText({ ...pending, ...states }, graph)
    },
  })
}
