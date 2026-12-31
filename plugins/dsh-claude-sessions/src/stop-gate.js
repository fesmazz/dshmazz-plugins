/**
 * The stop gate (C8; hooks-policy.md 6.2; threat model T-49, T-50): it counts the
 * lines that a task adds, stops the tools that add them above a limit and, once per
 * turn, asks the model to report to the user before the turn ends.
 *
 * There is one counter for a Session and all its subagents, so a delegation does
 * not start a new one. It is in memory only: a restart sets it to zero, and so does
 * the user through `reset`. No tool can read or change it.
 *
 * The count is an approximation. It adds up what successful calls wrote and takes
 * nothing off for lines that were removed or written twice.
 */

import { registerCodes } from './codes.js'
import { SOURCE_KIND } from './continuation.js'
import { denial } from './denial.js'
import { err, ok } from './result.js'

registerCodes('stop-gate', {
  'hook-reset-refused': 'error',
  'hook-stop-gate': 'info',
})

/** Counters that are kept; the one that was not used for the longest time goes first. */
export const MAX_COUNTERS = 1024
const MAX_ANCESTORS = 8
/** Where the added text stands. For another tool every text argument counts. */
const TEXT_FIELDS = new Map([['write', 'content'], ['edit', 'new_string'], ['bash', 'command']])

const denyText = (count, max) => `Stop gate: this task has added about ${count} lines (limit ${max}). Stop, summarize the state, and ask the user to confirm or reset before continuing.`
const STEER_TEXT = 'Stop gate reached: tell the user where the work stands and ask whether to confirm or reset the gate before doing more.'

function countLines(text) {
  let lines = 0
  let start = 0
  while (start < text.length) {
    lines++
    const end = text.indexOf('\n', start)
    if (end === -1) break
    start = end + 1
  }
  return lines
}

function addedLines({ name, arguments: args }) {
  if (args === null || typeof args !== 'object') return 0
  const field = TEXT_FIELDS.get(name)
  const texts = typeof args[field] === 'string' ? [args[field]] : Object.values(args)
  return texts.reduce((sum, text) => sum + (typeof text === 'string' ? countLines(text) : 0), 0)
}

const isSubagent = (session) => session?.header?.origin === 'subagent'

/** The message in the form of DSH. A turn has one at most, so its number makes the id unique. */
const steerMessage = (session, turn) => Object.freeze({
  id: `claude-sessions-stop-gate-${session.id}-${turn}`,
  role: 'user',
  content: Object.freeze([Object.freeze({ type: 'text', text: STEER_TEXT })]),
  source: Object.freeze({ kind: SOURCE_KIND, form: 'notice', summary: 'Stop gate reached' }),
})

/**
 * @param {{tools: string[], maxAddedLines: number, steer: boolean}} settings
 * @param {object} services
 * @param {(agent: object) => object|undefined} services.governedBy - from deliver.js.
 * @param {(agent: object) => boolean} services.isInScope
 * @param {{get: (id: string) => object|undefined}} services.sessions - `ctx.sessions`.
 * @param {{rootOf: (agent: object) => object}} [services.subagents] - `ctx.subagents`.
 * @param {{turnBoundaryOf: (session: object) => {lastTurn: number}}} [services.agents] - `ctx.agents`.
 * @param {(code: string) => void} services.report
 */
export function createStopGate({ tools, maxAddedLines, steer }, { governedBy, isInScope, sessions, subagents, agents, report }) {
  const counted = new Set(tools)
  /** Session id of the root to its count. The id, because a Session that is opened again is another object. */
  const counters = new Map()
  /** The root of each subagent Session, once it is known. */
  const roots = new WeakMap()
  /** Agent to the turn of its last denial, and to the turn it was steered in. */
  const deniedIn = new WeakMap()
  const steeredIn = new WeakMap()

  function namedRoot(agent) {
    try {
      return subagents?.rootOf(agent)?.session
    } catch {
      // DSH throws while a subagent has no owner yet.
      return undefined
    }
  }

  /** The Session at the top of the subagent tree, or the nearest to it that is known. */
  function rootIdOf(agent) {
    const session = agent?.session
    if (!isSubagent(session)) return session?.id
    if (roots.has(session)) return roots.get(session)
    let root = namedRoot(agent) ?? session
    for (let step = 0; step < MAX_ANCESTORS && isSubagent(root); step++) {
      const parent = sessions?.get(root.header.parentSession)
      if (parent === undefined) break
      root = parent
    }
    if (isSubagent(root)) {
      const entry = governedBy(agent)
      return (entry?.sources?.[0] ?? entry)?.session?.id ?? root.header.parentSession ?? root.id
    }
    roots.set(session, root.id)
    return root.id
  }

  function add(id, lines) {
    const count = (counters.get(id) ?? 0) + lines
    counters.delete(id)
    counters.set(id, count)
    if (counters.size > MAX_COUNTERS) counters.delete(counters.keys().next().value)
  }

  /** The turn an agent is in, or undefined when DSH does not say. */
  function turnOf({ session }) {
    try {
      return agents?.turnBoundaryOf(session)?.lastTurn
    } catch {
      return undefined
    }
  }

  return {
    /** For the guard: the denial of a call that would pass the limit. */
    decide(exec) {
      const count = counters.get(rootIdOf(exec.agent)) ?? 0
      if (count + addedLines(exec) <= maxAddedLines) return undefined
      if (exec.agent !== undefined) deniedIn.set(exec.agent, turnOf(exec.agent))
      return denial('hook-stop-gate', denyText(count, maxAddedLines))
    },

    /** `tools/post-execute`: count what a successful call added; the result stays as it is. */
    async onPostExecute(exec, result, next) {
      try {
        if (counted.has(exec.name) && result.isError !== true && isInScope(exec.agent)) add(rootIdOf(exec.agent), addedLines(exec))
      } catch {
        report('hook-error')
      }
      return next()
    },

    /**
     * `agent/turn-stopping`: steer when the gate denied a call in this turn. A steer
     * opens another step and this event comes again, so a turn is steered once.
     */
    async onTurnStopping({ agent, turn, signal }) {
      try {
        if (!deniedIn.has(agent)) return
        const deniedTurn = deniedIn.get(agent) ?? turn
        deniedIn.delete(agent)
        // After a cancel, a steer would start a new turn. A denial of a turn that was cancelled is over.
        if (!steer || signal?.aborted || deniedTurn !== turn || steeredIn.get(agent) === turn) return
        steeredIn.set(agent, turn)
        agent.steer(steerMessage(agent.session, turn))
      } catch {
        report('hook-error')
      }
    },

    /** Set the counter of a Session to zero; refused for a subagent. */
    reset(agent) {
      const id = agent?.session?.id
      const root = namedRoot(agent)
      if (typeof id !== 'string' || isSubagent(agent.session) || (root !== undefined && root.id !== id)) {
        return err('hook-reset-refused', 'Only the user can reset the stop gate, in the main session.')
      }
      const lines = counters.get(id) ?? 0
      counters.delete(id)
      deniedIn.delete(agent)
      return ok({ lines })
    },
  }
}
