/**
 * The tool limit of restored linked sessions (C10; linked-sessions.md 5.4 step
 * 6; threat model T-38, T-48, AC-59).
 *
 * A restored child may use at most the tools that the root could see when it was
 * restored. DSH gives a new agent all tools of the Host, and again after each
 * resume, so an `agent/created` listener puts the limit on every agent of the
 * child. DSH awaits that listener before the agent takes a turn.
 *
 * The limit fails closed. A child whose limit is not known (after a restart, until
 * it is restored again), is empty or could not be applied is blocked: a guard
 * refuses each of its calls. The guard also checks every allowed call against the
 * list, because DSH never hides a tool that another plugin gave to one agent, and
 * because a subagent of the child does not inherit its restriction. A subagent whose
 * ancestors are not all known may come from such a child, so it is blocked too.
 */

import { registerCodes } from './codes.js'
import { denial } from './denial.js'
import { visibleTools } from './host.js'

registerCodes('links-limit', {
  restrict: 'error',
  'child-tool-limit': 'info',
})

/** Children whose list is kept. The oldest is forgotten first and is then blocked. */
export const MAX_LIMITS = 1000
/** The transport of DSH's code mode. The calls inside it pass the guard one by one. */
const RUN_CODE = 'run_code'

const TEXTS = Object.freeze({
  blocked: (name) => `Linked session ${name} is blocked: its tool restriction could not be applied.`,
  // Said of a subagent of any depth, which is most often no linked session at all.
  uncertain: (name) => `Subagent ${name} is blocked: the Sessions that it comes from are not all known, because one cannot be read or there are too many levels between it and the main Session. It could belong to a linked session, whose tools are limited.`,
  outside: (name) => `Linked session ${name} may only use the tools that the session which restored it had.`,
})

/**
 * @param {object} services
 * @param {object} services.tools - `ctx.tools`.
 * @param {(agent: object) => {session: object, marker?: object, isUncertain?: boolean}[]} services.ancestryOf - of deliver.js.
 * @param {(agent: object) => {self: string}|undefined} [services.namesOf] - of `ctx.subagents`.
 */
export function createChildLimits({ tools, ancestryOf, namesOf }) {
  /** Session id of a child to `{allowed, isApplied}`: the names it may use, and how
   * the last try to apply them ended (undefined before the first one). */
  const limits = new Map()
  /** The agents whose context has the restriction. */
  const restricted = new WeakSet()

  const namesFor = (agent) => visibleTools(tools, agent).map(({ name }) => name)

  /**
   * Put the limit on a live agent. DSH then hides the other tools; the guard
   * refuses those that it cannot hide.
   * @returns {boolean} false when the agent stays blocked.
   */
  function restrict(agent) {
    const limit = limits.get(agent.session.id)
    if (limit === undefined) return false
    limit.isApplied = restricted.has(agent) || applyTo(agent, limit.allowed)
    return limit.isApplied
  }

  function applyTo(agent, allowed) {
    try {
      // DSH refuses a list with a tool that this agent does not have.
      const allow = namesFor(agent).filter((name) => allowed.has(name))
      if (allow.length === 0) return false
      agent.ctx.tools.restrict({ allow })
    } catch {
      return false
    }
    restricted.add(agent)
    return true
  }

  const isRestoredChild = ({ session, marker }) => marker?.role === 'child' && (session.header === undefined || session.header.origin === 'subagent')

  /**
   * What limits an agent: the list of its own Session or of the nearest restored
   * child it comes from. A subagent that was forked from a child has a copy of its
   * marker, so its own Session has no list and the search goes on to the original.
   * Without a list an ancestor that is missing or unreadable counts as such a child.
   * @returns {Set<string>|'blocked'|'uncertain'|undefined} undefined for every other agent;
   *   `uncertain` blocks too, when no such child was seen.
   */
  function limitOf(agent) {
    let isChild = false
    let isUncertain = false
    for (const step of ancestryOf(agent)) {
      const allowed = limits.get(step.session.id)?.allowed
      if (allowed !== undefined) {
        const isOwn = step.session.id === agent.session.id
        return allowed.size === 0 || (isOwn && !restricted.has(agent)) ? 'blocked' : allowed
      }
      isChild ||= isRestoredChild(step)
      isUncertain ||= step.isUncertain === true
    }
    if (isChild) return 'blocked'
    return isUncertain ? 'uncertain' : undefined
  }

  /** The name DSH gives the agent, or its Session id. */
  function nameOf(agent) {
    try {
      return namesOf(agent).self
    } catch {
      return agent.session.id
    }
  }

  return Object.freeze({
    /** Set the tools of a child, before its agent exists or for a later one. */
    set(sessionId, names) {
      const isApplied = limits.get(sessionId)?.isApplied
      limits.delete(sessionId)
      limits.set(sessionId, { allowed: new Set(names), isApplied })
      if (limits.size > MAX_LIMITS) limits.delete(limits.keys().next().value)
    },
    has: (sessionId) => limits.has(sessionId),
    forget(sessionId) { limits.delete(sessionId) },
    restrict,
    /** How the last try to limit an agent of this child ended; undefined when there was none. */
    isApplied: (sessionId) => limits.get(sessionId)?.isApplied,
    /** The tools that an agent sees now. */
    namesFor,
    /** The `agent/created` listener. A throw would fail the creation, so there is none. */
    async onCreated({ agent }) {
      if (limits.has(agent?.session?.id)) restrict(agent)
      return undefined
    },
    guard({ agent, name }) {
      if (agent === undefined || agent === null) return undefined
      let limit
      try {
        limit = limitOf(agent)
      } catch {
        limit = 'blocked'
      }
      if (limit === undefined) return undefined
      if (typeof limit === 'string') return denial('restrict', TEXTS[limit](nameOf(agent)))
      return name === RUN_CODE || limit.has(name) ? undefined : denial('child-tool-limit', TEXTS.outside(nameOf(agent)))
    },
  })
}
