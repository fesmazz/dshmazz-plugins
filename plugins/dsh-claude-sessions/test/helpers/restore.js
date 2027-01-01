/**
 * Shared set-up of the restore tests: a transcript with linked sessions, its
 * import with a confirmed list, and the agent of the new Session with everything
 * registered that `apply` registers for it. The children are started by the fake
 * of DSH's subagent service.
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { ancestryOf, governedBy, registerDelivery, rootIdOf } from '../../src/deliver.js'
import { registerHooks } from '../../src/hooks.js'
import { sessionsOf } from '../../src/host.js'
import { createLinkBoard } from '../../src/links-board.js'
import { createChildLimits } from '../../src/links-limit.js'
import { createMessageBound } from '../../src/links-messages.js'
import { createTeammates } from '../../src/links-restore.js'
import { createService } from '../../src/service.js'
import { createStore } from '../../src/store.js'
import { toolDefinitions } from '../../src/tools.js'
import { createAgent, createAgents, createSession, createSubagents, openTurn } from '../fakes/dsh.js'
import { localOf, uuidOf } from '../fixtures/make-links.js'
import { completeContext, runTool } from './policy.js'
import { family, makeCtx, makeService } from './service.js'

export const TOOL_NAMES = ['bash', 'read', 'write', 'send_message', 'subagent']

/** One root with `count` linked sessions, all in the same project. */
export const treeOf = (count, options) => (at) => family(at.project, count, options).all

/** Register the delivery, the rules, the tool limit and the teammates on `ctx`. */
export function wire(ctx, { config, seam, home, rowConfig, count = () => {} }) {
  const board = createLinkBoard()
  registerDelivery(ctx, { config, seam, home, count, linkText: board.textFor, sessions: sessionsOf(ctx), persistence: ctx.sessionPersistence, subagents: ctx.subagents, agents: ctx.agents, tools: ctx.tools })
  const limits = createChildLimits({ tools: ctx.tools, ancestryOf, namesOf: ctx.subagents.namesOf })
  const teammates = createTeammates({ subagents: ctx.subagents, agents: ctx.agents, limits })
  ctx.on('agent/created', teammates.onCreated, { prepend: true })
  ctx.on('agent/created', limits.onCreated)
  ctx.tools.guard(limits.guard)
  ctx.on('agent/pre-step', teammates.onPreStep, { prepend: true })
  ctx.subagents.registerProvider(teammates.provider)
  const bound = createMessageBound({ config, subagents: ctx.subagents, ancestryOf, rootIdOf })
  ctx.on('tools/pre-execute', bound.onPreExecute, { prepend: true })
  ctx.tools.guard(bound.guard)
  const hooks = registerHooks(ctx, { config, rowConfig, governedBy, rootIdOf, seam, home, subagents: ctx.subagents, agents: ctx.agents })
  return { limits, teammates, hooks, bound, board }
}

/**
 * @param {object} t - the test context.
 * @param {{count?: number, children?: number[], args?: object, transcripts?: Function,
 *   config?: object, files?: object, watchStore?: Function, subagents?: object}} [options]
 *   - `children` are the numbers of the confirmed linked sessions; `args` more
 *     options of the import; `subagents` those of `createSubagents`.
 */
export async function makeRestore(t, { count = 2, children = [1, 2], args = {}, transcripts = treeOf(count), config = {}, files, watchStore, subagents, deps = {} } = {}) {
  const ctx = makeCtx({ subagents: createSubagents(subagents) })
  ctx.agents = createAgents()
  completeContext(ctx)
  for (const name of TOOL_NAMES) if (ctx.tools.get(name) === undefined) ctx.tools.register({ name })
  // The parts that need the project come with the first call.
  let parts
  const late = (part) => new Proxy({}, { get: (_, key) => parts[part][key] })
  const setup = makeService(t, { transcripts, config, files, ctx, ...(watchStore && { watchStore }), deps: { teammates: late('teammates'), board: late('board'), ...deps } })
  const { tree } = setup
  let { service } = setup
  ctx.on('agent/created', async ({ agent }) => { void service.recall(agent) })
  parts = wire(ctx, { config: tree.config, seam: tree.seam, home: tree.home, rowConfig: config })

  const imported = await setup.import({ children: children.map(localOf), ...args })
  assert.equal(imported.ok, true, imported.message)
  const stored = ctx.sessionPersistence.store.get(imported.sessionId)

  /** The agent of a stored Session, as after a start of DSH. */
  async function open(id = imported.sessionId) {
    const { header, events } = ctx.sessionPersistence.store.get(id)
    const session = openTurn(createSession(id, header, [...events]))
    const agent = createAgent({ session, tools: ctx.tools })
    agent.options = { provider: 'provider-r', model: 'model-r' }
    ctx.sessions.enter(session)
    ctx.agents.add(agent)
    await ctx.serial('agent/created', { agent, source: 'resume' })
    return agent
  }
  const root = await open()

  return {
    ...setup, ctx, root, imported, open, subagents: ctx.subagents,
    get parts() { return parts },
    /** The service of the running process; `setup.service` is that of the first one. */
    get current() { return service },
    /** The notice of the root as it is stored. */
    stored,
    restore: (request = {}, exec = {}) => setup.call('restore_links', request, { agent: root, ...exec }),
    /** End the process: every live agent and every cache is gone, the store stays. `change` is a new configuration. */
    async restart(change = {}, { watchStore: watch = (store) => store } = {}) {
      for (const agent of ctx.agents.list()) ctx.agents.remove(agent)
      ctx.sessions.store.clear()
      ctx.listeners.clear()
      ctx.tools.guards.length = 0
      ctx.subagents.providers.clear()
      ctx.systemPrompt.contexts.length = 0
      const newConfig = { ...tree.config, ...change }
      parts = wire(ctx, { config: newConfig, seam: tree.seam, home: tree.home, rowConfig: { ...config, ...change } })
      service = createService(ctx, newConfig, { seam: tree.seam, home: tree.home, env: { DSH_HOME: join(tree.root, 'dsh') }, teammates: parts.teammates, board: parts.board, store: watch(createStore({ seam: tree.seam, config: newConfig })) })
      ctx.on('agent/created', async ({ agent }) => { void service.recall(agent) })
      for (const definition of toolDefinitions(service)) setup.tools.set(definition.name, definition)
      return open()
    },
    /** Send a message to a teammate and act as it during its turn. */
    async message(name, act = async () => {}, sender = ctx.agents.get(imported.sessionId)) {
      const signal = new AbortController().signal
      ctx.subagents.turn = act
      await ctx.subagents.sendMessage(sender, await ctx.subagents.resolveName(sender, name), [{ type: 'text', text: 'work' }], { signal })
      await ctx.subagents.lastRun
    },
    run: (agent, name, input = {}, extra) => runTool(ctx, agent, name, input, extra),
  }
}

export const nameOf = (setup, n) => setup.imported.confirmedChildren.find(({ localId }) => localId === localOf(n)).name
export const statusOf = ({ children }) => children.map(({ localId, status }) => [localId, status])
export { localOf, uuidOf }
