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

import { createHash } from 'node:crypto'
import { sessionsOf } from '../../src/host.js'
import { fakeAgent } from '../helpers/skill-registry.js'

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

/**
 * The DSH that the fakes act as: `0.2.2` (release 0.2.2-rc.5) or `0.4` (release
 * 0.4.0-rc.2), whose services have other methods. `dsh-04.test.js` runs the suites
 * of the import and the restore a second time with `FAKE_DSH=0.4`.
 */
export const isDsh04 = process.env.FAKE_DSH === '0.4'
/** The event that DSH writes when it gives a Session another directory. */
export const DIRECTORY_EVENT = isDsh04 ? 'workspace-root/change' : 'working-directory/change'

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

/** An error as DSH throws it; a plain-JS plugin can tell them apart by name only. */
const named = (name, message) => Object.assign(new Error(message), { name })

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) Object.values(Object.freeze(value)).forEach(deepFreeze)
  return value
}

/** DSH never keeps or freezes what the caller passed: it stores a frozen copy. */
const detach = (value) => deepFreeze(structuredClone(value))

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
export function createSession(id, header, events = [], inheritedEventCount = 0) {
  return {
    id,
    header,
    /** Events that a subagent got as its seed; the others are its own. */
    inheritedEventCount,
    eventAt(seq) { return events[seq] },
    /** DSH's folded header of the last request; there was none yet. */
    requestHeader() { return undefined },
    snapshotEvents(fromSeq = 0, toSeqExclusive = events.length) { return Object.freeze(events.slice(fromSeq, toSeqExclusive)) },
    get seq() { return events.length },
    events,
  }
}

// ---------------------------------------------------------------------------
// sessionPersistence (durable backend, in-memory)
// ---------------------------------------------------------------------------

/**
 * In-memory `sessionPersistence` with the contract of
 * `dsh-session-persistence/src/{index,handle,errors,storage-contract}.ts`:
 * `create` rejects an existing id, `append` takes only lossless events that
 * continue the log, `read` answers `{eventState, events}`, a read handle cannot
 * write, a closed handle answers nothing, and `stat` gives no `id` of its own.
 * One write handle at a time owns a Session. `store` shows the content to tests.
 */
export function createSessionPersistence() {
  const store = new Map() // id -> { header, events, writeOwner }

  const open = (id, entry, access, isReopened = false) => {
    let closed = false
    const check = (operation, signal) => {
      signal?.throwIfAborted()
      if (closed) throw named('SessionHandleClosedError', `session "${id}": ${operation} on a closed handle`)
    }
    const checkWrite = (operation, signal) => {
      check(operation, signal)
      if (access !== 'write') throw named('SessionReadOnlyError', `session "${id}": ${operation} is not available on a read handle`)
    }
    return {
      id,
      header: entry.header,
      inheritedEventCount: entry.inheritedEventCount ?? 0,
      access,
      async read(offset = 0, length, { signal } = {}) {
        check('read', signal)
        return { eventState: 'shared-frozen', events: entry.events.slice(offset, length === undefined ? undefined : offset + length) }
      },
      async append(events, { signal } = {}) {
        checkWrite('append', signal)
        if (!isLosslessJson(events)) throw new TypeError('session event batch is not losslessly JSON-serializable')
        for (const [index, { seq }] of events.entries()) {
          if (seq !== entry.events.length + index) throw new Error(`append seq mismatch for "${id}"`)
        }
        entry.events.push(...detach(events))
        // DSH finds this at the next read; then the Session cannot be opened any more.
        if (!isReopened) return
        const turns = entry.events.filter(({ type }) => type === 'turn/start')
        if (turns.some(({ data }, index) => data.turn !== index + 1)) throw named('SessionFormatError', 'turn/start does not open the expected turn')
      },
      async flush({ signal } = {}) { checkWrite('flush', signal) },
      async close() {
        if (!closed && access === 'write') entry.writeOwner = false
        closed = true
      },
    }
  }
  const snapshotOf = ({ header, events }) => ({ header, revision: `revision-${events.length}`, eventCount: events.length })

  return {
    store,
    async create(header, { signal } = {}) {
      signal?.throwIfAborted()
      if (!isLosslessJson(header)) throw new TypeError('session metadata must be losslessly JSON-serializable')
      validateHeader(header.id, header)
      if (store.has(header.id)) throw named('SessionAlreadyExistsError', `session "${header.id}" already exists`)
      const entry = { header: detach(header), events: [], writeOwner: true }
      store.set(header.id, entry)
      return open(header.id, entry, 'write')
    },
    async open(id, access, { signal } = {}) {
      signal?.throwIfAborted()
      const entry = store.get(id)
      if (!entry) throw named('SessionPersistenceNotFoundError', `session "${id}" not found`)
      if (access === 'write') {
        if (entry.writeOwner) throw named('SessionAlreadyOwnedError', `session "${id}" is already owned by an active write handle`)
        entry.writeOwner = true
      }
      return open(id, entry, access, true)
    },
    async flush() {},
    async stat(id, { signal } = {}) {
      signal?.throwIfAborted()
      const entry = store.get(id)
      return entry === undefined ? undefined : snapshotOf(entry)
    },
    async list({ signal } = {}) {
      signal?.throwIfAborted()
      return [...store.values()].map(snapshotOf)
    },
  }
}

// ---------------------------------------------------------------------------
// workspaceRegistry
// ---------------------------------------------------------------------------

/**
 * In-memory `workspaceRegistry` with the rules of the published workspace
 * reference: `create` needs an existing absolute directory and is idempotent;
 * `attachSession` accepts only a stored Session whose header cwd is the
 * Workspace path, prepends it and does nothing for a member. Paths stand for
 * themselves here: there are no links to resolve.
 * @param {{persistence?: object, isDirectory?: (path: string) => boolean}} [options]
 *   - without `persistence` every Session is unknown, so nothing can be attached.
 */
export function createWorkspaceRegistry({ persistence, isDirectory = () => true } = {}) {
  const byId = new Map()
  const byPath = new Map()

  const checkPath = (path) => {
    if (typeof path !== 'string' || !isAbsolutePath(path)) throw new TypeError('workspace path must be fully qualified')
    if (!isDirectory(path)) throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${path}'`), { code: 'ENOENT' })
  }

  const makeWorkspace = (path, title) => {
    let sessionIds = []
    const workspace = {
      id: `workspace-${byId.size + 1}`,
      ...(isDsh04 ? { defaultEnvironmentId: `environment-${byId.size + 1}` } : { path }),
      title,
      get sessionIds() { return Object.freeze([...sessionIds]) },
      async attachSession(sessionId) {
        if (sessionIds.includes(sessionId)) return
        const stored = await persistence?.stat(sessionId)
        if (stored === undefined) throw new Error(`session "${sessionId}" is unknown`)
        if (stored.header.cwd !== path || !isDirectory(path)) throw new Error(`session "${sessionId}" does not belong to the workspace path`)
        sessionIds = [sessionId, ...sessionIds]
      },
      async insertSessionBefore(sessionId, beforeId) {
        if (![sessionId, beforeId ?? sessionId].every((id) => sessionIds.includes(id))) throw named('WorkspaceMoveInvalidError', 'session or anchor is not in the workspace')
        if (sessionId === beforeId) return
        const others = sessionIds.filter((id) => id !== sessionId)
        others.splice(beforeId === undefined ? others.length : others.indexOf(beforeId), 0, sessionId)
        sessionIds = others
      },
      async detachSession(sessionId) { sessionIds = sessionIds.filter((id) => id !== sessionId) },
      async setTitle(value) { workspace.title = value },
    }
    byId.set(workspace.id, workspace)
    byPath.set(path, workspace)
    return workspace
  }

  return {
    byId,
    byPath,
    ...(isDsh04 && { environments: { mainDirectory: (id) => [...byPath].find(([, { defaultEnvironmentId }]) => defaultEnvironmentId === id)[0] } }),
    async create(path, title = path.split('/').at(-1)) {
      checkPath(path)
      return byPath.get(path) ?? makeWorkspace(path, title)
    },
    async resolveByPath(path) {
      checkPath(path)
      return byPath.get(path)
    },
    get(id) { return byId.get(id) },
    list() { return [...byId.values()].reverse() },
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

/** Only message events may name a surface operation or source events. */
function validateSurfaceMetadata({ type, seq, surfaceOp, sourceEventSeqs: sources }, subject) {
  if (!SURFACE_TYPES.has(type) && (surfaceOp !== undefined || sources !== undefined)) {
    throw new Error(`${subject} is not surface-eligible and cannot carry surface metadata`)
  }
  if (sources === undefined) return
  if (!Array.isArray(sources) || sources.length === 0 || !sources.every((source) => isSafeInt0(source) && source < seq) || new Set(sources).size !== sources.length) {
    throw new Error(`${subject} sourceEventSeqs must name distinct earlier events`)
  }
}

/** Validate one message-producing event against DSH's identified-message rules. */
function validateMessageEventShape(event, index) {
  const { type, data } = event
  const subject = `seed event at index ${index}`
  validateSurfaceMetadata(event, subject)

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
  return { header, events: detach(seed) }
}

/**
 * In-memory `sessions` store. `prepare(id, {seed, meta})` validates the header
 * and seed against the DSH Session rules and returns a detached Session. It
 * stores nothing, so it can run again for the same id; only a Session that was
 * entered (`enter`, by DSH itself) blocks its id. As in DSH, the detached
 * Session ends with a `session/end-seed` marker that the caller's seed lacks.
 */
export function createSessions() {
  const store = new Map()
  /** DSH 0.4: `(data, {mode})`. It reads the events from the data and appends its own marker there. */
  function prepareData(data, { mode }) {
    if (mode !== 'create') throw new Error('invalid mode')
    const { id, version, ...meta } = data.header
    if (version !== SESSION_FORMAT_VERSION) throw named('SessionFormatError', 'unsupported format')
    const session = prepare(id, { seed: data.snapshotEvents(), meta })
    data.append(session.events.slice(data.seq))
    return session
  }
  function prepare(id, options = {}) {
    if (store.has(id)) throw new Error(`session "${id}" already exists`)
    const { header, events } = validateSeed(id, options.seed, options.meta)
    const marker = { type: 'session/end-seed', seq: events.length, time: events.at(-1)?.time ?? 0, data: {} }
    return createSession(id, detach(header), Object.freeze([...events, deepFreeze(marker)]))
  }
  return {
    store,
    prepare: isDsh04 ? prepareData : prepare,
    get(id) { return store.get(id) },
    enter(session) {
      if (store.has(session.id)) throw new Error(`session "${session.id}" already exists`)
      store.set(session.id, session)
      return () => { store.delete(session.id) }
    },
  }
}

/** What the plugin makes of `sessions`, for a test of one module without `ctx`. */
export const pluginSessions = (sessions = createSessions()) => sessionsOf({ get: (name) => ({ sessions, ...(isDsh04 && { sessionData: {} }) })[name] })

/** In-memory `sessionProjectionCache`: records what was warmed. */
export function createProjectionCache() {
  const warmed = []
  return {
    warmed,
    coldSnapshot(header, inheritedEventCount, events) {
      warmed.push({ header, inheritedEventCount, events })
      return {}
    },
  }
}

// ---------------------------------------------------------------------------
// attachments
// ---------------------------------------------------------------------------

/**
 * In-memory `attachments.saveImage`: returns a content-addressed ref shaped
 * like DSH's `ImageAttachmentRef`, the same one for the same bytes. DSH decodes
 * the whole raster; here only empty or non-binary data is refused.
 */
export function createAttachments() {
  const saved = []
  return {
    saved,
    async saveImage({ data, mediaType, name } = {}) {
      if (!(data instanceof Uint8Array) || data.byteLength === 0) throw named('AttachmentError', 'image data is not a readable raster')
      const attachmentId = `sha256-${createHash('sha256').update(data).digest('hex')}`
      const ref = { attachmentId, mediaType, bytes: data.byteLength, width: 1, height: 1, ...(name === undefined ? {} : { name }) }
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
 * and falls through to fail-closed `unavailable` with no answerer. As in
 * `dsh-user-approval/src/index.ts`, a request outside an open turn throws before
 * anything is asked, and an aborted signal gives `cancelled`, also while the
 * question is open. A queued function is called and awaited for its outcome.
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
      if (!isTurnOpen(request.agent.session)) throw new Error('approval.request() outside an open turn')
      requests.push(request)
      const { signal } = request
      if (signal?.aborted) return 'cancelled'
      if (currentPolicy === 'never') return 'rejected'
      const next = queue.shift() ?? 'unavailable'
      const answer = Promise.resolve(typeof next === 'function' ? next(request) : next)
      if (signal === undefined) return answer
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => resolve('cancelled'), { once: true })
        answer.then(resolve, reject)
      })
    },
  }
}

/** True when the last turn event of the log starts a turn. */
const isTurnOpen = ({ events }) => events.findLast(({ type }) => type === 'turn/start' || type === 'turn/end')?.type === 'turn/start'

/** Open the next turn of a Session, as DSH has it while the agent runs a tool. */
export function openTurn(session) {
  const { events } = session
  if (!isTurnOpen(session)) events.push({ type: 'turn/start', seq: events.length, time: events.at(-1)?.time ?? 0, data: { turn: events.filter(({ type }) => type === 'turn/start').length + 1 } })
  return session
}

/** Close the open turn of a Session: the agent is idle, as it mostly is when a command is typed. */
export function closeTurn(session) {
  const { events } = session
  if (isTurnOpen(session)) events.push({ type: 'turn/end', seq: events.length, time: events.at(-1).time, data: { turn: events.findLast(({ type }) => type === 'turn/start').data.turn, reason: { kind: 'completed' } } })
  return session
}

// ---------------------------------------------------------------------------
// systemPrompt (sections, contexts, and the DSH interpolation rule)
// ---------------------------------------------------------------------------

/**
 * In-memory `systemPrompt` facade. `section`/`context` record entries and return
 * their disposer; `render` joins the non-empty section texts with blank lines,
 * interpolating strict `{{variable}}` references unless `interpolate: false`.
 * `renderContexts` does the same for the contexts in their order; `assemble` is
 * DSH's `AssembleContext`, with the agent of the prompt.
 */
export function createSystemPrompt() {
  const sections = []
  const contexts = []
  const record = (list, entry) => {
    const recorded = { interpolate: true, ...entry }
    list.push(recorded)
    return () => { list.splice(list.indexOf(recorded), 1) }
  }

  const renderText = (entry, variables, kind = 'section', assemble = {}) => {
    const text = (typeof entry.text === 'function' ? entry.text(assemble) : entry.text) ?? ''
    return entry.interpolate === false ? text : interpolatePrompt(text, variables, kind, entry.name ?? 'test')
  }

  return {
    sections,
    contexts,
    section(entry) { return record(sections, entry) },
    context(entry) {
      if (!Number.isFinite(entry.order)) throw new TypeError(`prompt context "${entry.name}" order must be a finite number`)
      if (contexts.some(({ name }) => name === entry.name)) throw new Error(`prompt context "${entry.name}" is already registered`)
      return record(contexts, entry)
    },
    render({ variables = {}, ...assemble } = {}) {
      return sections.map((entry) => renderText(entry, variables, 'section', assemble)).filter((text) => text.length > 0).join('\n\n')
    },
    renderContexts({ variables = {}, ...assemble } = {}) {
      return contexts.toSorted((a, b) => a.order - b.order)
        .map((entry) => renderText(entry, variables, 'context', assemble)).filter((text) => text.length > 0).join('\n\n')
    },
  }
}

// ---------------------------------------------------------------------------
// agent (session, marker, steer) and turn-stopping
// ---------------------------------------------------------------------------

/**
 * A fake agent. `marker` is settable (plain property); `steer` records every
 * steering message; `ctx.tools.restrict` records per-agent effect calls and
 * `ctx.skills` is the registry of `helpers/skill-registry.js`, whose registered
 * skills are in `skills`. With `tools`, the fake registry of `createFakeCtx`, a
 * restriction is checked and applied as DSH does it.
 */
export function createAgent({ session, marker = null, tools } = {}) {
  const restrictions = []
  const { ctx: { skills: registry }, registered } = fakeAgent()
  const agent = {
    session: session ?? createSession('agent-session', { version: SESSION_FORMAT_VERSION, id: 'agent-session', createdAt: 0, isSeeded: false }, []),
    marker,
    steerLog: [],
    ctx: {
      tools: {
        restrict(spec) {
          tools?.restrictFor(agent, spec)
          restrictions.push(spec)
        },
      },
      skills: registry,
    },
    steer(message) { agent.steerLog.push(message) },
    restrictions,
    skills: registered,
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
    /** The Session is closed: DSH finds it no longer by its id. */
    release(id) { byId.delete(id) },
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

const AGENT_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/

const subagentError = (code, message) => Object.assign(named('SubagentError', message), { code })

/**
 * In-memory `subagents` service with the rules of `dsh-subagent/src` (release
 * 0.2.2-rc.5): `manager.ts` (`startLocalNamed`, `materializeTracked`,
 * `restoreTarget`, `notifySettlement`), `names.ts`, `list-children.ts` and
 * `child-agent.ts` (`childSessionMeta`).
 *
 * What a plugin has to know of them, and what this fake therefore keeps:
 *
 * - a start always queues its `prompt`, so a new child opens a turn at once. Only
 *   an `agent/pre-step` listener that empties the step stops the model call;
 * - `agent/created` listeners have all ended before that turn, and run again on
 *   each cold resume, with a new agent whose context has no restriction;
 * - the header of a child has the `cwd` of its PARENT. Its own directory is a
 *   `DIRECTORY_EVENT` after the seed, with a notice in the inbox;
 * - a child that has nothing left to do is closed; `delivery: 'parent'` then sends
 *   the parent a notice, `caller` only settles `result`;
 * - each root has its own limit of active children (`rootPool`);
 * - a child whose own list cannot be read is a `diagnostic` row with an id, a path and
 *   a reason, and nothing below it is listed. Of mode `unsupported` only the row
 *   itself is unknown. A test names such children in `diagnostics`.
 *
 * `turn` stands for the model: a test sets it to act as the child during a turn.
 * `modelCalls` holds the messages of each turn that reached the model.
 */
export function createSubagents({ maxActive = 8, maxDepth = 1 } = {}) {
  const providers = new Map()
  const activations = []
  const messages = []
  const modelCalls = []
  const notices = []
  const agents = new Map() // live children: session id -> { agent, root }
  const records = new Map() // every child that was accepted: session id -> record
  const reserved = new Set()
  const diagnostics = new Map() // session id -> 'corrupt' | 'unavailable' | 'unsupported'
  let ctx
  let count = 0

  const childrenOf = (parentId) => [...records.values()].filter((record) => record.parentId === parentId)

  function rootOf(agent) {
    const live = agents.get(agent.session.id)
    if (live?.agent === agent) return live.root
    if (agent.session.header.origin === 'subagent') throw subagentError('UNAUTHORIZED', 'agent has no active runtime owner')
    return agent
  }

  /** Make the agent of a Session, as the factory does: all listeners first, then its work. */
  async function enter(session, root, source, signal) {
    const agent = createAgent({ session, tools: ctx?.tools })
    const leave = ctx?.sessions.enter(session)
    agents.set(session.id, { agent, root, leave })
    ctx?.agents?.add?.(agent)
    await ctx?.serial('agent/created', { agent, source, signal })
    return agent
  }

  const add = (session, type, data) => session.events.push({ type, seq: session.events.length, time: 0, data })

  /** One turn over the claimed messages, as `dsh-agent-loop/src/agent.ts` runs it. */
  async function runTurn(agent, claimed) {
    const { session } = agent
    const turn = session.events.filter(({ type }) => type === 'turn/start').length + 1
    add(session, 'turn/start', { turn })
    const payload = { agent, messages: claimed, turn, step: 1, signal: new AbortController().signal }
    const decision = await ctx.waterfall('agent/pre-step', [payload], { kind: 'enter', messages: [...claimed, { source: { kind: 'runtime-context' }, content: [] }] })
    const end = (kind) => { add(session, 'turn/end', { turn, reason: { kind } }) }
    if (decision.kind === 'reject') {
      end('blocked')
      return 'refusal'
    }
    // A step without a message costs no model call.
    if (decision.messages.length > 0) {
      modelCalls.push({ id: session.id, messages: decision.messages })
      await service.turn?.(agent, decision.messages)
    }
    end('completed')
    return 'completed'
  }

  /** Run the queued work, close the child and settle its result. */
  async function run({ id, name, parentId }, agent, claimed, delivery) {
    const { root, leave } = agents.get(id)
    const stopReason = await runTurn(agent, claimed)
    records.get(id).events = [...agent.session.events]
    leave?.()
    agents.delete(id)
    ctx?.agents?.remove?.(agent)
    if (delivery === 'parent') notices.push({ parentId, root, childId: id, name, stopReason })
    return { output: [], stopReason }
  }

  async function start(spec, { childId, parent, name }) {
    const { signal } = spec
    const cwd = spec.cwd ?? parent.session.header.cwd
    const { seed } = isDsh04 ? {} : await providers.get(spec.provider).prepareContinuable({ sessionId: childId, cwd, parent, signal })
    signal.throwIfAborted()
    if (records.has(childId) || agents.has(childId)) throw subagentError('DUPLICATE_CHILD', `subagent "${childId}" already exists`)
    const root = rootOf(parent)
    if ([...agents.values()].filter((live) => live.root === root).length >= maxActive) throw subagentError('ACTIVATION_LIMIT_REACHED', 'subagent limit reached')
    const { header: parentHeader } = parent.session
    const meta = {
      createdAt: 0, ...(parentHeader.cwd !== undefined && { cwd: parentHeader.cwd }), parentSession: parentHeader.id, isSeeded: seed !== undefined,
      origin: 'subagent', delegationDepth: (parentHeader.delegationDepth ?? 0) + 1,
    }
    const prepared = isDsh04 ? { header: { version: SESSION_FORMAT_VERSION, id: childId, ...meta }, events: [] } : ctx.sessions.prepare(childId, { seed: seed ?? [], meta })
    const session = createSession(childId, prepared.header, [...prepared.events], seed?.length ?? 0)
    add(session, 'subagent/descriptor', { mode: 'continuable', provider: spec.provider, label: spec.label })
    add(session, 'approval/policy', { policy: 'never', source: 'delegation' })
    const given = spec.delivery === 'caller' ? spec.prompt : [...spec.prompt, { type: 'text', text: 'Your final answer is delivered automatically.' }]
    const claimed = [isDsh04
      ? { role: 'user', source: { kind: 'agent-message', form: 'relay', senderSessionId: parent.session.id }, content: [{ type: 'text', text: 'Agent lead sent a message: ' }, ...given] }
      : { role: 'user', source: { kind: 'user' }, content: given }]
    if (cwd !== parentHeader.cwd) {
      add(session, DIRECTORY_EVENT, { cwd })
      claimed.unshift({ role: 'user', source: { kind: 'working-directory' }, content: [{ type: 'text', text: 'The working directory changed.' }] })
    }
    let agent
    try {
      agent = await enter(session, rootOf(parent), 'startup', signal)
      signal.throwIfAborted()
    } catch (error) {
      agents.get(childId)?.leave?.()
      agents.delete(childId)
      throw error
    }
    const record = { id: childId, name, label: spec.label, parentId: parentHeader.id, header: session.header, inherited: session.inheritedEventCount, events: session.events }
    records.set(childId, record)
    // DSH writes a child to its store when it is created.
    ctx.sessionPersistence.store.set(childId, { header: session.header, get events() { return record.events }, inheritedEventCount: record.inherited })
    const result = Promise.resolve().then(() => run(record, agent, claimed, spec.delivery))
    return { childId, name, messageId: `message-${childId}`, result, async dispose() {} }
  }

  const service = {
    providers,
    activations,
    messages,
    modelCalls,
    notices,
    agents,
    records,
    diagnostics,
    turn: undefined,
    /** `createFakeCtx` hands in the context whose listeners and Sessions are used. */
    bind(context) { ctx = context },
    registerProvider(provider) {
      const name = provider.name
      if (typeof name !== 'string' || name === '') throw new Error('subagent provider requires a name')
      if (provider.start === undefined && provider.prepareContinuable === undefined && !(isDsh04 && provider.continuable === true)) {
        throw new Error(`subagent provider "${name}" must implement start or prepareContinuable`)
      }
      if (providers.has(name)) throw new Error(`a subagent provider named "${name}" is already registered`)
      providers.set(name, provider)
      return () => { providers.delete(name) }
    },
    getProvider(name) { return providers.get(name) },
    resolveMaxDepth: (configured) => configured ?? maxDepth,
    async startActivation(spec) {
      const { provider: providerName, parent, name = `agent-${childrenOf(parent.session.id).length + 1}` } = spec
      const provider = providers.get(providerName)
      if (provider === undefined) throw subagentError('NO_PROVIDER', `no subagent provider registered for "${providerName}"`)
      for (const [key, capability] of [['maxDepth', 'depthLimit'], ['agentOptions', 'agentOptions'], ['agentPreset', 'agentPreset'], ['outputSchema', 'outputSchema']]) {
        if (spec[key] !== undefined && !provider.capabilities[capability]) throw subagentError('UNSUPPORTED_CAPABILITY', `the provider does not support "${capability}"`)
      }
      if (!Array.isArray(spec.prompt)) throw new TypeError('prompt is not iterable')
      if (!['parent', 'caller'].includes(spec.delivery) || typeof spec.label !== 'string') throw new TypeError('invalid activation spec')
      if (ctx.agents !== undefined && ctx.agents.get(parent.session.id) !== parent) throw subagentError('UNAUTHORIZED', 'subagent creation requires the exact live parent agent')
      spec.signal.throwIfAborted()
      if (!AGENT_NAME_RE.test(name) || name === 'lead') throw subagentError('INVALID_AGENT_NAME', `agent name "${name}" is invalid`)
      const key = `${parent.session.id}/${name}`
      if (reserved.has(key) || childrenOf(parent.session.id).some((record) => record.name === name)) throw subagentError('DUPLICATE_AGENT_NAME', `agent name "${name}" is already used`)
      if (spec.maxDepth !== undefined && (parent.session.header.delegationDepth ?? 0) + 1 > spec.maxDepth) throw named('SubagentDepthError', 'subagent depth exceeds maxDepth')
      activations.push(spec)
      reserved.add(key)
      try {
        return await start(spec, { childId: spec.childId ?? `child-${++count}`, parent, name })
      } finally {
        reserved.delete(key)
      }
    },
    rootOf,
    namesOf: (agent) => (rootOf(agent) === agent ? { self: 'lead' } : { self: records.get(agent.session.id)?.name ?? agent.session.id, parent: 'lead' }),
    async listDescendants(rootId, signal) {
      signal?.throwIfAborted()
      const rows = (parentId, depth, prefix) => childrenOf(parentId).flatMap(({ id, name, label }) => {
        const path = `${prefix}${name}`
        const reason = diagnostics.get(id)
        const below = reason === undefined || reason === 'unsupported' ? rows(id, depth + 1, `${path}/`) : []
        if (reason !== undefined) return [{ kind: 'diagnostic', id, parentId, depth, path, reason }, ...below]
        return [{ kind: 'child', mode: 'continuable', id, name, label, parentId, depth, path, activity: agents.has(id) ? 'running' : 'inactive', hasChildren: below.length > 0 }, ...below]
      })
      return rows(rootId, 1, '')
    },
    /** `lead`, a path of names, or a Session id. */
    async resolveName(caller, name) {
      const root = rootOf(caller)
      if (name === 'lead') return root.session.id
      const rows = await service.listDescendants(root.session.id)
      const found = rows.find(({ path }) => path === name)
      if (found === undefined && name.includes('/')) throw subagentError('AGENT_NAME_NOT_FOUND', 'agent name was not found')
      return found?.id ?? name
    },
    /** A cold child is resumed from its log as a new agent; it answers its parent when it ends. */
    async sendMessage(sender, targetId, content, { signal }) {
      signal.throwIfAborted()
      const root = rootOf(sender)
      messages.push({ sender: sender.session.id, targetId, content })
      const message = { role: 'user', source: { kind: 'agent-message', form: 'relay', senderSessionId: sender.session.id }, content }
      if (targetId === root.session.id) return `message-${messages.length}`
      const record = records.get(targetId)
      if (record === undefined) throw subagentError('NOT_RESUMABLE', `subagent "${targetId}" is unavailable`)
      if (agents.has(targetId)) return `message-${messages.length}`
      const agent = await enter(createSession(targetId, record.header, [...record.events], record.inherited), root, 'resume', signal)
      service.lastRun = run(record, agent, [message], 'parent')
      return `message-${messages.length}`
    },
  }
  return service
}

/**
 * The history of a restored child as the plugin made it. DSH 0.4 starts the child
 * empty, so there it stands after the first turn and is counted on from it.
 */
export function historyOf({ events, inheritedEventCount = 0 }) {
  if (!isDsh04) return events.slice(0, inheritedEventCount)
  const from = events.findIndex(({ type }) => type === 'turn/end') + 1
  return events.slice(from).map(({ seq, data, sourceEventSeqs, ...event }) => ({
    ...event, seq: seq - from, data: data.turn === undefined ? data : { ...data, turn: data.turn - 1 },
    ...(sourceEventSeqs && { sourceEventSeqs: sourceEventSeqs.map((source) => source - from) }),
  }))
}

/** In-memory `agents`: the live agents by Session id. */
export function createAgents() {
  const live = new Map()
  return {
    add(agent) { live.set(agent.session.id, agent) },
    remove(agent) { if (live.get(agent.session.id) === agent) live.delete(agent.session.id) },
    get: (id) => live.get(id),
    list: () => [...live.values()],
    turnBoundaryOf: (session) => ({
      lastTurn: session.snapshotEvents().filter(({ type }) => type === 'turn/start').length,
      openTurnStartSeq: isTurnOpen(session) ? session.events.findLast(({ type }) => type === 'turn/start').seq : null,
    }),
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
    /** A tool that one agent has of its own; no restriction hides it. */
    registerFor(agent, definition) { own.set(agent, [...own.get(agent) ?? [], definition]) },
    get(name, scope) { return view(scope).find((definition) => definition.name === name) },
    /** The tools that an agent sees, or all of the Host (`dsh-tools/src/index.ts`, `view`). */
    [isDsh04 ? 'getAll' : 'definitions']: (scope) => view(scope),
    guard(handler) { tools.guards.push(handler) },
    restrict(spec) { tools.restrictions.push(spec) },
    /** `agent.ctx.tools.restrict`: an empty filter and an unknown name throw, an empty list hides all. */
    restrictFor(agent, { allow, deny }) {
      if (allow === undefined && deny === undefined) throw new Error('tools.restrict({}) is a no-op')
      const names = [...allow ?? [], ...deny ?? []]
      if (names.includes('run_code')) throw new Error('tools.restrict() cannot name reserved PTC mode presentation transport "run_code"')
      const unknown = names.filter((name) => !tools.registrations.some((definition) => definition.name === name))
      if (unknown.length > 0) throw new Error(`tools.restrict() names unknown global tools ${unknown.join(', ')}`)
      masks.set(agent, [...masks.get(agent) ?? [], { allow: allow && new Set(allow), deny: deny && new Set(deny) }])
    },
  }
  const masks = new WeakMap()
  const own = new WeakMap()
  const view = (scope) => {
    const filters = masks.get(scope) ?? []
    return [...tools.registrations.filter(({ name }) => filters.every(({ allow, deny }) => (allow?.has(name) ?? true) && !deny?.has(name))), ...own.get(scope) ?? []]
  }
  const commands = {
    registrations: [],
    register(definition) { commands.registrations.push(definition) },
    /**
     * `dsh-commands/src/index.ts`, `execute`: a public method. The handler gets these
     * five fields and none of them names the caller.
     */
    async execute(agent, line, attachments = [], signal = new AbortController().signal) {
      const match = /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/u.exec(line)
      const definition = commands.registrations.find(({ name }) => name === match?.[1])
      if (definition === undefined) return undefined
      const commandId = 'cmd-1'
      return { commandId, result: await definition.handler(Object.freeze({ commandId, agent, rawInput: line.slice(match[0].length), attachments, signal })) }
    },
  }

  const listeners = new Map() // event -> [handler]
  const sessionPersistence = options.sessionPersistence ?? createSessionPersistence()
  const ctx = {
    sessionPersistence,
    workspaceRegistry: options.workspaceRegistry ?? createWorkspaceRegistry({ persistence: sessionPersistence }),
    sessionProjectionCache: options.sessionProjectionCache ?? createProjectionCache(),
    sessions: options.sessions ?? createSessions(),
    ...(isDsh04 && { sessionData: {} }),
    attachments: options.attachments ?? createAttachments(),
    approval: options.approval ?? createApproval(),
    subagents: options.subagents ?? createSubagents(),
    systemPrompt: options.systemPrompt ?? createSystemPrompt(),
    tools,
    commands,
    logger: { warn() {}, info() {}, error() {} },
    get(name) { return ctx[name] },
    /** `prepend` puts a listener in front of those that are there, as Cordis does. */
    on(event, handler, options) {
      const list = listeners.get(event) ?? []
      if (options === true || options?.prepend === true) list.unshift(handler)
      else list.push(handler)
      listeners.set(event, list)
      return () => { list.splice(list.indexOf(handler), 1) }
    },
    /** DSH's serial mode: in order, awaited; a throw or a value ends the event. */
    async serial(event, payload) {
      for (const handler of [...(listeners.get(event) ?? [])]) {
        const value = await handler(payload)
        if (value !== undefined && value !== null) return value
      }
      return undefined
    },
    /** DSH's waterfall mode: each listener wraps the rest of the chain. */
    waterfall(event, args, last) {
      const handlers = [...listeners.get(event) ?? []]
      const next = (index) => async () => (index < handlers.length ? handlers[index](...args, next(index + 1)) : last)
      return next(0)()
    },
    emit(event, ...args) {
      for (const handler of listeners.get(event) ?? []) handler(...args)
    },
    listeners,
  }
  ctx.subagents?.bind?.(ctx)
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
