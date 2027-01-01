/**
 * What the plugin asks of its DSH Host (C11; architecture 4.3, SI-V1, UI-V8).
 *
 * Services are read when they are needed and never kept, because one can be
 * loaded again. A missing one is seen here and not as an error in the middle of
 * an import.
 */

import { cleanLabel } from './display.js'
import { SESSION_FORMAT_VERSION } from './seed.js'
import { NAMED_TOOLS } from './toolmap-table.js'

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

/** DSH does not publish its format version to a plugin, so a Session that is not
 * stored has to show it. */
function writesOurFormat(ctx) {
  try {
    const { header } = serviceOf(ctx, 'sessions').prepare('claude-sessions-format-canary', {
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
 * last request, or from the options of the agent before the first one. Null when
 * it cannot be read.
 */
export function routeOfAgent(agent) {
  try {
    const { provider, model } = agent.session.requestHeader()?.config ?? agent.options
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

/** The DSH tools that history may name and the agent can see; null when unknown. */
export function availableTools(ctx, agent) {
  try {
    const tools = serviceOf(ctx, 'tools')
    return new Set(NAMED_TOOLS.filter((name) => tools.get(name, agent) !== undefined))
  } catch {
    return null
  }
}
