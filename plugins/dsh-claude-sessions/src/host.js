/**
 * What the plugin asks of its DSH Host (C11; architecture 4.3, SI-V1, UI-V8).
 *
 * Services are read when they are needed and never kept, because one can be
 * loaded again. A missing one is seen here and not as an error in the middle of
 * an import.
 */

import { cleanLabel } from './display.js'
import { SESSION_FORMAT_VERSION } from './seed.js'
import { ARTIFACTS_PLUGIN, NAMED_TOOLS } from './toolmap-table.js'

const REQUIRED = Object.freeze({
  sessionPersistence: ['stat', 'create', 'open'],
  workspaceRegistry: ['create', 'list'],
  sessions: ['prepare'],
})

/** A service, or undefined when this DSH does not have it. */
export function serviceOf(ctx, name) {
  try {
    return ctx.get(name) ?? undefined
  } catch {
    return undefined
  }
}

/**
 * The data of a Session that is not stored, as DSH 0.3 and later want it in
 * `sessions.prepare`. DSH replays the events into the Session and appends its own
 * end marker, which stays in memory here. The stored states of a Session belong to
 * the `sessionData` service, and this data has none.
 */
function unstoredData(header, seed) {
  const events = [...seed]
  const data = {
    header: Object.freeze({ ...header }),
    inheritedEventCount: 0,
    get seq() { return events.length },
    get isEmpty() { return events.length === 0 },
    eventAt: (seq) => events[seq],
    snapshotEvents: (from = 0, to = events.length) => Object.freeze(events.slice(from, to)),
    readEvents: async (from, to) => data.snapshotEvents(from, to),
    getState: () => undefined,
    getStates: () => ({ asOfSeq: events.length, states: {} }),
    readonlyView: () => data,
    fork: async () => { throw new Error('a Session that is not stored cannot be forked') },
    append: (added) => { events.push(...added) },
    flush: async () => {},
    close: async () => {},
  }
  return data
}

/**
 * The live Sessions of DSH, with one `prepare(id, {seed, meta})` for all supported
 * versions. Since 0.3, DSH makes a Session from a data object (the service
 * `sessionData` is there then) and no longer from a seed.
 */
export function sessionsOf(ctx) {
  const sessions = () => serviceOf(ctx, 'sessions')
  return {
    get: (id) => sessions()?.get(id),
    prepare(id, { seed, meta }) {
      if (serviceOf(ctx, 'sessionData') === undefined) return sessions().prepare(id, { seed, meta })
      return sessions().prepare(unstoredData({ version: SESSION_FORMAT_VERSION, id, isSeeded: false, ...meta }, seed), { mode: 'create' })
    },
  }
}

/**
 * DSH does not publish its format version to a plugin. Before 0.3 a Session that is
 * not stored shows it. Later ones show only that they accept our events, and
 * `sessionPersistence.create` refuses another version before it writes anything.
 */
function writesOurFormat(ctx) {
  try {
    const { header } = sessionsOf(ctx).prepare('claude-sessions-format-canary', {
      seed: [{ type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } }, { type: 'turn/end', seq: 1, time: 0, data: { turn: 1, reason: { kind: 'completed' } } }],
      meta: { cwd: '/', createdAt: 0 },
    })
    return header.version === SESSION_FORMAT_VERSION
  } catch {
    return false
  }
}

/** True when this DSH has every service an import needs and our Session format. */
export function isSupportedHost(ctx) {
  const hasMethods = Object.entries(REQUIRED).every(([name, methods]) => {
    const service = serviceOf(ctx, name)
    return methods.every((method) => typeof service?.[method] === 'function')
  })
  return hasMethods && writesOurFormat(ctx)
}

/**
 * The route that will see the imported text: a new Session has no model of its
 * own, so it starts with the default one of the profile and not with that of the
 * agent that asks. Null when it cannot be read.
 */
export function routeOf(ctx) {
  try {
    const selection = serviceOf(ctx, 'agentDefaultModel').currentSelection()
    const [provider, model] = [cleanLabel(selection.provider), cleanLabel(selection.model)]
    return provider === null || model === null ? null : { provider, model }
  } catch {
    return null
  }
}

/**
 * The route of a live agent, which its subagents get too. DSH takes it from the
 * last request, or from the options of the agent before the first one; since 0.4
 * a model that was chosen after the last request comes first. Null when it cannot
 * be read.
 */
export function routeOfAgent(agent) {
  try {
    const { provider, model } = agent.model?.current() ?? agent.session.requestHeader()?.config ?? agent.options
    const [shownProvider, shownModel] = [cleanLabel(provider), cleanLabel(model)]
    return shownProvider === null || shownModel === null ? null : { provider: shownProvider, model: shownModel }
  } catch {
    return null
  }
}

/**
 * Whether a turn is open in a Session. DSH's approval service can ask only then.
 * Undefined when it cannot be read.
 */
export function isTurnOpen(ctx, session) {
  try {
    const { openTurnStartSeq } = serviceOf(ctx, 'agents').turnBoundaryOf(session)
    return openTurnStartSeq === undefined ? undefined : openTurnStartSeq !== null
  } catch {
    return undefined
  }
}

/** The definitions of the tools that an agent sees. DSH 0.3 and 0.4 name the method differently. */
export const visibleTools = (tools, agent) => (typeof tools.definitions === 'function' ? tools.definitions(agent) : tools.getAll(agent))

/**
 * True when the tool `artifact` is the one of the plugin Artifacts of this repository. An
 * unrelated plugin has a tool of that name too; only ours takes exact replacements on a
 * base version. The tool is looked at and never called.
 */
function hasArtifactsPlugin(tools, agent) {
  try {
    const { properties } = tools.get('artifact', agent).parameters
    return properties.baseVersion !== undefined && properties.replacements !== undefined
  } catch {
    return false
  }
}

/**
 * The DSH tools that history may name and the agent can see, and the name of the plugin
 * Artifacts while it is there; null when unknown.
 */
export function availableTools(ctx, agent) {
  try {
    const tools = serviceOf(ctx, 'tools')
    const names = NAMED_TOOLS.filter((name) => tools.get(name, agent) !== undefined)
    return new Set(hasArtifactsPlugin(tools, agent) ? [...names, ARTIFACTS_PLUGIN] : names)
  } catch {
    return null
  }
}
