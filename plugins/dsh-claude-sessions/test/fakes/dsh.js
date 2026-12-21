/**
 * DSH service fakes for `node --test` (session-import.md 10, ui.md 11,
 * hooks-policy.md 8). In-memory and deterministic, so W4/W5/W6 never need a
 * live harness.
 *
 * The fake `sessions.prepare` mirrors the installed DSH Session rules (digest
 * D-S 2, cross-checked against `@deepseek-ai/dsh-session`): the event envelope,
 * contiguous `seq`, lossless-JSON values, the header fields, message shapes and
 * surface metadata, plus the seed-balance rules DSH enforces downstream
 * (closed turns and steps, tool-call/result pairing). Each of those rejects
 * what a bad seed would otherwise fail on later.
 *
 * Nothing here runs `claude`, reads credentials or touches the filesystem. This
 * file has no top-level side effects: `node --test` loads every `.js` under
 * `test/`, so it must be import-only.
 */

// ---------------------------------------------------------------------------
// Shared primitives
// ---------------------------------------------------------------------------

const ENVELOPE_KEYS = new Set(['type', 'seq', 'time', 'data', 'surfaceOp', 'sourceEventSeqs', 'ignorable'])

const SURFACE_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])

const ROLE_BY_TYPE = {
  'system/message': 'system',
  'developer/message': 'developer',
  'user/message': 'user',
  'assistant/message': 'assistant',
  'tool/result': 'tool',
}

/** DSH's current Session format version (dsh-session/src/types.ts:90). */
const SESSION_FORMAT_VERSION = 4

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

const isSafeInt0 = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)

/**
 * Lossless-JSON check (mirrors `snapshotJsonValue` in `dsh-util-values`):
 * null/boolean/string pass; a finite non-`-0` number passes; arrays and plain
 * objects pass when every member passes; a cycle fails. `undefined`, `NaN`,
 * Infinity, `-0`, and non-plain objects (Date, Map, Buffer, class instances)
 * fail.
 */
function isLosslessJson(value, ancestors = new Set()) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0)
  if (typeof value !== 'object') return false
  if (ancestors.has(value)) return false
  ancestors.add(value)
  const ok = Array.isArray(value)
    ? value.every((item) => isLosslessJson(item, ancestors))
    : isPlainObject(value) && Object.keys(value).every((key) => isLosslessJson(value[key], ancestors))
  ancestors.delete(value)
  return ok
}

const isAbsolutePath = (value) => value.startsWith('/')

// ---------------------------------------------------------------------------
// The real DSH `{{variable}}` interpolation rule (dsh-system-prompt/index.ts)
// ---------------------------------------------------------------------------

const VARIABLE_NAME = /^[a-z][a-z0-9_]*$/
const GROUP_AT = /^\{\{([^{}]*)\}\}/

/**
 * Interpolate strict `{{variable}}` references exactly as DSH does. A lone
 * `{{` without any later `}}` is literal prose; malformed, unknown, or
 * `undefined` references throw; substituted values are not scanned again.
 * Copied into the test so the delivery-interpolation gate can run the real
 * rule without a live harness.
 * @param {string} text - template text.
 * @param {Record<string, string|undefined>} variables - registered values.
 * @param {'section'|'context'} kind - owning input kind, for messages.
 * @param {string} name - owning input name, for messages.
 */
export function interpolatePrompt(text, variables, kind = 'section', name = 'test') {
  let result = ''
  let last = 0
  for (let open = text.indexOf('{{'); open >= 0; open = text.indexOf('{{', last)) {
    const group = GROUP_AT.exec(text.slice(open))
    if (group === null) {
      if (text.indexOf('}}', open + 2) >= 0) {
        throw new Error(`malformed prompt variable reference at "${text.slice(open, open + 16)}…" in ${kind} "${name}" (references are complete simple {{name}} groups)`)
      }
      result += text.slice(last, open + 2)
      last = open + 2
      continue
    }
    const ref = group[0].slice(2, -2)
    if (!VARIABLE_NAME.test(ref)) {
      throw new Error(`malformed prompt variable reference "{{${ref}}}" in ${kind} "${name}" (variable names match ${String(VARIABLE_NAME)})`)
    }
    if (!Object.hasOwn(variables, ref)) {
      const known = Object.keys(variables)
      throw new Error(`unknown prompt variable "{{${ref}}}" in ${kind} "${name}"; registered variables: ${known.length > 0 ? known.join(', ') : '(none)'}`)
    }
    const value = variables[ref]
    if (value === undefined) {
      throw new Error(`prompt variable "{{${ref}}}" has no value for this assembly (${kind} "${name}")`)
    }
    result += text.slice(last, open) + value
    last = open + group[0].length
  }
  return result + text.slice(last)
}

// ---------------------------------------------------------------------------
// Session object (eventAt, snapshotEvents)
// ---------------------------------------------------------------------------

/**
 * A detached Session-like object: the shape the plugin reads through
 * `agent.session`. `header` may carry `parentSession` for chain walks.
 */
export function createSession(id, header, events = []) {
  return {
    id,
    header,
    eventAt(seq) { return events[seq] },
    snapshotEvents(fromSeq = 0, toSeqExclusive = events.length) { return Object.freeze(events.slice(fromSeq, toSeqExclusive)) },
    get seq() { return events.length },
    events,
  }
}

// ---------------------------------------------------------------------------
// sessionPersistence (durable backend, in-memory)
// ---------------------------------------------------------------------------

function snapshotOf(id, header) {
  return { id, header }
}

/**
 * In-memory `sessionPersistence`. `create` rejects a duplicate id (the
 * store-wide id guard of session-import 4.2); `stat`/`list` observe without
 * taking ownership; `open` supports `read`/`write` and `write` ownership.
 */
export function createSessionPersistence() {
  const store = new Map() // id -> { header, events, writeOwner }

  const handle = (id, entry, access) => ({
    id,
    header: entry.header,
    access,
    events: entry.events,
    async append(events) { entry.events.push(...events) },
    async flush() {},
    async close() {
      if (access === 'write') entry.writeOwner = null
    },
    async read(offset = 0, length) {
      return entry.events.slice(offset, length === undefined ? undefined : offset + length)
    },
  })

  return {
    store,
    async create(header, options = {}) {
      if (store.has(header.id)) throw new Error(`session "${header.id}" already exists`)
      const entry = { header, events: [], writeOwner: true }
      store.set(header.id, entry)
      return handle(header.id, entry, 'write')
    },
    async open(id, access = 'read') {
      const entry = store.get(id)
      if (!entry) throw new Error(`session "${id}" not found`)
      if (access === 'write' && entry.writeOwner) throw new Error(`session "${id}" is already owned`)
      if (access === 'write') entry.writeOwner = true
      return handle(id, entry, access)
    },
    async stat(id) {
      const entry = store.get(id)
      return entry === undefined ? undefined : snapshotOf(id, entry.header)
    },
    async list() {
      return [...store.entries()].map(([id, entry]) => snapshotOf(id, entry.header))
    },
  }
}

// ---------------------------------------------------------------------------
// workspaceRegistry
// ---------------------------------------------------------------------------

/**
 * In-memory `workspaceRegistry`. `create` is idempotent per canonical path;
 * a Workspace records `attachSession`, `insertSessionBefore` and `setTitle`.
 */
export function createWorkspaceRegistry() {
  const byId = new Map()
  const byPath = new Map()

  const makeWorkspace = (path) => {
    const id = `workspace-${byId.size + 1}`
    const workspace = {
      id,
      path,
      members: [],
      titles: [],
      attachSession(sessionId) { if (!workspace.members.includes(sessionId)) workspace.members.push(sessionId) },
      insertSessionBefore(sessionId, beforeId) {
        const at = workspace.members.indexOf(beforeId)
        if (at === -1) workspace.members.push(sessionId)
        else workspace.members.splice(at, 0, sessionId)
      },
      setTitle(title) { workspace.titles.push(title) },
    }
    byId.set(id, workspace)
    byPath.set(path, workspace)
    return workspace
  }

  return {
    byId,
    byPath,
    create(path) { return byPath.get(path) ?? makeWorkspace(path) },
    resolveByPath(path) { return byPath.get(path) },
    get(id) { return byId.get(id) },
    list() { return [...byId.values()] },
  }
}

// ---------------------------------------------------------------------------
// sessions.prepare (DSH Session rules)
// ---------------------------------------------------------------------------

function validateHeader(id, header) {
  if (!isPlainObject(header)) throw new Error('session header is not a plain JSON record')
  if (Object.hasOwn(header, 'seedLength')) throw new Error('session header has invalid field "seedLength"')
  if (header.version !== SESSION_FORMAT_VERSION) throw new Error(`session header version must be ${SESSION_FORMAT_VERSION}, got ${String(header.version)}`)
  if (header.id !== id) throw new Error(`session header id "${String(header.id)}" does not match session id "${id}"`)
  if (!isSafeInt0(header.createdAt)) throw new Error('session header createdAt must be a non-negative safe integer')
  if (header.cwd !== undefined) {
    if (typeof header.cwd !== 'string') throw new Error('session header cwd must be a string')
    if (!isAbsolutePath(header.cwd)) throw new Error(`session header cwd must be an absolute path, got "${header.cwd}"`)
  }
  if (header.parentSession !== undefined && typeof header.parentSession !== 'string') throw new Error('session header parentSession must be a string')
  if (typeof header.isSeeded !== 'boolean') throw new Error('session header isSeeded must be a boolean')
  if (header.origin !== undefined && header.origin !== 'subagent') throw new Error('session header origin must be "subagent"')
  if (header.delegationDepth !== undefined && !isSafeInt0(header.delegationDepth)) throw new Error('session header delegationDepth must be a non-negative safe integer')
  if (header.agentPreset !== undefined && typeof header.agentPreset !== 'string') throw new Error('session header agentPreset must be a string')
}

/** Validate one message-producing event against DSH's identified-message rules. */
function validateMessageEventShape(event, index) {
  const { type, data } = event
  const subject = `seed event at index ${index}`

  if (type === 'tool/result' && data.error !== undefined) {
    if (!isPlainObject(data.message) || data.message.isError !== true) {
      throw new Error(`${subject} error requires message.isError === true`)
    }
  }

  if (!SURFACE_TYPES.has(type)) return

  const message = type === 'user/message' ? data : data?.message
  if (!isPlainObject(message) || typeof message.id !== 'string' || message.id === '') {
    throw new Error(`${subject} lacks an identified message`)
  }
  if (message.role !== ROLE_BY_TYPE[type]) throw new Error(`${subject} message must have role "${ROLE_BY_TYPE[type]}"`)
  const source = message.source
  if (!isPlainObject(source) || typeof source.kind !== 'string' || source.kind === '') {
    throw new Error(`${subject} message has invalid source`)
  }
  if (!Array.isArray(message.content)) throw new Error(`${subject} message has invalid content`)

  if (type === 'system/message') {
    if (source.kind !== 'system-prompt') throw new Error(`${subject} message must have system-prompt source`)
  } else if (type === 'assistant/message') {
    if (source.kind !== 'model' || typeof source.provider !== 'string' || source.provider === '' || typeof source.model !== 'string' || source.model === '') {
      throw new Error(`${subject} message must have model source`)
    }
    if (!isSafeInt0(data.turn) || !isSafeInt0(data.step) || !Array.isArray(data.stream)) {
      throw new Error(`${subject} has invalid settlement fields`)
    }
  } else if (type === 'tool/result') {
    if (source.kind !== 'tool' || typeof source.callId !== 'string' || source.callId === '') {
      throw new Error(`${subject} message must have tool source`)
    }
    if (message.toolCallId !== source.callId) throw new Error(`${subject} message has mismatched tool call ids`)
  }

  if (event.surfaceOp === undefined) throw new Error(`${subject} is surface-eligible and requires a surfaceOp marker`)
  if (event.surfaceOp !== 'append') throw new Error(`${subject} carries a non-append surfaceOp`)
  if (type === 'assistant/message' && event.sourceEventSeqs !== undefined) {
    throw new Error(`${subject} embeds its source stream and cannot carry sourceEventSeqs`)
  }
}

/**
 * Seed balance and closure: every turn/step is closed, every tool call has
 * exactly one later result, and call ids are unique. Mirrors DSH's downstream
 * pairing (repair, compaction balance, the adapter's duplicate-id check).
 */
function checkBalanceAndClosure(events) {
  let openTurn = null
  let openStep = null
  const pendingCalls = new Map() // callId -> true
  const fail = (message) => { throw new Error(message) }

  for (const event of events) {
    const data = event.data
    switch (event.type) {
      case 'turn/start':
        if (openTurn !== null) fail('seed has an open turn (turn/start without turn/end)')
        openTurn = data.turn
        openStep = null
        break
      case 'turn/end':
        if (openTurn === null) fail('seed has a turn/end without turn/start')
        if (pendingCalls.size > 0) fail('seed has unanswered tool calls at a turn boundary')
        openTurn = null
        openStep = null
        break
      case 'step/start':
        if (openStep !== null) fail('seed has an open step (step/start without step/end)')
        openStep = data.step
        break
      case 'step/end':
        if (openStep === null) fail('seed has a step/end without step/start')
        if (pendingCalls.size > 0) fail('seed has unanswered tool calls at a step boundary')
        openStep = null
        break
      case 'assistant/message':
        for (const block of data.message.content) {
          if (isPlainObject(block) && block.type === 'tool-call') {
            if (pendingCalls.has(block.id)) fail(`seed has a duplicate tool call id "${block.id}"`)
            pendingCalls.set(block.id, true)
          }
        }
        break
      case 'tool/call':
        // The `tool/call` event annotates the call announced by the assistant
        // `tool-call` block with the same id; it never opens a second call.
        if (!pendingCalls.has(data.callId)) pendingCalls.set(data.callId, true)
        break
      case 'tool/result': {
        const callId = data.message.source.callId
        if (!pendingCalls.has(callId)) fail(`seed has an orphan tool result for call id "${callId}"`)
        pendingCalls.delete(callId)
        break
      }
      default:
        break
    }
  }

  if (openTurn !== null) fail('seed ends with an open turn')
  if (pendingCalls.size > 0) fail('seed ends with unanswered tool calls')
}

/** Validate the full seed (header + events) and return the frozen events. */
function validateSeed(id, seed, meta) {
  const header = {
    version: SESSION_FORMAT_VERSION,
    id,
    createdAt: meta?.createdAt ?? Date.now(),
    ...(meta?.cwd === undefined ? {} : { cwd: meta.cwd }),
    ...(meta?.parentSession === undefined ? {} : { parentSession: meta.parentSession }),
    isSeeded: meta?.isSeeded ?? false,
    ...(meta?.origin === undefined ? {} : { origin: meta.origin }),
    ...(meta?.delegationDepth === undefined ? {} : { delegationDepth: meta.delegationDepth }),
    ...(meta?.agentPreset === undefined ? {} : { agentPreset: meta.agentPreset }),
  }
  validateHeader(id, header)

  if (!Array.isArray(seed)) throw new Error('seed must be an array of events')
  for (let index = 0; index < seed.length; index++) {
    const event = seed[index]
    if (!isLosslessJson(event)) throw new Error(`seed event at index ${index} is not losslessly JSON-serializable`)
    if (!isPlainObject(event)) throw new Error(`seed event at index ${index} has an invalid event envelope`)
    for (const key in event) {
      if (!ENVELOPE_KEYS.has(key)) throw new Error(`seed event at index ${index} has an invalid event envelope`)
    }
    const { type, seq, time, data, ignorable } = event
    if (typeof type !== 'string'
      || !isSafeInt0(seq)
      || typeof time !== 'number' || !Number.isSafeInteger(time)
      || data === undefined
      || (ignorable !== undefined && ignorable !== true)) {
      throw new Error(`seed event at index ${index} has an invalid event envelope`)
    }
    if (seq !== index) throw new Error(`seed event at index ${index} has seq ${seq} (expected ${index}); seed must be contiguous from 0`)
    validateMessageEventShape(event, index)
  }
  checkBalanceAndClosure(seed)
  return { header, events: Object.freeze(seed.map((event) => Object.freeze(event))) }
}

/**
 * In-memory `sessions` store. `prepare(id, {seed, meta})` validates the header
 * and seed against the DSH Session rules and returns a detached Session, never
 * entered into a durable store; a duplicate id throws.
 */
export function createSessions() {
  const store = new Map()
  return {
    store,
    prepare(id, options = {}) {
      if (store.has(id)) throw new Error(`session "${id}" already exists`)
      const { header, events } = validateSeed(id, options.seed, options.meta)
      const session = createSession(id, header, events)
      store.set(id, session)
      return session
    },
  }
}

// ---------------------------------------------------------------------------
// attachments
// ---------------------------------------------------------------------------

/**
 * In-memory `attachments.saveImage`: returns a content-addressed ref shaped
 * like DSH's `ImageAttachmentRef`. Input `data` may be a Buffer or Uint8Array.
 */
export function createAttachments() {
  const saved = []
  let counter = 0
  return {
    saved,
    async saveImage({ data, mediaType, name } = {}) {
      const bytes = typeof data === 'number' ? data : data?.byteLength ?? 0
      const ref = { attachmentId: `att-${++counter}`, mediaType, bytes, width: 0, height: 0, ...(name === undefined ? {} : { name }) }
      saved.push({ data, mediaType, name, ref })
      return ref
    },
  }
}

// ---------------------------------------------------------------------------
// approval service
// ---------------------------------------------------------------------------

/**
 * In-memory `approval` service. Outcomes are the DSH vocabulary
 * `allowed-once`, `rejected`, `cancelled`, `unavailable`. Policy `never`
 * rejects deterministically; policy `ask` consumes the scripted outcome queue
 * and falls through to fail-closed `unavailable` with no answerer.
 */
export function createApproval({ policy = 'ask' } = {}) {
  let currentPolicy = policy
  const requests = []
  const queue = []
  return {
    requests,
    get policy() { return currentPolicy },
    setPolicy(value) { currentPolicy = value },
    /** Queue outcomes consumed by the next `request` calls, in order. */
    enqueue(...outcomes) { queue.push(...outcomes) },
    async request(request) {
      requests.push(request)
      if (currentPolicy === 'never') return 'rejected'
      return queue.shift() ?? 'unavailable'
    },
  }
}

// ---------------------------------------------------------------------------
// systemPrompt (sections, contexts, and the DSH interpolation rule)
// ---------------------------------------------------------------------------

/**
 * In-memory `systemPrompt` facade. `section`/`context` record entries; `render`
 * joins the non-empty section texts with blank lines, interpolating strict
 * `{{variable}}` references unless `interpolate: false`.
 */
export function createSystemPrompt() {
  const sections = []
  const contexts = []
  const record = (list, entry) => { list.push({ interpolate: true, ...entry }) }

  const renderText = (entry, variables) => {
    if (typeof entry.text === 'function') entry.text = entry.text({})
    if (entry.interpolate === false) return entry.text ?? ''
    return interpolatePrompt(entry.text ?? '', variables, 'section', entry.name ?? 'test')
  }

  return {
    sections,
    contexts,
    section(entry) { record(sections, entry) },
    context(entry) { record(contexts, entry) },
    render({ variables = {} } = {}) {
      return sections.map((entry) => renderText(entry, variables)).filter((text) => text.length > 0).join('\n\n')
    },
  }
}

// ---------------------------------------------------------------------------
// agent (session, marker, steer) and turn-stopping
// ---------------------------------------------------------------------------

/**
 * A fake agent. `marker` is settable (plain property); `steer` records every
 * steering message; `ctx.tools.restrict` and `ctx.skills.register` record
 * per-agent effect calls.
 */
export function createAgent({ session, marker = null } = {}) {
  const restrictions = []
  const skills = []
  const agent = {
    session: session ?? createSession('agent-session', { version: SESSION_FORMAT_VERSION, id: 'agent-session', createdAt: 0, isSeeded: false }, []),
    marker,
    steerLog: [],
    ctx: {
      tools: { restrict(spec) { restrictions.push(spec) } },
      skills: { register(name, provider) { skills.push({ name, provider }) } },
    },
    steer(message) { agent.steerLog.push(message) },
    restrictions,
    skills,
  }
  return agent
}

/**
 * A Session lookup keyed by id, resolving `header.parentSession` chains up to
 * `maxDepth` steps, stopping at a cycle (hooks-policy 6.6 / AC-48).
 */
export function createSessionLookup(sessions = []) {
  const byId = new Map(sessions.map((session) => [session.id, session]))
  return {
    byId,
    get(id) { return byId.get(id) },
    add(session) { byId.set(session.id, session) },
    parentChain(session, maxDepth = 8) {
      const chain = []
      const seen = new Set()
      let current = session
      while (current && chain.length <= maxDepth) {
        if (seen.has(current.id)) break
        seen.add(current.id)
        chain.push(current)
        const parent = current.header?.parentSession
        current = parent === undefined ? undefined : byId.get(parent)
      }
      return chain
    },
  }
}

// ---------------------------------------------------------------------------
// subagents service
// ---------------------------------------------------------------------------

/**
 * In-memory `subagents` service: provider registration, `startActivation`,
 * tree listing, and recorders for `restrict` and `send_message`. Each child
 * carries a settable marker; `childrenByProvider` holds per-provider entries.
 */
export function createSubagents() {
  const providers = new Map()
  const activations = []
  const messages = []
  const restrictions = []
  const children = new Map() // name -> { marker, spec }
  return {
    providers,
    activations,
    messages,
    restrictions,
    children,
    registerProvider(provider) {
      const name = provider.name
      if (typeof name !== 'string' || name === '') throw new Error('subagent provider requires a name')
      if (provider.start === undefined && provider.prepareContinuable === undefined) {
        throw new Error(`subagent provider "${name}" must implement start or prepareContinuable`)
      }
      if (providers.has(name)) throw new Error(`a subagent provider named "${name}" is already registered`)
      providers.set(name, provider)
      return () => { providers.delete(name) }
    },
    getProvider(name) { return providers.get(name) },
    async startActivation(spec) {
      activations.push(spec)
      const child = { name: spec.name, marker: null, spec }
      children.set(spec.name, child)
      return child
    },
    setChildMarker(name, marker) {
      const child = children.get(name)
      if (!child) throw new Error(`no child named "${name}"`)
      child.marker = marker
    },
    rootOf(agent) { return agent },
    async listDescendants(rootId) {
      return [...children.entries()].map(([name]) => ({ id: name, path: name, mode: 'continuable', kind: 'agent', label: name }))
    },
    /** Recorder for the messaging bound (linked-sessions 6). */
    async sendMessage(sender, targetId, content, options) {
      messages.push({ sender, targetId, content, options })
    },
    /** Recorder for per-child tool restriction (agent.ctx.tools.restrict). */
    restrict(spec) { restrictions.push(spec) },
  }
}

// ---------------------------------------------------------------------------
// fake ctx (records registrations and listeners)
// ---------------------------------------------------------------------------

/**
 * A fake `ctx` that records `tools.register`, `commands.register`,
 * `systemPrompt.section`, `on` and `tools.guard`, and wires every service
 * above so tests can reach them through `ctx`. `emit(event, ...args)` invokes
 * the recorded listeners, for `agent/created`, `agent/turn-stopping`,
 * `tools/pre-execute` and the rest.
 */
export function createFakeCtx(options = {}) {
  const tools = {
    registrations: [],
    guards: [],
    restrictions: [],
    register(definition) { tools.registrations.push(definition) },
    get(name) { return tools.registrations.find((definition) => definition.name === name) },
    guard(handler) { tools.guards.push(handler) },
    restrict(spec) { tools.restrictions.push(spec) },
  }
  const commands = {
    registrations: [],
    register(definition) { commands.registrations.push(definition) },
  }

  const listeners = new Map() // event -> [handler]
  const ctx = {
    sessionPersistence: options.sessionPersistence ?? createSessionPersistence(),
    workspaceRegistry: options.workspaceRegistry ?? createWorkspaceRegistry(),
    sessions: options.sessions ?? createSessions(),
    attachments: options.attachments ?? createAttachments(),
    approval: options.approval ?? createApproval(),
    subagents: options.subagents ?? createSubagents(),
    systemPrompt: options.systemPrompt ?? createSystemPrompt(),
    tools,
    commands,
    logger: { warn() {}, info() {}, error() {} },
    get(name) { return ctx[name] },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
    },
    emit(event, ...args) {
      for (const handler of listeners.get(event) ?? []) handler(...args)
    },
    listeners,
  }
  return ctx
}

// ---------------------------------------------------------------------------
// file seams (test-only, over Buffers)
// ---------------------------------------------------------------------------

/**
 * An in-memory file seam over Buffers: `readFile` returns a Buffer, `stat` a
 * minimal lstat-shaped record, `realpath`/`list` answer from the same map.
 * Values may be strings, Buffers, or Uint8Arrays.
 */
export function createSeam(files = {}) {
  const entries = new Map(Object.entries(files))
  const asBuffer = (value) => (value === undefined ? undefined : Buffer.isBuffer(value) ? value : Buffer.from(value))
  return {
    entries,
    readFile(path) {
      const value = entries.get(path)
      if (value === undefined) throw new Error(`ENOENT: ${path}`)
      return asBuffer(value)
    },
    stat(path) {
      const value = entries.get(path)
      if (value === undefined) throw new Error(`ENOENT: ${path}`)
      return { isFile: () => true, isDirectory: () => false, size: asBuffer(value).length, mtimeMs: 0 }
    },
    realpath(path) { return path },
    exists(path) { return entries.has(path) },
    list(dir = '') {
      const prefix = dir.endsWith('/') || dir === '' ? dir : `${dir}/`
      return [...entries.keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length))
    },
  }
}

/**
 * An in-memory ledger-directory fake: the fixed-name files
 * (`ledger.json`, `ledger.json.<n>.tmp`, `ledger.json.corrupt`) plus a
 * `read`/`write`/`rename`/`remove` surface and an operation log. Convenience
 * for ledger tests; `ledger-fs.js` (WP-34) keeps its own real-fs path.
 */
export function createLedgerDir(initial = {}) {
  const files = new Map(Object.entries(initial))
  const ops = []
  return {
    files,
    ops,
    read(name) { return files.get(name) },
    write(name, text) { files.set(name, text); ops.push({ op: 'write', name }) },
    rename(from, to) {
      if (!files.has(from)) throw new Error(`ENOENT: ${from}`)
      files.set(to, files.get(from))
      files.delete(from)
      ops.push({ op: 'rename', from, to })
    },
    remove(name) { files.delete(name); ops.push({ op: 'remove', name }) },
    has(name) { return files.has(name) },
  }
}
