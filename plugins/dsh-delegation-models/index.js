/**
 * Host half of the Delegation Models plugin.
 *
 * V1.1 adds one persistent state document (profiles, rates, auto-configure
 * source, session overrides) and routes below `/api/dsh-delegation-models` that the
 * Web UI reads and writes. They belong to the API channel of DSH, which checks the
 * login and the origin of each request.
 *
 * Two model-facing tools use the same state: `delegate_model` starts a
 * continuable subagent on a routed model (named profile, agent-type/task-type
 * row, or explicit provider/model), and `set_delegation_profile` records the
 * profile a session was instructed to use. A system-prompt section publishes the
 * current policy. No credential crosses the wire.
 */

import { CATALOG } from './src/catalog.js'
import { detectTeammateRouting } from './src/capabilities.js'
import { assertAllowed, buildCatalog, normalizeConfig, resolveRoute } from './src/policy.js'
import { createSessionAgents } from './src/session-agents.js'
import { mergeProfileRow, normalizeProfiles, profileKey, profilesToPolicy } from './src/profiles.js'
import { buildParseMessage, buildRepairMessage, extractJson, normalizeParsed, PARSE_SYSTEM, pickParseRoute, REPAIR_SYSTEM } from './src/parse.js'
import { BUNDLED_RATES, validateRateCard } from './src/rates.js'
import { summarizeAgents } from './src/report.js'
import { createStateStore, defaultStateDirectory } from './src/state.js'
import { createSourceWatcher } from './src/watcher.js'

/** Cordis plugin name. */
export const name = 'delegation-models'

/** Tool, delegation, prompt and authenticated API services. */
export const inject = ['agents', 'tools', 'subagents', 'systemPrompt', 'connection']

const DELEGATE_TOOL = 'delegate_model'
const PROFILE_TOOL = 'set_delegation_profile'
const ROUTE_PREFIX = '/api/dsh-delegation-models'
/** Sessions whose overrides are kept; the one that changed longest ago is forgotten first. */
const MAX_SESSIONS = 200

/** Recent successful delegations per Session, for the monitor. */
const delegationLog = new Map()

function isText(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function sessionIdOf(session) {
  const id = session?.id ?? session?.header?.id
  return typeof id === 'string' ? id : undefined
}

/** Convert the declaration shorthand into the JSON Schema the registry accepts. */
function parametersToSchema(spec) {
  const properties = {}
  const required = []
  for (const [key, value] of Object.entries(spec)) {
    const { required: isRequired, ...rest } = value
    properties[key] = rest
    if (isRequired === true) required.push(key)
  }
  return {
    type: 'object',
    properties,
    ...(required.length === 0 ? {} : { required }),
    additionalProperties: false,
  }
}

/** Merge the persisted state over the plugin row config. */
function mergedConfig(rawConfig, state) {
  const rawProfiles = rawConfig !== null && typeof rawConfig === 'object'
    && rawConfig.profiles !== null && typeof rawConfig.profiles === 'object' && !Array.isArray(rawConfig.profiles)
    ? rawConfig.profiles
    : {}
  return normalizeConfig({
    ...(rawConfig !== null && typeof rawConfig === 'object' ? rawConfig : {}),
    profiles: { ...rawProfiles, ...profilesToPolicy(state.profiles ?? {}) },
    ...state.defaultProfile === undefined ? {} : { defaultProfile: state.defaultProfile },
    ...Array.isArray(state.allowedModels) && state.allowedModels.length > 0 ? { allowedModels: state.allowedModels } : {},
  })
}

/** Live catalog; an unusable settings row never breaks the tool. */
function catalogFor(ctx, config) {
  let settings
  try {
    const owner = ctx.get('subagentModelSelection')
    settings = owner === undefined ? undefined : owner.current()
  } catch {
    settings = undefined
  }
  let selection
  try {
    const owner = ctx.get('agentDefaultModel')
    selection = owner === undefined ? undefined : owner.currentSelection()
  } catch {
    selection = undefined
  }
  return buildCatalog(config, settings, selection)
}

/** Apply the session row overrides on top of the catalog. */
function catalogForSession(ctx, config, overrides) {
  const catalog = catalogFor(ctx, config)
  const rows = overrides?.rows
  if (rows === undefined) return catalog
  for (const [key, override] of Object.entries(rows)) {
    const base = catalog.profiles[key]
    const merged = mergeProfileRow(base, override)
    if (merged === undefined) continue
    catalog.profiles[key] = {
      provider: merged.provider,
      model: merged.model,
      ...merged.reasoningEffort === undefined ? {} : { reasoningEffort: merged.reasoningEffort },
      description: base?.description ?? `${merged.agentType ?? key} · ${merged.taskType ?? ''}`,
    }
  }
  return catalog
}

function profileLines(catalog, overrides) {
  const lines = []
  for (const [profileName, profile] of Object.entries(catalog.profiles)) {
    const effort = profile.reasoningEffort === undefined ? '' : ` @ ${profile.reasoningEffort}`
    const description = profile.description === undefined ? '' : ` — ${profile.description}`
    const marker = profileName === catalog.defaultProfile ? ' (default)' : ''
    const overridden = overrides?.rows?.[profileName] === undefined ? '' : ' [session override]'
    lines.push(`- ${profileName}${marker}: ${profile.provider}/${profile.model}${effort}${description}${overridden}`)
  }
  return lines.join('\n')
}

/** A live session that is no subagent, when a request names none. */
const firstRoot = (agents) => agents.list().find(({ session }) => session.header?.origin !== 'subagent')

/** Detect how this build can route teammate models; undefined while no session is live to look at. */
function teammateCapability(ctx, agent) {
  const scope = agent ?? firstRoot(ctx.agents)
  if (scope === undefined) return undefined
  let tools = []
  try {
    // DSH 0.3 and later give the definitions of the tools, earlier ones their schemas.
    tools = typeof ctx.tools.schemas === 'function' ? ctx.tools.schemas(scope) : ctx.tools.getAll(scope)
  } catch {
    tools = []
  }
  return detectTeammateRouting({ schemas: tools })
}

const TEAMMATE_LINES = {
  patched: 'For a teammate delegation, pass provider, model and reasoning_effort from the matching teammate profile row to `spawn_teammate`.',
  native: 'Teammates are continuable subagents; pass the route of the matching teammate row to `subagent`.',
  'native-unselected': 'Teammates are continuable subagents, and `subagent` takes no model on this harness; use `delegate_model` with the matching teammate row.',
  unpatched: 'Teammate route overrides do not apply on this harness build (stock `spawn_teammate`); use `delegate_model` for model-specific work.',
  unsupported: 'Use `delegate_model` for model-specific work.',
}

/** The policy block rendered only for scopes that can see `delegate_model`. */
function promptText(ctx, config, overridesOf, delegateTool, context) {
  if (ctx.tools.get(DELEGATE_TOOL, context?.scope) !== delegateTool) return ''
  const agent = context?.agent
  const overrides = agent === undefined ? undefined : overridesOf(agent.session)
  const catalog = catalogForSession(ctx, config, overrides)
  if (Object.keys(catalog.profiles).length === 0) return ''
  const current = overrides?.profile ?? catalog.defaultProfile
  const { mode } = teammateCapability(ctx, agent)
  return [
    'Delegation model policy:',
    profileLines(catalog, overrides),
    overrides?.profile === undefined ? `Current delegation default: ${current}.` : `This session was instructed to use profile "${current}" for delegations.`,
    `When the user names a model, profile, agent type or task type for a delegation, honor it: ${mode === 'native' ? 'pass provider+model (and reasoning_effort when named) to `subagent`, or ' : ''}call \`delegate_model\` with provider+model, the profile name or agent_type/task_type.`,
    'When no model is named, call `delegate_model` with the default profile instead of letting the delegation inherit the Lead\'s route.',
    `When the user asks to use one model for all delegations in this session, call \`${PROFILE_TOOL}\` with that profile and use it for later delegations.`,
    TEAMMATE_LINES[mode],
    'Changing the route without naming an effort uses the selected model default.',
  ].join('\n')
}

/** Resolve one requested route from the tool arguments and the session state. */
function resolveRequestedRoute(catalog, args, sessionProfile) {
  const explicit = isText(args.provider) || isText(args.model)
  if (explicit) {
    return resolveRoute(catalog, {
      ...(isText(args.provider) ? { provider: args.provider } : {}),
      ...(isText(args.model) ? { model: args.model } : {}),
      ...(isText(args.reasoning_effort) ? { reasoning_effort: args.reasoning_effort } : {}),
    })
  }
  if (isText(args.agent_type) && isText(args.task_type)) {
    const key = profileKey(args.agent_type, args.task_type)
    if (!Object.hasOwn(catalog.profiles, key)) {
      throw new Error(`no delegation profile for "${args.agent_type}::${args.task_type}"; available rows: ${Object.keys(catalog.profiles).filter((name) => name.includes('::')).join(', ') || '(none)'}`)
    }
    return resolveRoute(catalog, {
      profile: key,
      ...(isText(args.reasoning_effort) ? { reasoning_effort: args.reasoning_effort } : {}),
    })
  }
  return resolveRoute(catalog, {
    ...(isText(args.profile) ? { profile: args.profile } : sessionProfile === undefined ? {} : { profile: sessionProfile }),
    ...(isText(args.reasoning_effort) ? { reasoning_effort: args.reasoning_effort } : {}),
  })
}

/** Build the `delegate_model` tool for the current state. */
function delegateTool(ctx, getConfig, overridesOf) {
  return {
    name: DELEGATE_TOOL,
    description: 'Start a continuable subagent delegation on a routed model. Use it when the user names a model, profile, agent type or task type for a delegation, or when the default (cheap) profile should apply instead of inheriting the Lead model. The child is a durable continuable subagent: send_message with the returned name steers it while running or continues it after it finishes. Supply profile, agent_type+task_type, or provider+model (and reasoning_effort) together.',
    parameters: parametersToSchema({
      description: { type: 'string', required: true, description: 'A short (3-5 word) description of the delegated task, for display.' },
      prompt: { type: 'string', required: true, description: 'The complete, self-contained task for the subagent.' },
      profile: { type: 'string', description: 'Delegation profile name (listed in the delegation model policy). Defaults to the session profile, then the configured default.' },
      agent_type: { type: 'string', description: 'Agent type id for a row lookup (lead, teammate, subagent, reviewer); supply with task_type.' },
      task_type: { type: 'string', description: 'Task type id for a row lookup; supply with agent_type.' },
      provider: { type: 'string', description: 'Explicit LLM provider route; supply together with model to override the profile.' },
      model: { type: 'string', description: 'Explicit model id; supply together with provider to override the profile.' },
      reasoning_effort: { type: 'string', description: 'Adapter-owned reasoning effort for the route. Omit to use the profile effort or the model default.' },
      name: { type: 'string', description: 'Optional name for the subagent: 1 to 32 lower-case letters, digits or hyphens, starting with a letter. Omitted, the harness picks one.' },
      cwd: { type: 'string', description: 'Initial child working directory; omitted inherits the parent directory.' },
    }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          subagentId: { type: 'string' },
          name: { type: 'string' },
          profile: { type: 'string' },
          provider: { type: 'string' },
          model: { type: 'string' },
          reasoningEffort: { type: 'string' },
        },
        required: ['subagentId', 'provider', 'model'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: `started subagent ${value.name ?? value.subagentId} on ${value.provider}/${value.model}${value.reasoningEffort === undefined ? '' : ` @ ${value.reasoningEffort}`}`,
      }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) throw new Error(`${DELEGATE_TOOL} requires a calling agent`)
      const config = getConfig()
      const overrides = overridesOf(parent.session)
      const catalog = catalogForSession(ctx, config, overrides)
      const route = resolveRequestedRoute(catalog, args, overrides?.profile)
      assertAllowed(route, catalog.allowedModels)
      const llm = ctx.get('llm')
      if (llm !== undefined && typeof llm.resolveCallConfig === 'function') {
        await llm.resolveCallConfig({
          provider: route.provider,
          model: route.model,
          ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
        }, exec.signal)
      }
      const backend = config.provider
      const providers = ctx.subagents.list?.()
      if (Array.isArray(providers) && !providers.includes(backend)) {
        throw new Error(`subagent provider "${backend}" is not registered; available providers: ${providers.join(', ') || '(none)'}`)
      }
      const maxDepth = ctx.subagents.resolveMaxDepth?.()
      const request = {
        prompt: [{ type: 'text', text: String(args.prompt) }],
        parent,
        ...(isText(args.cwd) ? { cwd: args.cwd } : {}),
        ...(maxDepth === undefined ? {} : { maxDepth }),
        agentOptions: {
          provider: route.provider,
          model: route.model,
          ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
        },
      }
      const activation = await ctx.subagents.startActivation({
        provider: backend,
        label: String(args.description),
        ...(isText(args.name) ? { name: args.name } : {}),
        ...request,
        request, // DSH 0.2.1 has these fields here, later ones have them beside `provider`.
        signal: exec.signal,
        delivery: 'parent',
      })
      const sessionId = sessionIdOf(parent.session)
      if (sessionId !== undefined) {
        const log = delegationLog.get(sessionId) ?? []
        log.push({
          at: new Date().toISOString(),
          profile: route.profile ?? null,
          provider: route.provider,
          model: route.model,
          reasoningEffort: route.reasoningEffort ?? null,
          agentType: isText(args.agent_type) ? args.agent_type : null,
          taskType: isText(args.task_type) ? args.task_type : null,
          childId: String(activation.childId),
        })
        delegationLog.set(sessionId, log.slice(-30))
      }
      return {
        subagentId: activation.childId,
        ...(isText(activation.name) ? { name: activation.name } : {}),
        provider: route.provider,
        model: route.model,
        ...(route.profile === undefined ? {} : { profile: route.profile }),
        ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
      }
    },
  }
}

/** Build the `set_delegation_profile` tool for the current state. */
function profileTool(ctx, getConfig, overridesOf, setOverrides) {
  return {
    name: PROFILE_TOOL,
    description: 'Record the delegation model profile for the rest of this session, or clear it. Use it when the user asks that subsequent delegations use a specific model or profile.',
    parameters: parametersToSchema({
      profile: { type: 'string', description: 'Profile name to apply to later delegations in this session.' },
      clear: { type: 'boolean', description: 'Set true to remove the session profile instead.' },
    }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { profile: { type: 'string' }, cleared: { type: 'boolean' } },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.cleared === true ? 'cleared the session delegation profile' : `session delegation profile set to ${value.profile}`,
      }],
    },
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) throw new Error(`${PROFILE_TOOL} requires a calling agent`)
      const id = sessionIdOf(parent.session)
      if (id === undefined) throw new Error(`${PROFILE_TOOL} requires a Session identity`)
      if (args.clear === true) {
        setOverrides(id, { profile: undefined })
        return { cleared: true }
      }
      const catalog = catalogForSession(ctx, getConfig(), overridesOf(parent.session))
      const name = isText(args.profile) ? args.profile : catalog.defaultProfile
      if (name === undefined) throw new Error('no delegation profile is configured')
      if (!Object.hasOwn(catalog.profiles, name)) {
        throw new Error(`unknown delegation profile "${name}"; available profiles: ${Object.keys(catalog.profiles).join(', ') || '(none)'}`)
      }
      setOverrides(id, { profile: name })
      return { profile: name }
    },
  }
}

function normalizeAllowedModels(value) {
  if (!Array.isArray(value)) return []
  return value
    .filter((entry) => entry !== null && typeof entry === 'object'
      && isText(entry.provider) && isText(entry.model))
    .map((entry) => ({ provider: entry.provider, model: entry.model }))
}

function normalizeSource(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (value.kind !== 'file' && value.kind !== 'paste') return undefined
  return {
    kind: value.kind,
    ...isText(value.path) ? { path: value.path } : {},
    ...typeof value.text === 'string' ? { text: value.text } : {},
    ...typeof value.autoApply === 'boolean' ? { autoApply: value.autoApply } : {},
  }
}

/** The routes that DSH can call now; none when its catalog cannot be read. */
async function liveModels(ctx) {
  try {
    const llm = ctx.get('llm')
    const lists = await Promise.allSettled(llm.listProviders().map(({ id }) => llm.listModels(id)))
    return lists.flatMap(({ value = [] }) => value).map(({ provider, id }) => ({ provider, model: id }))
  } catch {
    return []
  }
}

/** Unique exact routes the client may offer: those of DSH, or of the rate card without them, and those in use. */
function availableModels(state, live) {
  const seen = new Set()
  const list = []
  const add = (provider, model) => {
    if (!isText(provider) || !isText(model)) return
    const key = `${provider}\u0000${model}`
    if (seen.has(key)) return
    seen.add(key)
    list.push({ provider, model })
  }
  for (const route of live.length > 0 ? live : state.rates?.models ?? []) add(route.provider, route.model)
  for (const row of Object.values(state.profiles ?? {})) add(row.provider, row.model)
  for (const route of state.allowedModels ?? []) add(route.provider, route.model)
  return list
}

/** The route used to parse rules: the default row, the first row, then the Lead default. */
function parseRouteFor(ctx, state) {
  const defaultRow = state.defaultProfile === undefined ? undefined : state.profiles?.[state.defaultProfile]
  const rows = Object.values(state.profiles ?? {})
  let current
  try {
    current = ctx.get('agentDefaultModel')?.currentSelection?.()
  } catch {
    current = undefined
  }
  return pickParseRoute([defaultRow, ...rows].filter((row) => row !== undefined), current)
}

/** Stream one model reply for the parser. */
async function streamReply(ctx, route, system, message, maxTokens, signal) {
  const llm = ctx.get('llm')
  if (llm === undefined) throw new Error('the llm service is not available')
  const prepared = await llm.prepareCall({
    provider: route.provider,
    model: route.model,
    ...route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort },
    maxTokens,
  }, signal)
  const chunks = prepared.stream({
    ...prepared.config,
    system,
    messages: [{ role: 'user', content: [{ type: 'text', text: message }] }],
    signal,
  })
  let reply = ''
  let reason
  for await (const chunk of chunks) {
    if (chunk.type === 'text-delta') reply += chunk.text
    if (chunk.type === 'finish') {
      reason = chunk.reason
      if (reason?.kind === 'error') throw new Error(reason.failure?.message ?? 'the model call failed')
    }
  }
  return { reply, reason }
}

/** Ask the configured model to convert rules into profile rows, repairing a non-JSON or wrong-shape reply once. */
async function parseRules(ctx, state, text, signal) {
  const route = parseRouteFor(ctx, state)
  if (route === undefined) throw new Error('no model route is configured for parsing; add a profile or a default model')
  const first = await streamReply(ctx, route, PARSE_SYSTEM, buildParseMessage(text), 8192, signal)
  const deepseek = route.provider.startsWith('deepseek') ? route.provider : undefined
  const snippet = () => first.reply.replace(/\s+/g, ' ').slice(0, 240)
  const repairOnce = async () => normalizeParsed(extractJson((await streamReply(ctx, route, REPAIR_SYSTEM, buildRepairMessage(first.reply), 4096, signal)).reply), deepseek)
  let result
  let didRepair = false
  try {
    result = normalizeParsed(extractJson(first.reply), deepseek)
  } catch (error) {
    if (first.reply.trim().length === 0) {
      throw new Error(`the parser model returned no text${first.reason?.kind === 'max-tokens' ? ' (max tokens reached)' : ''}`)
    }
    didRepair = true
    result = await repairOnce().catch(() => ({ ok: false, errors: [`${error.message}; first reply: ${snippet()}`], profiles: {} }))
  }
  if (!result.ok && !didRepair) {
    didRepair = true
    const repaired = await repairOnce().catch(() => undefined)
    if (repaired !== undefined) result = repaired
  }
  return { ...result, route }
}

export function apply(ctx, rawConfig) {
  const store = createStateStore(defaultStateDirectory(ctx.get('profileContext')))
  let state = store.read()
  const getConfig = () => mergedConfig(rawConfig, state)
  /** The overrides of a session, without a profile that was removed from the rows since. */
  const overridesById = (id) => {
    const overrides = state.sessions[id]
    if (overrides?.profile === undefined || Object.hasOwn(catalogForSession(ctx, getConfig(), overrides).profiles, overrides.profile)) return overrides
    return { ...overrides, profile: undefined }
  }
  const overridesOf = (session) => overridesById(sessionIdOf(session))
  /** Change the overrides of a session; they survive a restart of DSH. */
  const setOverrides = (id, change) => {
    const { [id]: existing = { rows: {} }, ...others } = state.sessions
    const kept = Object.entries(others).slice(1 - MAX_SESSIONS)
    state = store.write({ sessions: { ...Object.fromEntries(kept), [id]: { ...existing, ...change } } })
    return state.sessions[id]
  }
  /** Replace the rows. A default that is not among them any more would name nothing. */
  const applyProfiles = (profiles, change = {}) => {
    const defaultProfile = 'defaultProfile' in change ? change.defaultProfile : state.defaultProfile
    state = store.write({ ...change, profiles, defaultProfile: Object.hasOwn(profiles, defaultProfile ?? '') ? defaultProfile : undefined })
  }
  const delegate = delegateTool(ctx, getConfig, overridesOf)
  const profile = profileTool(ctx, getConfig, overridesOf, setOverrides)
  const sessionAgents = createSessionAgents((name) => ctx.get(name), ctx.agents)
  ctx.on('agent/created', sessionAgents.onCreated)

  const watcher = createSourceWatcher({
    onChange: async (text) => {
      try {
        const result = await parseRules(ctx, state, text, AbortSignal.timeout(90_000))
        if (!result.ok) {
          state = store.write({ source: { ...state.source, lastError: result.errors.join('; ') } })
          return
        }
        applyProfiles(result.profiles, {
          source: { ...state.source, text, appliedAt: new Date().toISOString(), lastError: undefined },
        })
      } catch (error) {
        state = store.write({
          source: { ...state.source, lastError: error instanceof Error ? error.message : String(error) },
        })
      }
    },
  })
  const armWatcher = () => {
    const source = state.source
    if (source !== null && source !== undefined && source.kind === 'file' && isText(source.path) && source.autoApply === true) {
      watcher.start(source.path)
    } else {
      watcher.stop()
    }
  }
  armWatcher()
  ctx.effect(() => () => watcher.stop(), 'delegation-models: source watcher')

  ctx.effect(() => ctx.tools.register(delegate), 'delegation-models: delegate tool')
  ctx.effect(() => ctx.tools.register(profile), 'delegation-models: profile tool')
  ctx.effect(
    () => ctx.systemPrompt.section({
      name: 'delegation:models',
      order: ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),
      text: (context) => promptText(ctx, getConfig(), overridesOf, delegate, context),
    }),
    'delegation-models: prompt',
  )

  /** The session of a request, or the first one, with the report on its agents. */
  async function reportFor(sessionId) {
    const root = sessionId === undefined ? firstRoot(ctx.agents) : ctx.agents.get(sessionId)
    if (root === undefined) return undefined
    const agents = await sessionAgents.read(root)
    return {
      ok: true,
      sessionId: String(root.id),
      currency: state.rates.currency,
      balance: await ctx.get('tokenBalance')?.readBalance().catch(() => null) ?? null,
      ...summarizeAgents(agents, state.rates),
    }
  }

  const refuse = (status, ...errors) => ({ status, body: { ok: false, errors } })
  const noSession = () => refuse(404, 'no live Session for the requested id')

  /** `METHOD path` to a handler of `{sessionId, body}` that gives the body of the answer, or `{status, body}`. */
  const routes = {
    'GET state': async ({ sessionId }) => ({
      ok: true,
      catalog: CATALOG,
      state: {
        profiles: state.profiles,
        defaultProfile: state.defaultProfile,
        allowedModels: state.allowedModels,
        rates: state.rates,
        source: state.source,
      },
      availableModels: availableModels(state, await liveModels(ctx)),
      bundledRates: BUNDLED_RATES,
      teammates: teammateCapability(ctx, sessionId === undefined ? undefined : ctx.agents.get(sessionId)),
      overrides: overridesById(sessionId) ?? null,
      policy: profilesToPolicy(state.profiles),
    }),
    'POST profiles': async ({ body }) => {
      const result = normalizeProfiles(body.profiles)
      if (!result.ok) return refuse(400, ...result.errors)
      const defaultProfile = isText(body.defaultProfile) ? body.defaultProfile : undefined
      if (defaultProfile !== undefined && !Object.hasOwn(result.profiles, defaultProfile)) return refuse(400, `defaultProfile "${defaultProfile}" is not a profile row`)
      applyProfiles(result.profiles, {
        defaultProfile,
        // A save that does not speak of the allowlist leaves it as it is.
        ...body.allowedModels === undefined ? {} : { allowedModels: normalizeAllowedModels(body.allowedModels) },
      })
      return { ok: true, state: { profiles: state.profiles, defaultProfile: state.defaultProfile } }
    },
    'POST rates': async ({ body }) => {
      const result = validateRateCard(body.rates)
      if (!result.ok) return refuse(400, ...result.errors)
      state = store.write({ rates: result.card })
      return { ok: true, rates: state.rates }
    },
    'POST source': async ({ body }) => {
      const source = normalizeSource(body.source)
      if (source === undefined) return refuse(400, 'source must be { kind: "file"|"paste", path?, text?, autoApply? }')
      state = store.write({ source: { ...source, ...state.source?.appliedAt === undefined ? {} : { appliedAt: state.source.appliedAt } } })
      armWatcher()
      return { ok: true, source: state.source }
    },
    'GET usage': async ({ sessionId }) => await reportFor(sessionId) ?? noSession(),
    'GET monitor': async ({ sessionId }) => {
      const report = await reportFor(sessionId)
      if (report === undefined) return noSession()
      const overrides = overridesById(report.sessionId)
      return {
        ...report,
        enforcement: {
          teammates: teammateCapability(ctx, ctx.agents.get(report.sessionId)),
          sessionProfile: overrides?.profile ?? null,
          sessionRows: overrides?.rows ?? {},
          profileRows: Object.keys(state.profiles ?? {}).length,
          delegations: delegationLog.get(report.sessionId) ?? [],
        },
      }
    },
    'POST parse': async ({ body }) => {
      const text = isText(body.text) ? body.text : state.source?.text
      if (!isText(text)) return refuse(400, 'text is required (or save a source first)')
      try {
        const result = await parseRules(ctx, state, text, AbortSignal.timeout(60_000))
        return result.ok ? { ok: true, route: result.route, profiles: result.profiles } : refuse(422, ...result.errors)
      } catch (error) {
        return refuse(502, error instanceof Error ? error.message : String(error))
      }
    },
    'POST overrides': async ({ body }) => {
      if (!isText(body.sessionId)) return refuse(400, 'sessionId is required')
      const isRows = body.rows !== null && typeof body.rows === 'object' && !Array.isArray(body.rows)
      return {
        ok: true,
        overrides: setOverrides(body.sessionId, {
          ...isRows ? { rows: body.rows } : {},
          // null takes the profile of the session away.
          ...isText(body.profile) || body.profile === null ? { profile: body.profile ?? undefined } : {},
        }),
      }
    },
  }

  for (const [key, handler] of Object.entries(routes)) {
    const [method, path] = key.split(' ')
    ctx.connection.fetch.register({
      path: `${ROUTE_PREFIX}/${path}`,
      methods: [method],
      requestBody: 'buffered',
      fetch: (request) => answer(request, handler),
    })
  }
}

/** Run a route handler for a request that DSH has admitted. */
async function answer(request, handler) {
  let result
  try {
    const body = request.method === 'POST' ? JSON.parse(await request.text() || '{}') : {}
    if (body === null || typeof body !== 'object') throw new SyntaxError('invalid JSON body')
    result = await handler({ sessionId: new URL(request.url).searchParams.get('sessionId') ?? undefined, body })
  } catch (error) {
    result = { status: error instanceof SyntaxError ? 400 : 500, body: { ok: false, errors: [error instanceof Error ? error.message : String(error)] } }
  }
  const { status = 200, body = result } = result
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}
