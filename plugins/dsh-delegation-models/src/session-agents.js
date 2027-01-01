/**
 * The agents of one session with the model calls of each: the session itself, its
 * subagents of every depth, and live Team members of DSH 0.2.1.
 *
 * DSH closes a subagent that has nothing left to do, and then only its stored log
 * tells what it used. Such a log is read once and kept until the subagent is live
 * again.
 */

import { usageRecords } from './usage.js'

/** Closed subagents whose records are kept; the oldest is forgotten first. */
const MAX_CLOSED = 500
const MAX_DEPTH = 12

const isText = (value) => typeof value === 'string' && value.trim().length > 0

/** The route the next call of an agent takes, as far as it is known. */
function routeOf(agent) {
  const { provider, model } = agent.options ?? {}
  if (isText(provider) && isText(model)) return { provider, model }
  try {
    const request = agent.session.requestContext?.()
    if (isText(request?.provider) && isText(request?.model)) return { provider: request.provider, model: request.model }
  } catch {
    // The route of the last call is shown instead.
  }
  return {}
}

/**
 * @param {(name: string) => object|undefined} service - optional services of DSH by name.
 * @param {object} agents - `ctx.agents`.
 */
export function createSessionAgents(service, agents) {
  /** Session id of a closed subagent to its usage records. */
  const closed = new Map()
  /** Agents created so far. */
  let created = 0

  /** What a fork copied from its parent was paid there. */
  const ownRecords = (events, inherited = 0) => usageRecords(events.slice(inherited))

  function liveRecords({ session }) {
    try {
      return ownRecords(session.snapshotEvents(), session.inheritedEventCount)
    } catch {
      return []
    }
  }

  async function closedRecords(id) {
    if (closed.has(id)) return closed.get(id)
    const before = created
    let records
    try {
      const { events, inheritedEventCount } = await service('sessionQuery').readSession(id)
      records = ownRecords(events, inheritedEventCount)
    } catch {
      return []
    }
    // The subagent may live again since the read began, and the records are old then.
    if (created !== before) return records
    closed.set(id, records)
    if (closed.size > MAX_CLOSED) closed.delete(closed.keys().next().value)
    return records
  }

  /** Name and role of a live agent that is in no list of subagents. */
  function identityOf(agent) {
    try {
      const member = service('agentTeams')?.membership?.(agent)
      if (member !== undefined) return { role: member.role, name: member.name ?? String(agent.id) }
    } catch {
      // No Team member.
    }
    return { role: 'subagent', name: String(agent.id) }
  }

  function isUnder(agent, rootId) {
    let current = agent
    for (let depth = 0; current !== undefined && depth < MAX_DEPTH; depth += 1) {
      if (String(current.id) === rootId) return true
      current = agents.get(current.session?.header?.parentSession)
    }
    return false
  }

  /** The subagents that DSH lists for a session; none when it has no such list. */
  async function listed(rootId) {
    try {
      const rows = await service('subagents').listDescendants(rootId)
      return rows.map(({ id, path, name, label }) => ({ id, role: 'subagent', name: isText(label) ? `${path ?? name} · ${label}` : path ?? name ?? id }))
    } catch {
      return []
    }
  }

  return {
    /** An agent that lives again adds to its log. */
    onCreated({ agent }) {
      created += 1
      closed.delete(String(agent.session.id))
    },

    /** The rows that `summarizeAgents` takes, the session itself first. */
    async read(root) {
      const rootId = String(root.id)
      const rows = new Map([[rootId, { id: rootId, role: 'lead', name: 'lead' }]])
      for (const row of await listed(rootId)) rows.set(row.id, row)
      for (const agent of agents.list()) {
        const id = String(agent.id)
        if (!rows.has(id) && isUnder(agent, rootId)) rows.set(id, { id, ...identityOf(agent) })
      }
      return Promise.all([...rows.values()].map(async (row) => {
        const agent = agents.get(row.id)
        if (agent === undefined) return { ...row, status: 'closed', records: await closedRecords(row.id) }
        return { ...row, status: agent.status, ...routeOf(agent), records: liveRecords(agent) }
      }))
    },
  }
}
