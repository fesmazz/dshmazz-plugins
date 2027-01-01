/**
 * Delivery of project instructions to continued Sessions (C9; session-import.md
 * 6; threat model T-26, T-54, T-55, T-58, T-62).
 *
 * An `agent/created` listener finds the marker of a Session and loads the
 * instruction pack of its header cwd into a cache per Session. A system-prompt
 * context reads that cache, and the policy listeners read it through
 * `isContinued`, `continuation` and `governedBy`.
 *
 * A Session is in one of four states:
 *
 *   unmarked    no marker; nothing is delivered and no rule applies by marker
 *   marked      valid marker and loaded pack; full delivery
 *   degraded    the marker line is damaged, or the pack is not loaded
 *   unreadable  the Session events could not be read
 *
 * The last two fail closed: no instruction text, but the Session stays governed
 * and the model gets a warning. A subagent is governed through its ancestors, and
 * one whose ancestors cannot be found is governed as unreadable.
 *
 * The listener runs for every agent of the Host. DSH awaits it before the agent
 * exists, a throw would fail the creation, and a returned value would end the
 * event for later listeners. So it never throws, never outlasts its time cap and
 * returns nothing.
 */

import { registerCodes } from './codes.js'
import { NOTICE_WINDOW, SOURCE_KIND, hasMarkerLine, markerLine, noticeTextOf, readLinked, readMarker, readSkillEntries } from './continuation.js'
import { loadPack as loadProjectPack } from './instructions.js'
import { degradedText, escapeInterpolation, instructionText, missingToolLines } from './notice-template.js'
import { isErr } from './result.js'

registerCodes('deliver', {
  'ancestor-unresolved': 'warning',
  'listener-failed': 'warning',
  'listener-timeout': 'warning',
  'marker-degraded': 'warning',
  'marker-read-canary-failed': 'warning',
})

/** Ancestors that are followed from a subagent to the Session that governs it. */
const MAX_ANCESTORS = 8
const CONTEXT_NAME = 'claude-sessions:continuation'
const NO_RULES = Object.freeze({ deny: Object.freeze([]), ask: Object.freeze([]) })

/**
 * What the cache holds for one Session. It is replaced, never changed, so a
 * reader can keep it for the length of a call. State of a whole tree is keyed by
 * `rootIdOf`, never by `session`: that object changes when a Session is resumed.
 *
 * @typedef {object} Continuation
 * @property {'unmarked'|'marked'|'degraded'|'unreadable'} state
 * @property {object} session - the live DSH Session, or a stand-in with `id` and
 *   `header` for an ancestor that was read from the store. On an entry that joins
 *   several it is that of the first of `sources`.
 * @property {object|undefined} marker - undefined when it is damaged or unreadable.
 * @property {string} text - the provider text, without the lines on missing tools.
 * @property {{deny: object[], ask: object[]}} rules - for `matchPermissions`.
 *   They are here also when the marker switches them off (`marker.rules`).
 * @property {object} linked - the confirmed child list by `local_<id>`.
 * @property {string|undefined} cwdLocal - with `projectRoot` set once a pack was loaded.
 * @property {string|undefined} projectRoot
 * @property {{code: string, count: number}[]} warnings
 * @property {Continuation[]|undefined} sources - only on an entry of `governedBy`
 *   that joins several: the joined entries, the root's first, in the order of
 *   `rules`. A path rule is anchored in the `cwdLocal` and `projectRoot` of the
 *   entry it comes from.
 */

/**
 * The cache: Session to `{ session, entry, notice, pack, parent, host, ... }`. A
 * node links to the node of its parent Session, so a subagent stays governed when
 * the parent is no longer live. `host` holds what `governedBy` needs of DSH.
 */
const nodes = new WeakMap()

// ---- reading the marker ----

function newEntry(session, fields) {
  return Object.freeze({
    text: '', marker: undefined, rules: NO_RULES, linked: Object.freeze({}), cwdLocal: undefined, projectRoot: undefined, warnings: Object.freeze([]), session, ...fields,
  })
}

const hasRules = ({ rules }) => rules.deny.length + rules.ask.length > 0

const degradedFields = (state, rules) => ({
  state, rules, text: degradedText({ state, hasRules: hasRules({ rules }) }), warnings: [{ code: 'marker-degraded', count: 1 }],
})

const isCount = (value) => Number.isSafeInteger(value) && value >= 0

/** Events of its own that a restored child gets before its first turn. */
const OWN_WINDOW = 16
/** The change of a directory in the log of DSH 0.2, and since 0.3. */
const DIRECTORY_EVENTS = new Set(['working-directory/change', 'workspace-root/change'])

/**
 * The directory that was confirmed for a Session. DSH gives a subagent the header
 * directory of its parent. That of a restored child is the change that DSH writes
 * to its log at the start, after the seed if DSH had it, and before any turn; a change that the
 * child makes later is none.
 */
function confirmedCwd({ session, entry: { marker }, own }) {
  const { header } = session
  if (marker?.role !== 'child' || header.origin !== 'subagent') return header.cwd
  const from = session.inheritedEventCount ?? 0
  const events = own ?? (isCount(from) ? session.snapshotEvents(from, from + OWN_WINDOW) : [])
  const firstTurn = events.findIndex(({ type }) => type === 'turn/start')
  const change = events.slice(0, firstTurn < 0 ? undefined : firstTurn).find(({ type }) => DIRECTORY_EVENTS.has(type))
  return change?.data.cwd ?? header.cwd
}

/** The state of a Session from its first events; throws when they cannot be read. */
function readNotice(session) {
  const events = session.snapshotEvents(0, NOTICE_WINDOW)
  if (!Array.isArray(events)) throw new TypeError('the Session gave no list of events')
  const notice = noticeTextOf(events)
  const marker = readMarker(notice)
  return { notice, marker, isMarked: marker !== undefined || hasMarkerLine(notice) }
}

/** Read the marker into the node. A marked Session is degraded until its pack is there. */
function inspect(node) {
  const { session } = node
  const { rules, cwdLocal, projectRoot, marker: known } = node.entry ?? newEntry(session)
  try {
    const { notice, marker, isMarked } = readNotice(session)
    node.notice = notice
    if (!isMarked) node.entry = newEntry(session, { state: 'unmarked' })
    else node.entry = newEntry(session, { ...degradedFields('degraded', rules), marker, cwdLocal, projectRoot })
  } catch {
    node.entry = newEntry(session, { ...degradedFields('unreadable', rules), marker: known, cwdLocal, projectRoot })
  }
  return node
}

/** The node of a Session, read now when the listener has not seen it. */
function nodeOf(session) {
  if (session === null || typeof session !== 'object') return undefined
  if (!nodes.has(session)) nodes.set(session, inspect({ session }))
  return nodes.get(session)
}

/** Count a code once for a node: prompts and tool calls would repeat it. */
function countOnce(node, code) {
  node.counted ??= new Set()
  if (node.host === undefined || node.counted.has(code)) return
  node.counted.add(code)
  node.host.count(code)
}

// ---- ancestors ----

const isSubagent = ({ session }) => session.header?.origin === 'subagent'

/**
 * The node of the parent Session. The parent can close and come back as another
 * object, so the live one is looked up on each call; a known parent stays when
 * there is none, or when the live one could not load the rules the known one has.
 */
function parentOf(node) {
  const id = node.session.header?.parentSession
  if (typeof id !== 'string') return undefined
  try {
    const live = nodeOf(node.host?.sessions?.get(id))
    if (live === undefined) return node.parent
    live.host = node.host
    if (node.parent === undefined || live.entry.state === 'marked' || !hasRules(node.parent.entry)) node.parent = live
  } catch {
    countOnce(node, 'listener-failed')
  }
  return node.parent
}

/** The root that DSH's subagent service names as the owner of a live subagent. */
function ownerOf(agent, host) {
  try {
    const root = host?.subagents?.rootOf(agent)
    return root === agent ? undefined : nodeOf(root?.session)
  } catch {
    // DSH throws while the agent has no owner yet; the next call asks again.
    return undefined
  }
}

/**
 * The node of an agent and its ancestors, the nearest first.
 * `isLost` when a subagent stands at the end, so its parent is not known.
 * `hasGap` when a Session between two of them, or the end, may be missing. Below a
 * root that was never imported nothing of this plugin can be missing.
 */
function lineageOf(agent) {
  const chain = []
  let node = nodeOf(agent?.session)
  while (node !== undefined && chain.length <= MAX_ANCESTORS) {
    chain.push(node)
    // An ordinary fork of a continued Session has its own copy of the marker and leads its own tree.
    if (node.entry.marker !== undefined && !isSubagent(node)) return { chain, isLost: false, hasGap: false }
    node = parentOf(node)
  }
  const last = chain.at(-1)
  if (last === undefined || !isSubagent(last)) return { chain, isLost: false, hasGap: false }
  last.owner ??= ownerOf(agent, chain[0].host)
  if (last.owner === undefined) return { chain, isLost: node === undefined, hasGap: true }
  const hasGap = last.owner.entry.state !== 'unmarked' && last.session.header.parentSession !== last.owner.session.id
  return { chain: chain.includes(last.owner) ? chain : [...chain, last.owner], isLost: false, hasGap }
}

// ---- accessors ----

/** True unless the user switched the rules of this Session off at its import. */
const isOn = ({ entry }) => entry.marker?.rules !== 'off'

/** True when the rules of this Session are known and on. */
const isProtecting = (node) => isOn(node) && (node.entry.state === 'marked' || hasRules(node.entry))

/**
 * True for a subagent that was forked from a continued Session: it starts with a
 * copy of the events, marker included, and belongs to the original.
 */
function isCopy({ session, entry, parent }) {
  if (entry.marker === undefined || session.header?.origin !== 'subagent') return false
  return entry.marker.role === 'root' || parent?.entry.marker?.transcript === entry.marker.transcript
}

/**
 * The marker of a continued Session, or undefined. Its pack may be missing; ask
 * `continuation` for the state.
 * @param {object} agent - a live DSH agent.
 */
export function isContinued(agent) {
  return nodeOf(agent?.session)?.entry.marker
}

/**
 * The cache entry of the agent's own Session.
 * @param {object} agent - a live DSH agent.
 * @returns {Continuation|undefined} undefined for an unmarked Session.
 */
export function continuation(agent) {
  const entry = nodeOf(agent?.session)?.entry
  return entry === undefined || entry.state === 'unmarked' ? undefined : entry
}

/** One entry with the rules of several nodes, the farthest ancestor first. */
function joined(nodes) {
  const [nearest] = nodes
  const top = nodes.at(-1)
  const sources = nodes.map(({ entry }) => entry).reverse()
  if (nearest.joined === undefined || nearest.joined.sources.some((entry, i) => entry !== sources[i]) || nearest.joined.sources.length !== sources.length) {
    nearest.joined = newEntry(top.session, {
      ...nearest.entry, session: top.session,
      state: sources.find(({ state }) => state !== 'marked')?.state ?? 'marked',
      rules: Object.freeze({ deny: Object.freeze(sources.flatMap(({ rules }) => rules.deny)), ask: Object.freeze(sources.flatMap(({ rules }) => rules.ask)) }),
      warnings: Object.freeze(sources.flatMap(({ warnings }) => warnings)),
      sources: Object.freeze(sources),
    })
  }
  return nearest.joined
}

/** The entry that a known chain gives, or undefined when no Session in it is continued. */
function entryOfChain(chain) {
  const continued = chain.filter(({ entry }) => entry.state !== 'unmarked')
  const originals = continued.filter((node) => !isCopy(node))
  const protecting = originals.filter(isProtecting)
  if (protecting.length > 1) return joined(protecting)
  const governing = protecting[0] ?? continued.find(isProtecting) ?? originals.find(isOn) ?? originals[0] ?? continued[0]
  return governing?.entry
}

/**
 * The entry of a subagent whose root is not known: it may have rules that nobody
 * can read, so the Session is governed. Rules that are known stay; a marker that
 * switches rules off says nothing about the root and is left out.
 */
function lostEntry(node, known) {
  countOnce(node, 'ancestor-unresolved')
  if (node.lost?.known !== known || node.lost === undefined) {
    const kept = known?.marker?.rules === 'off' ? undefined : known
    const entry = newEntry(node.session, {
      ...kept, ...degradedFields('unreadable', kept?.rules ?? NO_RULES), warnings: Object.freeze([{ code: 'ancestor-unresolved', count: 1 }]),
    })
    node.lost = { known, entry }
  }
  return node.lost.entry
}

/**
 * The cache entry whose rules and gates apply to an agent: that of its own
 * Session, or of its continued ancestors within 8 steps. A subagent forked from a
 * continued Session gets the entry of the original, so counters are shared.
 *
 * A restored child has rules of its own and those of the root: the entry then
 * joins them, the root's first. A Session whose marker switches its rules off
 * adds none and takes none away. An ancestor with rules wins over a Session
 * without any; when there is none, the nearest degraded or unreadable one governs.
 *
 * A parent that is not live is looked up again on each call. When the parent of a
 * subagent stays unknown, the entry is `unreadable` and `ancestor-unresolved` is
 * counted.
 *
 * @param {object} agent - a live DSH agent.
 * @returns {Continuation|undefined} undefined when nothing governs the agent. The
 *   same object is returned until something in it changes.
 */
export function governedBy(agent) {
  const { chain, isLost } = lineageOf(agent)
  const entry = entryOfChain(chain)
  return isLost ? lostEntry(chain[0], entry) : entry
}

/**
 * The id of the Session at the top of the agent's subagent tree: the key of a
 * counter that a Session shares with its subagents and restored children. It is
 * the same for each of them, whichever Sessions are live and whether their rules
 * are on, and it survives a resume. An ordinary fork leads its own tree.
 *
 * @param {object} agent - a live DSH agent.
 * @returns {string|undefined} while the top is not known, the id of the farthest
 *   Session that is known to exist; undefined without a Session.
 */
export function rootIdOf(agent) {
  const { chain } = lineageOf(agent)
  const top = chain.find((node) => !isSubagent(node))
  if (top !== undefined) return top.session.id
  const last = chain.at(-1)?.session
  return last?.header.parentSession ?? last?.id
}

/**
 * The Session of an agent and those it comes from, the nearest first, up to the
 * one that leads the tree or the last one that is known.
 * @param {object} agent - a live DSH agent.
 * @returns {{session: object, marker: object|undefined, isUncertain: boolean}[]}
 *   `isUncertain` when a Session is missing in the chain, or when this subagent has a
 *   marker that cannot be read: a restored child may then be there unseen.
 */
export function ancestryOf(agent) {
  const { chain, hasGap } = lineageOf(agent)
  return chain.map((node) => {
    const { session, entry: { marker, state } } = node
    return { session, marker, isUncertain: hasGap || (isSubagent(node) && marker === undefined && state !== 'unmarked') }
  })
}

/**
 * Read the marker and the pack of the agent's Session again (command `refresh`).
 * @param {object} agent - a live DSH agent.
 * @returns {Promise<Continuation|undefined>} as `continuation`; `degraded` when the
 *   pack could not be loaded within `delivery.loadTimeoutMs`.
 */
export async function refreshContinuation(agent) {
  await nodeOf(agent?.session)?.reload?.()
  return continuation(agent)
}

// ---- loading ----

/** True when `work` ends before the signal aborts. `work` must not reject. */
function endsBefore(work, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false)
    signal.addEventListener('abort', () => resolve(false), { once: true })
    void work.then(() => resolve(true))
  })
}

function createLoader(services, count) {
  const { config, seam, home, tools, persistence, exposeSkills, linkText = () => '', loadPack = loadProjectPack, deadline = (ms) => AbortSignal.timeout(ms) } = services
  /** The running reads of stored parents by Session id, for siblings that are created together. */
  const parentReads = new Map()
  const limits = { maxBytes: config['delivery.maxBytes'], maxToolLines: config['toolMap.noticeMaxLines'] }

  const degrade = (node) => {
    node.pack = undefined
    node.entry = newEntry(node.session, { ...node.entry, ...degradedFields('degraded', node.entry.rules) })
  }

  const accept = (node, pack) => {
    const { permissions, cwdLocal, projectRoot, warnings } = pack
    node.entry = newEntry(node.session, {
      ...node.entry, state: 'marked', cwdLocal, projectRoot, warnings,
      rules: Object.freeze({ deny: permissions.deny, ask: permissions.ask }), text: instructionText(pack, limits),
    })
    node.pack = pack
    node.rendered = undefined
  }

  /** Load the pack of the header cwd. A result that a newer load overtook is dropped. */
  async function loadInto(node) {
    const ticket = node.loading = Symbol('load')
    const isCurrent = () => node.loading === ticket
    node.entry = newEntry(node.session, { ...node.entry, linked: readLinked(node.notice, { maxChildren: config['links.maxChildren'] }) })
    try {
      // The directory was confirmed by the user; it is used as it stands and never mapped again.
      const pack = await loadPack({ cwdLocal: confirmedCwd(node), config, home }, seam)
      if (!isCurrent()) return
      if (isErr(pack)) {
        count('listener-failed', pack.code)
        degrade(node)
      } else accept(node, pack.value)
    } catch {
      if (!isCurrent()) return
      count('listener-failed')
      degrade(node)
    }
    node.loading = undefined
  }

  /**
   * Offer the previewed skills to the agents that wait for them, once for each:
   * DSH keeps the first of a name. After a failed load they wait for the next one.
   */
  async function expose(node) {
    if (node.entry.state !== 'marked' || config['skills.expose'] !== 'imported') return
    const agents = node.waiting ?? []
    node.waiting = undefined
    for (const agent of agents) {
      try {
        const exposed = await exposeSkills(agent, readSkillEntries(node.notice), confirmedCwd(node))
        if (isErr(exposed)) count(exposed.code)
        const added = isErr(exposed) ? [{ code: exposed.code, count: 1 }] : exposed.value.warnings
        if (added.length > 0) node.entry = newEntry(node.session, { ...node.entry, warnings: [...node.entry.warnings, ...added] })
      } catch {
        count('listener-failed')
      }
    }
  }

  /** True when `work` ends within the time cap and before the signal aborts. */
  async function isInTime(work, signal) {
    const limit = deadline(config['delivery.loadTimeoutMs'])
    if (await endsBefore(work, signal === undefined ? limit : AbortSignal.any([signal, limit]))) return true
    if (limit.aborted) count('listener-timeout')
    return false
  }

  /**
   * Load within the time cap. After it the load goes on alone and fills the cache
   * when it ends; until then the Session is degraded.
   */
  async function load(node, { signal } = {}) {
    const isLoaded = await isInTime(loadInto(node).then(() => expose(node)), signal)
    if (!isLoaded && node.loading !== undefined) degrade(node)
  }

  /** The node of a stored Session as DSH wrote it, with its pack. */
  async function readStored(id, signal) {
    const handle = await persistence.open(id, 'read', { signal })
    let stored
    try {
      const { events } = await handle.read(0, NOTICE_WINDOW, { signal })
      stored = nodeOf({ id, header: handle.header, snapshotEvents: () => events })
      if (stored.entry.marker?.role === 'child' && handle.inheritedEventCount > 0) stored.own = (await handle.read(handle.inheritedEventCount, OWN_WINDOW, { signal })).events
    } finally {
      await handle.close()
    }
    if (stored.entry.marker !== undefined) await loadInto(stored)
    return stored
  }

  /**
   * `readStored`, shared by all who ask while it runs. It is cancelled when each of
   * them was: one cancelled agent must not cost its siblings their rules.
   */
  async function sharedRead(id, signal) {
    signal?.throwIfAborted()
    let read = parentReads.get(id)
    if (read === undefined) {
      const controller = new AbortController()
      read = { controller, waiting: 0, result: readStored(id, controller.signal) }
      parentReads.set(id, read)
    }
    const forget = () => { if (parentReads.get(id) === read) parentReads.delete(id) }
    const leave = () => {
      if (--read.waiting > 0) return
      forget()
      read.controller.abort()
    }
    read.waiting++
    signal?.addEventListener('abort', leave, { once: true })
    try {
      return await read.result
    } finally {
      signal?.removeEventListener('abort', leave)
      forget()
    }
  }

  /** The parent of a subagent from the store. */
  async function storedParent(node, signal) {
    const id = node.session.header.parentSession
    if (typeof id !== 'string' || persistence === undefined) return undefined
    try {
      return await sharedRead(id, signal)
    } catch {
      if (!signal?.aborted) countOnce(node, 'ancestor-unresolved')
      return undefined
    }
  }

  /**
   * Link the ancestors above `node`, whose parent is not live, through the store.
   * `signal` is that of the agent's creation. The time cap does not end the read:
   * rules that come late still count.
   */
  async function linkStored(node, signal) {
    let current = node
    for (let step = 0; step < MAX_ANCESTORS && current !== undefined; step++) {
      let parent = parentOf(current)
      if (parent === undefined && isSubagent(current)) {
        parent = await storedParent(current, signal)
        if (parent === undefined) return
        parent.host = current.host
        current.parent = parent
      }
      current = parent
    }
  }

  /**
   * Link a node to its ancestors, so that it stays governed when they close. DSH
   * can create a subagent while its parent is only stored.
   */
  async function link(node, { signal } = {}) {
    let last = node
    for (let step = 0; step < MAX_ANCESTORS; step++) last = parentOf(last) ?? last
    if (!isSubagent(last) || parentOf(last) !== undefined) return
    // The next agent tries again and does not wait for a read that hangs.
    if (!await isInTime(linkStored(last, signal), signal) && !signal?.aborted) parentReads.clear()
  }

  /**
   * The text for one prompt. Tools can come and go and linked sessions are restored
   * later, so their lines are not cached with the pack. When DSH cannot say which
   * tools there are, the lines are missing.
   */
  function textFor(node, agent) {
    if (node.entry.state !== 'marked' || node.pack === undefined) return node.entry.text
    try {
      const toolLines = typeof tools?.get === 'function' ? missingToolLines((name) => tools.get(name, agent) !== undefined) : []
      const links = linkText(node.session.id, node.entry.linked)
      const key = [...toolLines, links].join('\n')
      if (node.rendered?.key !== key) node.rendered = { key, text: instructionText(node.pack, { ...limits, toolLines, links }) }
      return node.rendered.text
    } catch {
      countOnce(node, 'listener-failed')
      return node.entry.text
    }
  }

  return { load, link, textFor }
}

// ---- registration ----

/**
 * Read a synthetic Session of this DSH through the same functions, so that a
 * changed accessor is seen at the start and not as a missing rule. Nothing is stored.
 */
function canReadMarker(sessions) {
  const transcript = [8, 4, 4, 4, 12].map((length) => '0'.repeat(length)).join('-')
  const line = markerLine({
    v: 1, transcript, importedAtMs: 0, schema: '1.0', mode: 'whole', entries: 0, dropped: 0, bytes: 0, stable: true, rules: 'on', role: 'root', root: null,
  })
  const data = { id: 'claude-sessions-canary-notice', role: 'user', content: [{ type: 'text', text: `Canary.\n${line}` }], source: { kind: SOURCE_KIND, form: 'notice', summary: 'canary' } }
  try {
    const session = sessions.prepare('claude-sessions-canary', {
      seed: [{ type: 'user/message', seq: 0, time: 0, data, surfaceOp: 'append' }], meta: { cwd: '/', createdAt: 0 },
    })
    return readNotice(session).marker !== undefined && session.header.cwd === '/'
  } catch {
    return false
  }
}

/**
 * Register the `agent/created` listener and the system-prompt context. Call it
 * once in `apply`, before anything that other listeners could delay.
 *
 * @param {object} ctx - the Cordis context: `on`, `systemPrompt`, `logger`.
 * @param {object} services
 * @param {Record<string, unknown>} services.config - the normalized configuration.
 * @param {object} services.seam - the read seam.
 * @param {object} services.sessions - `ctx.sessions`: the live parents of
 *   subagents, and `prepare` for the check at the start.
 * @param {object} [services.persistence] - `ctx.sessionPersistence`: ancestors that are not live.
 * @param {object} [services.subagents] - `ctx.subagents`: `rootOf` names the root
 *   of a subagent when neither gives its parent.
 * @param {object} [services.tools] - `ctx.tools`, for the lines on missing tools.
 * @param {object} [services.agents] - `ctx.agents`; agents that exist already are
 *   handled too, as after a reload of the plugin.
 * @param {(sessionId: string, linked: object) => string} [services.linkText] - the
 *   lines on the linked sessions, `textFor` of `createLinkBoard`.
 * @param {string} [services.home]
 * @param {Function} [services.loadPack] - default `loadPack` of instructions.js.
 * @param {Function} services.exposeSkills - that of `createSkillExposure`.
 * @param {(code: string) => void} [services.count] - receives each diagnostic code.
 * @param {(ms: number) => AbortSignal} [services.deadline]
 * @param {boolean} [services.hasInterpolationSwitch] - false for a DSH whose
 *   contexts ignore `interpolate`; the text is then escaped.
 * @returns {() => void} removes both.
 */
export function registerDelivery(ctx, services) {
  const { config, sessions, subagents, agents, hasInterpolationSwitch = true } = services
  /** Count and log a code; `cause` is the code of a typed failure. */
  const count = (code, cause) => {
    services.count?.(code)
    ctx.logger?.warn?.(`claude-sessions: ${code}${cause === undefined ? '' : ` (${cause})`}`)
  }
  const { load, link, textFor } = createLoader(services, count)
  const host = Object.freeze({ sessions, subagents, count })

  async function start({ agent, signal }) {
    const { session } = agent
    const node = nodes.has(session) ? inspect(nodes.get(session)) : nodeOf(session)
    node.host = host
    node.reload = async () => {
      // The events do not change, so a marker that was read once stays; the old text holds until the new one is there.
      if (node.entry.marker === undefined) inspect(node)
      await Promise.all([node.entry.marker === undefined ? undefined : load(node), link(node)])
    }
    if (node.entry.marker !== undefined) {
      node.waiting = [...node.waiting ?? [], agent]
      await Promise.all([load(node, { signal }), link(node, { signal })])
      return
    }
    if (node.entry.state !== 'unmarked') count(node.entry.state === 'unreadable' ? 'listener-failed' : 'marker-degraded')
    await link(node, { signal })
  }

  const onCreated = async (payload) => {
    try {
      await start(payload)
    } catch {
      count('listener-failed')
    }
    return undefined
  }

  const contextText = (assemble) => {
    try {
      const node = nodeOf(assemble?.agent?.session)
      const text = node === undefined || node.entry.state === 'unmarked' ? '' : textFor(node, assemble.agent)
      return hasInterpolationSwitch ? text : escapeInterpolation(text)
    } catch {
      return ''
    }
  }

  if (!canReadMarker(sessions)) count('marker-read-canary-failed')
  const disposers = [ctx.on('agent/created', onCreated)]
  if (config['delivery.mode'] === 'provider') {
    // Not interpolated: project text with `{{x}}` would otherwise stop every step.
    try {
      disposers.push(ctx.systemPrompt.context({
        name: CONTEXT_NAME, order: config['delivery.order'], required: true, interpolate: false, text: contextText,
      }))
    } catch {
      // The rules still apply; only the text is missing.
      count('unsupported-dsh')
    }
  }
  for (const agent of agents?.list() ?? []) void onCreated({ agent })
  return () => disposers.forEach((dispose) => dispose?.())
}
