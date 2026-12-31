/**
 * The bound on messages inside a restored tree (C10; linked-sessions.md 6; threat
 * model T-47, AC-42).
 *
 * Restored linked sessions and the Session that restored them can answer each
 * other without end. DSH has no limit for its `send_message`, so a listener and a
 * guard count the calls and refuse them above a limit. A call counts when the
 * sender or the target is a restored child or comes from one: every loop through a
 * restored child has such a call in it. The plugin itself sends no message.
 *
 * The listener finds out who the target is, because DSH answers that only later.
 * The guard counts, because it runs once and only for a call that is allowed. When
 * another plugin kept the listener from running, the guard counts every call.
 *
 * The counters are in memory, one pair for each root Session.
 */

import { registerCodes } from './codes.js'
import { denial } from './denial.js'
import { isRestoredRow } from './links-restore.js'
import { err, ok } from './result.js'

registerCodes('links-messages', { 'message-limit': 'info' })

/** Roots whose counters are kept; the one that was not used for the longest time goes first. */
export const MAX_ROOTS = 1024
const TOOL = 'send_message'
const ROOT_NAME = 'lead'

const denyText = (scope) => `Linked-session message limit reached (${scope}). Ask the user before sending more.`

/**
 * @param {object} services
 * @param {Record<string, unknown>} services.config - `links.maxMessagesPerChild`,
 *   `links.maxMessagesPerTree` and `links.maxChildren`.
 * @param {{listDescendants: Function}} services.subagents - `ctx.subagents`, looked up on each call.
 * @param {(agent: object) => {session: object, marker?: object}[]} services.ancestryOf - of deliver.js.
 * @param {(agent: object) => string|undefined} services.rootIdOf - of deliver.js.
 */
export function createMessageBound({ config, subagents, ancestryOf, rootIdOf }) {
  const limits = { child: config['links.maxMessagesPerChild'], tree: config['links.maxMessagesPerTree'], active: config['links.maxChildren'] }
  /** Root Session id to `{tree, children}`; `children` counts by teammate name. */
  const counters = new Map()
  /** What the listener found out about a call, by the execution that DSH hands to both. */
  const targets = new WeakMap()

  function counterOf(rootId) {
    const counter = counters.get(rootId) ?? { tree: 0, children: new Map() }
    counters.delete(rootId)
    counters.set(rootId, counter)
    if (counters.size > MAX_ROOTS) counters.delete(counters.keys().next().value)
    return counter
  }

  const isContinuedTree = (agent) => ancestryOf(agent).some(({ marker }) => marker !== undefined)

  /**
   * Who sends to whom.
   * @returns {Promise<{rootId: string, isCounted: boolean, child?: string, isTooMany?: boolean}>}
   *   `child` is the restored child that gets the message, or whose subagent does.
   */
  async function resolve({ agent, arguments: args, signal }) {
    const rootId = rootIdOf(agent)
    const rows = await subagents.listDescendants(rootId, signal)
    const byId = new Map(rows.map((row) => [row.id, row]))
    /** The restored child at the top of the branch of a Session. */
    const branchOf = (id) => {
      let row = byId.get(id)
      while (row !== undefined && row.depth > 1) row = byId.get(row.parentId)
      return row !== undefined && isRestoredRow(row) ? row : undefined
    }
    const target = args?.agent === ROOT_NAME ? undefined : rows.find(({ path }) => path === args?.agent) ?? byId.get(args?.agent)
    const isKnown = target !== undefined || args?.agent === ROOT_NAME || args?.agent === rootId
    const [from, to] = [branchOf(agent.session.id), branchOf(target?.id)]
    const active = rows.filter((row) => isRestoredRow(row) && row.activity === 'running')
    return {
      rootId,
      // DSH refuses a target that is not in the tree.
      isCounted: isKnown && (from !== undefined || to !== undefined),
      child: to?.name,
      isTooMany: to !== undefined && !active.includes(to) && active.length >= limits.active,
    }
  }

  /** The limit that a call would pass, as the text for it, or undefined. */
  function exceeded({ rootId, isCounted, child, isTooMany }) {
    if (!isCounted) return undefined
    const { tree, children } = counterOf(rootId)
    if (isTooMany) return `${limits.active} active linked sessions`
    if (child !== undefined && (children.get(child) ?? 0) >= limits.child) return `${limits.child} messages to one linked session`
    return tree >= limits.tree ? `${limits.tree} messages between linked sessions` : undefined
  }

  const refuse = (scope) => denial('message-limit', denyText(scope))

  async function onPreExecute(exec, next) {
    if (exec.name !== TOOL || !exec.agent) return next()
    try {
      if (!isContinuedTree(exec.agent)) return next()
      const target = await resolve(exec)
      targets.set(exec, target)
      const scope = exceeded(target)
      if (scope !== undefined) return { kind: 'deny', ...refuse(scope) }
    } catch {
      // The guard counts the call without knowing its target.
    }
    return next()
  }

  function guard(exec) {
    if (exec.name !== TOOL || !exec.agent) return undefined
    try {
      const target = targets.get(exec) ?? (isContinuedTree(exec.agent) ? { rootId: rootIdOf(exec.agent), isCounted: true } : undefined)
      if (target === undefined || !target.isCounted) return undefined
      const scope = exceeded(target)
      if (scope !== undefined) return refuse(scope)
      const counter = counterOf(target.rootId)
      counter.tree++
      if (target.child !== undefined) counter.children.set(target.child, (counter.children.get(target.child) ?? 0) + 1)
      return undefined
    } catch {
      return refuse('it could not be counted')
    }
  }

  /**
   * Set counters to zero. For the slash command of the user only; it must never be
   * offered to a tool.
   * @param {object} agent - of the root Session.
   * @param {string} [name] - a teammate name; the messages to it are then also
   *   taken off the count of the tree. Without a name every counter is cleared.
   * @returns {object} Result of `{messages}`, the number that was taken off.
   */
  function reset(agent, name) {
    const rootId = rootIdOf(agent)
    if (rootId === undefined || rootId !== agent.session.id) return err('caller-not-allowed', 'Only the Session that restored the linked sessions can reset their counters.')
    const counter = counterOf(rootId)
    const messages = name === undefined ? counter.tree : counter.children.get(name) ?? 0
    counter.tree -= messages
    if (name === undefined) counter.children.clear()
    else counter.children.delete(name)
    return ok({ messages })
  }

  return Object.freeze({ onPreExecute, guard, reset })
}
