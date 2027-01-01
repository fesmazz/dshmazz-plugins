/**
 * Restore of confirmed linked sessions as DSH teammates (C10; linked-sessions.md
 * 5.3 to 5.5, session-import.md 4.5 items 4 and 5; threat model T-38, T-48, T-56,
 * AC-43, AC-49).
 *
 * `restoreLinked` starts one continuable subagent for each entry of a confirmed
 * list. An entry fixes the transcript, its fingerprint and the directory, so no
 * link is resolved again here. The history of a child is quoted data like that of
 * the root: nothing of it runs, and nothing in it chooses a model, a preset or a tool.
 *
 * DSH gives each new subagent a first message and a turn. A restored child must
 * wait instead, so `createTeammates` has an `agent/pre-step` listener that takes
 * this message out of the step. DSH then ends the turn without a call of the model.
 *
 * DSH before 0.3 asks the provider for the history of a child and starts it with that.
 * Later ones start every child empty, so its history is added to the stored log after
 * the first turn, while no agent of it lives. DSH reads the log when the child gets work.
 */

import { registerCodes } from './codes.js'
import { noticeTextOf, readMarker } from './continuation.js'
import { cleanWarnings } from './display.js'
import { LOCAL_ID_PATTERN } from './format.js'
import { readCharge } from './gate.js'
import { buildSeed, storedMarker } from './import.js'
import { mapCwd } from './instructions.js'
import { ledgerEntryOf } from './ledger.js'
import { err, isErr, ok } from './result.js'
import { areSidecarsAsSeen, readTranscript, scanTranscript, wereSidecarsAsApproved } from './tree.js'

registerCodes('links-restore', {
  'already-restored': 'info',
  'child-changed': 'error',
  'child-failed': 'error',
  'child-not-idle': 'warning',
  'not-on-list': 'error',
})

const PROVIDER = 'claude-import'
const LABEL = 'Restored linked session'
/** How long a new child may take to end its first, empty turn and to close. */
const CLOSE_TIMEOUT_MS = 30_000
const CLOSE_POLL_MS = 20
const labelOf = (localId) => `${LABEL} ${localId}`
/** What a child is told in the case that DSH does not ask our listener. */
const STANDBY_TEXT = 'Continue standing by; wait for instructions.'

const aborted = () => err('aborted', 'The request was cancelled.')
const changed = () => err('child-changed', 'The transcript is not the one that was confirmed. Preview the original session again and confirm it with `reimport`, then restore it in the new Session.')
/** The list of the import does not hold the files beside a transcript, so a second restore takes them as they are. */
const changedBeside = () => err('child-changed', 'A file beside the transcript of the linked session, such as that of its title, changed while it was read. Restore it again.')
/** The user was asked about this linked session alone and just now, so the question is what has to be repeated. */
export const stale = () => err('stale-preview', 'A transcript, a file beside it, the project rules or the model changed after you were asked, so nothing was restored. Restore it again; the question then shows it as it is now.')
const noHistory = () => failed('The linked session was started, but its history could not be added, so the teammate is empty. Preview the original session again and confirm it with `reimport`, then restore it in the new Session.')
const unconfirmed = () => new Error('claude-sessions: only a confirmed linked session can be restored')
const failed = (message) => err('child-failed', message)
const noTeammates = () => err('unsupported-dsh', 'DSH could not list the teammates of this Session. Nothing was restored.')
export const tooMany = () => err('too-large', 'This Session would have more restored linked sessions than links.maxChildren.')

// ---- teammates ----

/**
 * True for the row of `listDescendants` of a child that this plugin restored. A
 * diagnostic row has no label, so it may be one and counts as one.
 */
export const isRestoredRow = ({ kind, depth, label }) => depth === 1 && (kind === 'diagnostic' || (typeof label === 'string' && label.startsWith(LABEL)))

/** The name of a direct teammate. A diagnostic row has it only as its path. */
export const teammateName = ({ name, path }) => name ?? path

/** Since 0.3 DSH sends the first message as one of the parent and puts a line with its name before the text. */
const isStandby = ({ source, content }) => ['user', 'agent-message'].includes(source?.kind) && content?.some(({ text }) => text === STANDBY_TEXT) === true
/** Notices of DSH, such as that of the directory, are no work for the child. */
const isWork = (message) => ['user', 'agent-message'].includes(message.source?.kind) && !isStandby(message)

/** True for a child that DSH started through our provider. One that was forked from it has a copy of its events first. */
const isOurs = (session) => session.header.origin === 'subagent'
  && session.snapshotEvents(session.inheritedEventCount).some(({ type, data }) => type === 'subagent/descriptor' && data.provider === PROVIDER)

/**
 * The provider of restored children for `ctx.subagents` and the start of one child.
 *
 * @param {object} services
 * @param {object} services.subagents - `ctx.subagents`, looked up on each call.
 * @param {object} services.agents - `ctx.agents`, the same.
 * @param {object} services.limits - of `createChildLimits`.
 */
export function createTeammates({ subagents, agents, limits }) {
  /** Child Session id to its seed, from the start until DSH asked for it. */
  const seeds = new Map()
  /** Children whose first message is still to be taken away. */
  const waiting = new Set()

  const provider = Object.freeze({
    name: PROVIDER,
    capabilities: Object.freeze({ agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: true }),
    inheritsParentContext: false,
    continuable: true,
    /** DSH before 0.3 asks here. Any other start through this provider has no seed and fails. */
    async prepareContinuable({ sessionId, parent }) {
      const seed = seeds.get(sessionId)
      if (seed === undefined || seed.parent !== parent) throw unconfirmed()
      seed.isGiven = true
      return { seed: seed.events }
    },
  })

  /** Since 0.3 DSH asks nobody before such a start. A throw here fails it, and then there is no child. */
  async function onCreated({ agent: { session }, source }) {
    if (source === 'startup' && !seeds.has(session.id) && isOurs(session)) throw unconfirmed()
  }

  async function onPreStep({ agent, messages }, next) {
    const { id } = agent.session
    if (!waiting.has(id) || !messages.some(isStandby)) return next()
    waiting.delete(id)
    // A step without a message ends the turn and costs no model call.
    if (!messages.some(isWork)) return { kind: 'enter', messages: [] }
    const decision = await next()
    return decision?.kind === 'enter' ? { ...decision, messages: decision.messages.filter((message) => !isStandby(message)) } : decision
  }

  /** The direct children of a Session, by name. Throws when DSH cannot list them. */
  async function childrenOf(session, signal) {
    const rows = await subagents.listDescendants(session.id, signal)
    return new Map(rows.filter((row) => row.depth === 1 && typeof teammateName(row) === 'string').map((row) => [teammateName(row), row]))
  }

  /**
   * Start one child and wait until it is idle again.
   * @returns {Promise<object>} Result of `{isIdle, hasHistory}`; `isIdle` is false when
   *   the child took a turn of its own, `hasHistory` when DSH did not ask for the seed.
   */
  async function start({ childId, parent, localId, name, cwd, events, allow, signal }) {
    limits.set(childId, allow)
    const seed = { events, parent, isGiven: false }
    seeds.set(childId, seed)
    waiting.add(childId)
    let activation
    try {
      activation = await subagents.startActivation({
        provider: PROVIDER, childId, name, cwd, parent, signal,
        label: labelOf(localId),
        prompt: [{ type: 'text', text: STANDBY_TEXT }],
        // `parent` would wake the root with a notice that the child has ended.
        delivery: 'caller',
        maxDepth: subagents.resolveMaxDepth(),
      })
    } catch (error) {
      limits.forget(childId)
      waiting.delete(childId)
      return signal.aborted ? aborted() : startFailure(error)
    } finally {
      seeds.delete(childId)
    }
    if (seed.isGiven) return settle(activation, childId, signal)
    // Without its history the child is nothing, so an abort does not end this waiting.
    const settled = await settle(activation, childId, AbortSignal.timeout(CLOSE_TIMEOUT_MS))
    return isErr(settled) ? settled : ok({ ...settled.value, hasHistory: false })
  }

  /** The child exists now, so an abort only ends the waiting. */
  async function settle({ result }, childId, signal) {
    const ended = result.then(({ stopReason }) => ok({ isIdle: !waiting.has(childId) || stopReason === 'refusal', hasHistory: true }), () => failed('The linked session was restored but did not come to rest.'))
      .finally(() => waiting.delete(childId))
    const stopped = new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve(ok({ isIdle: true, hasHistory: true })), { once: true })
      if (signal.aborted) resolve(ok({ isIdle: true, hasHistory: true }))
    })
    return Promise.race([ended, stopped])
  }

  return Object.freeze({ provider, onCreated, onPreStep, childrenOf, start, limits, agentOf: (id) => agents.get(id) })
}

/** Errors of DSH become codes: their text can name paths. */
function startFailure(error) {
  if (error?.code === 'ACTIVATION_LIMIT_REACHED') return err('busy', 'Too many subagents are active. Restore the linked session again when one has ended.')
  if (error?.name === 'SubagentDepthError') return failed('The subagent depth of this DSH allows no teammate here.')
  return failed('DSH could not start the linked session.')
}

// ---- one child ----

/**
 * The transcript of an entry, when it is the one that was confirmed. It may have
 * grown, so only the bytes that were there at the confirmation are compared: the
 * recorded fingerprint covers all of a file that was smaller than the head window.
 */
export async function confirmedFile({ store }, { uuid, folderKey, bytes, head }, signal) {
  const ref = { folderKey, transcriptId: uuid }
  const stat = await store.stat(ref)
  const probed = await store.probeHeads([ref], { signal, headBytes: bytes })
  if (signal.aborted) return aborted()
  if (isErr(stat) || isErr(probed) || probed.value[0].head !== head || Math.min(stat.value.size, probed.value[0].bytes) < bytes) return changed()
  return ok({ ref, ...stat.value })
}

/**
 * Check the confirmed directory again. The user confirmed exactly this path, so it
 * is checked as their explicit choice and needs no allowed root, as at the import.
 * It comes from the notice of the plugin: neither the model nor a transcript can
 * give another one.
 */
async function confirmedCwd({ seam, config, home }, { cwd }) {
  const mapped = await mapCwd({
    userChoice: cwd, allowedRoots: config['roots.allowedCwd'], userDir: config['instructions.userClaudeDir'], storeRoot: config['store.dir'], home,
  }, seam)
  if (isErr(mapped)) return mapped
  return mapped.value.cwdLocal === cwd ? ok(cwd) : err('cwd-not-allowed', 'The confirmed directory leads to another place now.')
}

/** Check and scan one child. Its lines are not read for their text yet. */
async function openChild(services, [localId, entry], admission) {
  const file = await confirmedFile(services, entry, admission.signal)
  if (isErr(file)) return file
  const cwd = await confirmedCwd(services, entry)
  if (isErr(cwd)) return cwd
  const scanned = await scanTranscript(services, file.value.ref, admission)
  return isErr(scanned) ? scanned : ok({ localId, entry, file: file.value, scanned: scanned.value })
}

/** True when the file still starts as confirmed and was only added to since `file`. */
export async function isSameFile(services, entry, { size, mtimeMs, ctimeMs }, signal) {
  const now = await confirmedFile(services, entry, signal)
  if (isErr(now) || now.value.size < size) return false
  return now.value.size > size || (now.value.mtimeMs === mtimeMs && now.value.ctimeMs === ctimeMs)
}

/** True when no agent of the child lives, so that its log has no other writer. */
async function isClosed({ teammates }, childId) {
  const end = Date.now() + CLOSE_TIMEOUT_MS
  while (teammates.agentOf(childId) !== undefined) {
    if (Date.now() > end) return false
    await new Promise((resolve) => { setTimeout(resolve, CLOSE_POLL_MS) })
  }
  return true
}

/** The events of a seed as they follow those of a log: DSH counts events and turns through all of it. */
function following(events, log) {
  const turns = log.findLast(({ type }) => type === 'turn/start')?.data.turn ?? 0
  return events.map(({ seq, data, sourceEventSeqs, ...event }) => ({
    ...event,
    seq: seq + log.length,
    data: typeof data.turn === 'number' ? { ...data, turn: data.turn + turns } : data,
    ...(sourceEventSeqs !== undefined && { sourceEventSeqs: sourceEventSeqs.map((source) => source + log.length) }),
  }))
}

/**
 * Add the history of a child to its stored log.
 * @returns {Promise<boolean>} false when it is not there. Nothing is written when the
 *   marker would stand too late in the log to be found again.
 */
async function addHistory(services, childId, { events, stats }) {
  if (!await isClosed(services, childId)) return false
  try {
    const handle = await services.persistence.open(childId, 'write')
    try {
      const { events: log } = await handle.read()
      const added = following(events, log)
      if (readMarker(noticeTextOf([...log, ...added]))?.transcript !== stats.marker.transcript) return false
      await handle.append(added)
      await handle.flush()
      return true
    } finally {
      await handle.close()
    }
  } catch {
    return false
  }
}

/** Convert a scanned child to its seed and start it. */
async function restoreChild(services, { agent, marker, allow, approval }, { localId, entry, file, scanned }, signal) {
  const childId = services.newId()
  const seen = new Map()
  const built = await buildSeed(
    { ...services, toolInfo: { available: new Set(allow) }, readModel: (ref, options) => readTranscript(services, scanned, { ...options, sidecars: seen }) },
    { ref: file.ref, cwd: entry.cwd, rules: marker.rules, role: 'child', root: marker.transcript },
    childId, { signal, confirmed: { cwdLocal: entry.cwd } },
  )
  if (signal.aborted) return aborted()
  if (approval !== undefined && !(wereSidecarsAsApproved(seen, approval.sidecars) && await approval.isUnchanged())) return stale()
  if (!await isSameFile(services, entry, file, signal)) return changed()
  if (!await areSidecarsAsSeen(services, file.ref, seen)) return changedBeside()
  if (isErr(built)) return built
  const { seed: { events, stats }, warnings } = built.value

  const started = await services.teammates.start({ childId, parent: agent, localId, name: entry.name, cwd: entry.cwd, events, allow, signal })
  if (isErr(started)) return started
  if (!started.value.hasHistory && !await addHistory(services, childId, built.value.seed)) return noHistory()
  const late = started.value.isIdle ? [] : [{ code: 'child-not-idle', count: 1 }]
  const recorded = await services.ledger.recordContinuation(ledgerEntryOf(stats.marker, childId)).catch(() => undefined)
  if (recorded?.ok !== true) late.push({ code: 'ledger-write-failed', count: 1 })
  return ok({ session: childId, warnings: [...warnings, ...late] })
}

/**
 * The answer for a name that a teammate has already. Only the marker shows that it
 * is this child: the model can give a subagent any name. A child of an earlier run
 * of DSH gets its tool limit again.
 */
async function answerExisting({ persistence, teammates }, { marker, allow }, entry, { id }, signal) {
  const own = await storedMarker(persistence, id, signal)
  if (signal.aborted) return aborted()
  if (own?.role !== 'child' || own.transcript !== entry.uuid || own.root !== marker.transcript) {
    return failed('Another teammate has the name of this linked session.')
  }
  const { limits, agentOf } = teammates
  limits.set(id, allow)
  const live = agentOf(id)
  const isLimited = live === undefined ? allow.length > 0 && limits.isApplied(id) !== false : limits.restrict(live)
  return ok({ session: id, isLimited })
}

/**
 * The linked sessions that were restored without being on the confirmed list, in the
 * form of its entries. They are found by the label of the teammate and proven by its
 * marker, so this works after a restart of DSH and without the transcript.
 * @param {object} services - `teammates`, `persistence`.
 * @param {{agent: object, marker: object, linked: object}} request - `linked` is the confirmed list.
 * @returns {Promise<object>} Result of `{entries, count}`; `isBlocked` of an entry
 *   says that its tool limit has to be set again, `count` is the number of all
 *   restored children.
 */
export async function restoredUnlisted({ teammates, persistence }, { agent, marker, linked }, signal) {
  let rows
  try {
    rows = [...(await teammates.childrenOf(agent.session, signal)).values()].filter(isRestoredRow)
  } catch {
    return signal?.aborted ? aborted() : noTeammates()
  }
  const entries = []
  for (const row of rows) {
    const localId = localIdOf(row)
    if (localId === undefined || Object.hasOwn(linked, localId)) continue
    const own = await storedMarker(persistence, row.id, signal)
    if (signal?.aborted) return aborted()
    if (own?.role === 'child' && own.root === marker.transcript) entries.push([localId, { name: row.name, uuid: own.transcript, isBlocked: !teammates.limits.has(row.id) }])
  }
  return ok({ entries, count: rows.length })
}

/** The local id in the label of a restored child. */
function localIdOf({ label = '' }) {
  const localId = label.slice(LABEL.length + 1)
  return LOCAL_ID_PATTERN.test(localId) && label === labelOf(localId) ? localId : undefined
}

// ---- the call ----

const rowOf = (localId, { name }, status, fields = {}) => ({ localId, name, status, ...fields })
const failure = (localId, entry, { code, message }) => rowOf(localId, entry, `failed:${code}`, { message })

const NOT_LIMITED = 'Its tools could not be limited to those of this Session, so every tool call in it is refused.'

/**
 * Restore the linked sessions of a confirmed list, one after the other.
 *
 * A child that fails gets its reason and the others go on. The locks and the
 * charge of all of them are held until the last one has started.
 *
 * @param {object} services - those of the service, with `teammates`, `persistence`,
 *   `sessions`, `attachments`, `ledger` and `newId`.
 * @param {{agent: object, marker: object, entries: [string, object][], approval?: object}} request -
 *   `agent` is the root, `marker` its marker and `entries` those of `readLinked`.
 *   `approval` is for one that the user was asked about alone: `isUnchanged()` is false
 *   when a file is not as it was in the question, `sidecars` are the states of those
 *   beside the linked transcript.
 * @param {object} admission - of the gate.
 * @returns {Promise<object>} Result of `{children, warnings}`. The status of a row
 *   is `restored`, `already-restored` or `failed:<code>`.
 */
export async function restoreLinked(services, { agent, marker, entries, approval }, admission) {
  const { config, teammates } = services
  const { signal } = admission
  for (const [, { uuid }] of entries) {
    const locked = admission.lock(uuid)
    if (isErr(locked)) return locked
  }
  let existing
  try {
    existing = await teammates.childrenOf(agent.session, signal)
  } catch {
    return signal.aborted ? aborted() : noTeammates()
  }
  const fresh = entries.filter(([, { name }]) => !existing.has(name))
  const restoredBefore = [...existing.values()].filter(isRestoredRow).length
  if (fresh.length > 0 && restoredBefore + fresh.length > config['links.maxChildren']) return tooMany()

  const request = { agent, marker, allow: visibleTools(teammates, agent), approval }
  const rows = new Map()
  const warnings = []
  for (const [localId, entry] of entries) {
    if (!existing.has(entry.name)) continue
    const answer = await answerExisting(services, request, entry, existing.get(entry.name), signal)
    if (isErr(answer)) rows.set(localId, failure(localId, entry, answer))
    else rows.set(localId, limited(localId, entry, 'already-restored', answer.value))
  }

  const opened = []
  for (const child of fresh) {
    const found = await openChild(services, child, admission)
    if (signal.aborted) return aborted()
    if (!isErr(found)) opened.push(found.value)
    // The budget is that of the whole call; every other failure is one of this child.
    else if (found.code === 'busy' || found.code === 'too-large') return found
    else rows.set(child[0], failure(...child, approval !== undefined && found.code === 'child-changed' ? stale() : found))
  }
  const bytes = opened.map(({ scanned }) => scanned.selectedBytes)
  if (bytes.reduce((sum, size) => sum + size, 0) > config['links.maxTreeBytes']) return err('too-large', 'The linked sessions are larger than links.maxTreeBytes. Restore fewer of them in one call.')
  const charge = admission.reserve(bytes.reduce((sum, size) => sum + readCharge(size), 0))
  if (isErr(charge)) return charge

  for (const child of opened) {
    const { localId, entry } = child
    const done = signal.aborted ? aborted() : await restoreChild(services, request, child, signal)
    if (isErr(done)) {
      rows.set(localId, failure(localId, entry, done))
      continue
    }
    warnings.push(...done.value.warnings)
    rows.set(localId, limited(localId, entry, 'restored', { session: done.value.session, isLimited: teammates.limits.isApplied(done.value.session) === true }))
  }
  return ok({ children: entries.map(([localId]) => rows.get(localId)), warnings: cleanWarnings(warnings) })
}

const limited = (localId, entry, status, { session, isLimited }) => (isLimited
  ? rowOf(localId, entry, status, { session }) : rowOf(localId, entry, 'failed:restrict', { session, message: NOT_LIMITED }))

/** The tools of the root. Without an answer the list is empty, which blocks the children. */
function visibleTools({ limits }, agent) {
  try {
    return limits.namesFor(agent)
  } catch {
    return []
  }
}
