/**
 * Stand-ins for the DSH services that this plugin uses, for both DSH versions.
 *
 * They follow the sources of 0.2.2-rc.5 and 0.4.0-rc.2: `packages/core/tools`
 * (`pipeline.ts`, `json-schema.ts`),
 * `packages/client/connection` (`rpc-host.ts`, `http-bridge.ts`, `api-request-trust.ts`), `packages/skill/skill`,
 * `packages/client/ui-sidebar-right` (`tab-registry.ts`) and `packages/client/ui-slots`.
 * They hold what the plugin can meet there, and say where they are stricter.
 *
 * This file has no effect when it is loaded: `node --test` may load every file here.
 */

export const DSH_VERSIONS = Object.freeze(['0.2.2-rc.5', '0.4.0-rc.2'])

const SEGMENT_RE = /^[A-Za-z0-9._~-]+$/
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) Object.values(Object.freeze(value)).forEach(deepFreeze)
  return value
}

/** DSH takes only what JSON keeps without loss, and gives the tool a frozen copy. */
function snapshot(value, what) {
  const text = JSON.stringify(value)
  const copy = text === undefined ? undefined : JSON.parse(text)
  const isLossless = (a, b) => (a !== null && typeof a === 'object'
    ? b !== null && typeof b === 'object' && Array.isArray(a) === Array.isArray(b) && [Object.prototype, Array.prototype, null].includes(Object.getPrototypeOf(a))
      && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((key) => isLossless(a[key], b[key]))
    : Object.is(a, b))
  if (text === undefined || !isLossless(value, copy)) throw new TypeError(`${what} is not losslessly JSON-serializable`)
  return deepFreeze(copy)
}

/** Adds to a list and gives the function that takes it out again. */
function add(list, item) {
  list.push(item)
  return () => { if (list.includes(item)) list.splice(list.indexOf(item), 1) }
}

// ---- output schema ----

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/** What DSH takes for each `type`. The values come from `snapshot`, so a number is finite. */
const TYPES = {
  object: isRecord, array: Array.isArray, string: (value) => typeof value === 'string', number: (value) => typeof value === 'number',
  integer: Number.isInteger, boolean: (value) => typeof value === 'boolean', null: (value) => value === null,
}
const SCALAR_WORDS = ['enum', 'const']
const WORDS_OF = { object: ['properties', 'required', 'additionalProperties'], array: ['items'] }
const NOTES = ['description', 'title', 'default', 'examples']

/** What is wrong with a schema: DSH takes a small part of JSON Schema and refuses the rest. */
function schemaProblems(node, path = 'schema') {
  if (!isRecord(node)) return [`${path} must be a schema object`]
  const { type, oneOf } = node
  const hasType = Object.hasOwn(node, 'type')
  if (hasType && !Object.hasOwn(TYPES, type)) return [`${path}.type must be one of ${Object.keys(TYPES).join('/')}`]
  const allowed = [...NOTES, ...(hasType ? ['type', ...(WORDS_OF[type] ?? SCALAR_WORDS)] : ['oneOf'])]
  const problems = Object.keys(node).filter((key) => !allowed.includes(key)).map((key) => `${path}.${key} is not supported here`)
  if (oneOf !== undefined) {
    if (!Array.isArray(oneOf) || oneOf.length < 2) problems.push(`${path}.oneOf must be an array of at least two schemas`)
    else problems.push(...oneOf.flatMap((branch, index) => schemaProblems(branch, `${path}.oneOf[${index}]`)))
  }
  for (const [key, child] of Object.entries(node.properties ?? {})) problems.push(...schemaProblems(child, `${path}.properties.${key}`))
  for (const key of node.required ?? []) if (!Object.hasOwn(node.properties ?? {}, key)) problems.push(`${path}.required names "${key}" which is not in properties`)
  if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') problems.push(`${path}.additionalProperties must be a boolean`)
  if (node.items !== undefined) problems.push(...schemaProblems(node.items, `${path}.items`))
  if (node.enum !== undefined && !(Array.isArray(node.enum) && node.enum.length > 0 && node.enum.every(TYPES[type]))) problems.push(`${path}.enum must be a non-empty array of ${type} values`)
  if (Object.hasOwn(node, 'const') && !TYPES[type](node.const)) problems.push(`${path}.const must be a ${type} value`)
  return problems
}

/** Where a value does not fit a schema that `schemaProblems` has passed. */
function valueProblems(node, value, path = 'value') {
  if (node.oneOf !== undefined) {
    const matches = node.oneOf.filter((branch) => valueProblems(branch, value, path).length === 0).length
    return matches === 1 ? [] : [`"${path}" must match exactly one oneOf branch (matched ${matches})`]
  }
  if (node.type === undefined) return []
  if (!TYPES[node.type](value)) return [`"${path}" must be of type ${node.type}`]
  if (node.type === 'array') return node.items === undefined ? [] : value.flatMap((item, index) => valueProblems(node.items, item, `${path}[${index}]`))
  if (node.type === 'object') {
    const { properties = {}, required = [], additionalProperties } = node
    return [
      ...required.filter((key) => !Object.hasOwn(value, key)).map((key) => `missing required property "${path}.${key}"`),
      ...Object.entries(properties).flatMap(([key, child]) => (Object.hasOwn(value, key) ? valueProblems(child, value[key], `${path}.${key}`) : [])),
      ...Object.keys(value).filter((key) => additionalProperties === false && !Object.hasOwn(properties, key)).map((key) => `"${path}.${key}" is not a declared property (additionalProperties: false)`),
    ]
  }
  if (node.enum !== undefined && !node.enum.includes(value)) return [`"${path}" must be one of ${JSON.stringify(node.enum)}`]
  return Object.hasOwn(node, 'const') && node.const !== value ? [`"${path}" must be ${JSON.stringify(node.const)}`] : []
}

// ---- tools ----

const errorResult = (message, info) => ({ isError: true, error: { message, ...(info && { info }) }, content: [{ type: 'text', text: `Error: ${message}` }] })

function createTools(version, effect) {
  const tools = []
  const guards = []
  const find = (name) => tools.find((definition) => definition.name === name)
  const api = {
    register(definition) {
      const { name, output, timeoutMs } = definition
      if (output === undefined || typeof output !== 'object' || typeof output.render !== 'function'
        || (output.presentationMeta !== undefined && typeof output.presentationMeta !== 'function')) {
        throw new TypeError(`tool "${name}" must declare output { schema, render, presentationMeta? }`)
      }
      const problems = schemaProblems(output.schema)
      if (problems.length > 0) throw new TypeError(`unsupported JSON schema: ${problems.join('; ')}`)
      if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) throw new TypeError(`tool "${name}" timeoutMs must be a positive finite number`)
      if (name === 'run_code') throw new Error('tool name "run_code" is reserved')
      if (find(name) !== undefined) throw new Error(`tool "${name}" is already registered`)
      return effect(() => add(tools, definition))
    },
    get: (name) => find(name),
    guard: (guard) => effect(() => add(guards, guard)),
    checkGuards(exec) {
      for (const guard of guards) {
        const denial = guard(exec)
        if (denial !== undefined) return typeof denial === 'string' ? { reason: denial } : denial
      }
      return undefined
    },
  }
  // The names that a model step sees are asked for in another way in each version.
  if (version === '0.2.2-rc.5') api.schemas = () => tools.map(({ name, description, parameters }) => structuredClone({ name, description, parameters }))
  else api.getAll = () => [...tools]

  let calls = 0
  /** One call as DSH's pipeline makes it: guards, body, text for the model, data for the card. */
  async function call(name, args, { agent, signal = new AbortController().signal } = {}) {
    const definition = find(name)
    if (definition === undefined) return errorResult(`unknown tool "${name}"`, { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' })
    calls += 1
    const callId = `call-${calls}`
    const exec = { callId, rootCallId: callId, name, arguments: snapshot(args, 'tool arguments'), agent, signal, token: Symbol(callId), deferContext() {}, concludeTurn() {} }
    try {
      const denial = api.checkGuards(exec)
      if (denial !== undefined) return errorResult(denial.reason, denial.info)
      if (signal.aborted) return errorResult('the call was aborted', { name: 'AbortError', code: 'ABORTED_BEFORE_DISPATCH' })
      const value = snapshot(await definition.execute(exec.arguments, exec), 'tool value')
      const problems = valueProblems(definition.output.schema, value)
      if (problems.length > 0) throw Object.assign(new Error(`tool "${name}" returned invalid output: ${problems.join('; ')}`), { name: 'ToolOutputError', code: 'INVALID_TOOL_OUTPUT' })
      const content = snapshot(definition.output.render(exec.arguments, value), 'rendered content')
      const meta = definition.output.presentationMeta === undefined ? undefined : snapshot(definition.output.presentationMeta(exec.arguments, value), 'presentationMeta')
      // A call that was stopped is an error for DSH, whatever its body answered.
      if (signal.aborted) return errorResult('the call was aborted', { name: 'AbortError', code: 'ABORTED' })
      return { isError: false, value, content, ...(meta !== undefined && { meta }) }
    } catch (error) {
      return errorResult(error.message, { name: error.name, code: error.code ?? 'ERROR' })
    }
  }
  return { api, call, tools, guards }
}

// ---- routes ----

function createConnection(effect) {
  const routes = new Map()
  const fetchApi = {
    register(route) {
      const { path, methods } = route
      const segments = typeof path === 'string' && path.startsWith('/api/') ? path.slice('/api/'.length).split('/') : ['']
      if (segments.some((segment) => segment === '.' || segment === '..' || !SEGMENT_RE.test(segment))) throw new Error(`connection: invalid exact Fetch route ${JSON.stringify(path)}`)
      if (methods.length === 0) throw new Error(`connection: exact Fetch route ${JSON.stringify(path)} declares no methods`)
      if (new Set(methods).size !== methods.length) throw new Error(`connection: exact Fetch route ${JSON.stringify(path)} repeats a method`)
      if (routes.has(path)) throw new Error(`connection: exact Fetch route ${JSON.stringify(path)} is already registered`)
      return effect(() => {
        routes.set(path, route)
        return () => routes.delete(path)
      })
    },
  }

  /**
   * A browser request. Without `isSignedIn` there is no DSH cookie: 401. DSH refuses a
   * foreign `Origin` and the mark `cross-site` itself but lets a request without them
   * pass, so the plugin has to ask for an `Origin`.
   */
  async function request(path, { method = 'GET', headers = {}, body, isSignedIn = true, host = 'dsh.test' } = {}) {
    const sent = new Headers({ host, ...headers })
    const origin = sent.get('origin')
    const isSameOrigin = () => URL.canParse(origin) && /^https?:$/.test(new URL(origin).protocol) && new URL(origin).host === host
    if (sent.get('sec-fetch-site') === 'cross-site' || (origin !== null && !isSameOrigin())) return new Response('forbidden', { status: 403 })
    if (!isSignedIn) return new Response('unauthorized', { status: 401 })
    const url = new URL(path, `http://${host}`)
    const route = routes.get(url.pathname)
    if (route === undefined || !route.methods.includes(method)) return new Response('not found', { status: 404 })
    // 0.2.2-rc.5 answers 400 to a GET then, and 0.4.0-rc.2 loses the body of a POST. Here it always fails.
    if (route.requestBody !== 'buffered' && route.requestBody !== 'streaming') return new Response('bad request', { status: 400 })
    return route.fetch(new Request(url, { method, headers: sent, ...(body !== undefined && { body }) }))
  }
  return { api: { fetch: fetchApi }, request, routes }
}

// ---- tab, slots, skills ----

function createTabs(effect) {
  const tabs = []
  return {
    tabs,
    api: {
      register(definition) {
        const { id, kind, guide = [] } = definition
        if (new Set(guide.map((entry) => entry.id)).size !== guide.length) throw new Error(`sidebarRight: duplicate guide entry id in "${id}"`)
        if (tabs.some((tab) => tab.id === id)) throw new Error(`sidebarRight: tab type id "${id}" is already registered`)
        // DSH lets one built-in kind be replaced; a second extension of one kind is refused.
        if (tabs.some((tab) => tab.kind === kind)) throw new Error(`sidebarRight: tab kind "${kind}" is already registered (extension)`)
        return effect(() => add(tabs, definition))
      },
    },
  }
}

function createSlots(effect) {
  /** The slots that DSH declares and this plugin fills; both need a key. */
  const declared = new Set(['sidebar.right.pane.tab', 'tool.call.toolview'])
  const entries = []
  return {
    entries,
    api: {
      /** Runs `fill` once the slot exists; here both exist from the start. */
      inject(name, fill) { return declared.has(name) ? fill() : () => {} },
      register(options, component) {
        const { name, key, priority = 0 } = options
        if (!declared.has(name)) throw new Error(`slot "${name}" is not declared (a parent entry's children table must declare it)`)
        if (key === undefined) throw new Error(`keyed slot "${name}" requires options.key`)
        if (entries.some((entry) => entry.name === name && entry.key === key && (entry.priority ?? 0) === priority)) throw new Error(`keyed slot "${name}" already has an entry for key "${key}"`)
        return effect(() => add(entries, { ...options, component }))
      },
    },
  }
}

function createSkills(effect, warnings) {
  const skills = []
  return {
    skills,
    api: {
      /** A second skill of one name is no error in DSH: it logs a warning and ignores it. */
      register(skill) {
        if (!SKILL_NAME_RE.test(skill.name)) throw new Error(`invalid skill name "${skill.name}"`)
        if (skill.description.length === 0) throw new Error(`skill "${skill.name}" requires a description`)
        if (skills.some(({ name }) => name === skill.name)) {
          warnings.push(`runtime skill "${skill.name}" ignored because it is already registered`)
          return () => {}
        }
        return effect(() => add(skills, { invocation: { modelInvocable: true, userInvocable: true }, provider: 'runtime', ...skill }))
      },
    },
  }
}

// ---- host ----

/** A Session and its agent, as a tool sees them. `cwd` is the folder of the header. */
export function createAgent({ id = 'session-1', cwd } = {}) {
  const header = Object.freeze({ version: 4, id, createdAt: 0, isSeeded: false, ...(cwd !== undefined && { cwd }) })
  return { session: { id, header } }
}

/**
 * One DSH of a version.
 * @param {string} version - one of `DSH_VERSIONS`.
 * @param {{agents?: object[], profileName?: string, services?: object}} [options] - agents whose Sessions are
 *   live, the name of the profile (`packages/boot/app-boot/src/profile-context.ts`), and services more, such
 *   as `webServer` or `workingDirectory`, which `ctx.get` gives.
 * @returns {{ctx: object, call: Function, request: Function, recorded: Function, warnings: string[], unload: Function}}
 *   `ctx` goes to `apply`; `call` runs a tool and `request` a route; `recorded` shows
 *   what is registered now; `unload` ends the plugin, and its registrations with it.
 */
export function createDsh(version, { agents = [], profileName, services: more = {} } = {}) {
  if (!DSH_VERSIONS.includes(version)) throw new TypeError(`no stand-in for DSH ${version}`)
  const disposers = new Set()
  const warnings = []
  /** `ctx.effect`: runs now; what it returns runs once, at the disposer's call or the unload. */
  const effect = (start) => {
    const stop = start()
    const dispose = () => { if (disposers.delete(dispose)) stop?.() }
    disposers.add(dispose)
    return dispose
  }
  const tools = createTools(version, effect)
  const connection = createConnection(effect)
  const tabs = createTabs(effect)
  const slots = createSlots(effect)
  const skills = createSkills(effect, warnings)
  const live = new Map(agents.map(({ session }) => [session.id, session]))
  const services = {
    tools: tools.api, connection: connection.api, sidebarRightTabs: tabs.api, slots: slots.api, skills: skills.api,
    sessions: { get: (id) => live.get(id) },
    logger: { info() {}, error() {}, warn(text) { warnings.push(text) } },
    ...(profileName !== undefined && { profileContext: Object.freeze({ name: profileName }) }), ...more,
  }
  return {
    ctx: {
      ...services, get: (name) => services[name], effect, on: () => effect(() => () => {}),
      /** Runs `start` once all services are there, with a context that may use them; here they are there or never come. */
      inject(names, start) { if (names.every((name) => services[name] !== undefined)) start(services) },
    },
    call: tools.call,
    request: connection.request,
    warnings,
    unload() { for (const dispose of [...disposers].reverse()) dispose() },
    recorded: () => ({
      tools: tools.tools.map(({ name }) => name), guards: tools.guards.length, routes: [...connection.routes.keys()],
      tabs: tabs.tabs.map(({ kind }) => kind), slots: slots.entries.map(({ name, key }) => `${name}:${key}`), skills: skills.skills.map(({ name }) => name),
    }),
  }
}
