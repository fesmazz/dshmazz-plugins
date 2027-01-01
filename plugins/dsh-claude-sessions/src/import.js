/**
 * The import: write one transcript as a stored DSH Session (C6;
 * session-import.md 4, 7 and 8; threat model TB6, T-35, AC-30).
 *
 * `importSession` runs inside the gate of the service, which holds the lock, the
 * memory reservation and the abort listener; it is never called from elsewhere.
 * The order of the steps is the protection:
 *
 *     1. find a free Session id in the whole store, or the earlier import
 *     2. read the model, decide the working directory, load the project pack
 *     3. store the images, build the seed, check its size and its rules
 *     4. let DSH validate the seed on a Session that is not stored
 *     5. look at the transcripts once more, then create, append, flush, close
 *                                                        the first Session write
 *     6. warm the cache, attach to the Workspace, record the continuation
 *
 * A failure before step 5 leaves no Session. An existing Session is never opened
 * for writing, no directory is created and nothing starts an agent. Errors of
 * DSH become codes: their text can name paths, so it is dropped.
 */

import { Buffer } from 'node:buffer'
import { registerCodes } from './codes.js'
import { MAX_IMPORTS, NOTICE_WINDOW, noticeTextOf, readMarker, sessionIdFor } from './continuation.js'
import { checkImage } from './image-check.js'
import { loadPack as loadProjectPack, mapCwd } from './instructions.js'
import { ledgerEntryOf } from './ledger.js'
import { validateModel } from './model.js'
import { err, isErr, ok } from './result.js'
import { SESSION_FORMAT_VERSION, keptImages, toSeedWithBreaks, validateSeed } from './seed.js'
import { giveWay } from './steps.js'
import { utf8ByteLength } from './text.js'

// `aborted` belongs to the reader and `ledger-write-failed` to the ledger.
registerCodes('import', {
  'invalid-transcript-id': 'error',
  'id-collision': 'error',
  'stale-preview': 'error',
  'too-large': 'error',
  'unsupported-dsh': 'error',
  'persist-failed': 'error',
  'attach-failed': 'error',
  'projection-warm-failed': 'warning',
  'unstable-source': 'warning',
  'interrupted-tail': 'warning',
})

const MAX_DATE_MS = 8.64e15

const aborted = () => err('aborted', 'The import was cancelled. No Session was written.')
const invalid = (rule, message) => ({ ...err('invalid-input', message), rule })
const withSession = (error, sessionId) => ({ ...error, sessionId })

/** True for the error DSH throws when it saw the signal before it started. */
const isAbort = (error, signal) => signal?.aborted === true && (error === signal.reason || error?.name === 'AbortError')

// ---- continuation record ----

/** The UTC day of a time, or `unknown`: a marker may hold any integer. */
const dayOf = (ms) => (Number.isSafeInteger(ms) && ms >= 0 && ms <= MAX_DATE_MS ? new Date(ms).toISOString().slice(0, 10) : 'unknown')

/**
 * The text a user may paste into a note about this continuation (8.1). It holds
 * ids and counts only and is stored nowhere.
 * @param {object} marker - the marker of the Session.
 * @param {string} sessionId
 * @param {number|null} [lastAtMs] - last activity of the transcript, if known.
 */
export function continuationText(marker, sessionId, lastAtMs = null) {
  return `Continued Claude Code session ${marker.transcript.slice(0, 8)} in DSH Session ${sessionId} on ${dayOf(marker.importedAtMs)}. ` +
    `Transcript ${marker.bytes} bytes, last activity ${dayOf(lastAtMs)}; ${marker.entries} entries imported (${marker.mode}); ` +
    `${marker.dropped} dropped; transcript ${marker.stable ? 'stable' : 'still changing when read'}.`
}

// ---- step 1: the Session id ----

/**
 * The id to write, or the Session of an earlier import. DSH answers `stat` for
 * its whole store, and a duplicate id would break every later listing there.
 */
async function findTarget({ persistence }, { ref, reimport }, signal) {
  const first = sessionIdFor(ref?.transcriptId)
  if (first === undefined) return err('invalid-transcript-id', 'The transcript id is not a lower-case uuid. Pick the transcript from the list.')
  try {
    for (let n = 1; n <= (reimport === true ? MAX_IMPORTS : 1); n++) {
      const sessionId = sessionIdFor(ref.transcriptId, n)
      const existing = await persistence.stat(sessionId, { signal })
      if (existing === undefined) return ok({ sessionId })
      if (reimport !== true) return ok({ sessionId, existing })
    }
  } catch (error) {
    if (isAbort(error, signal)) return aborted()
    if (error?.name === 'SessionFormatUnsupportedError') return unsupported()
    return err('persist-failed', 'The Session store could not be read. No Session was written.')
  }
  return err('id-collision', `This transcript was already imported ${MAX_IMPORTS} times. Delete an old import first.`)
}

const unsupported = () => err('unsupported-dsh', 'This DSH version lacks a service or uses another Session format. Update the plugin.')

// ---- an earlier import ----

/** The marker of a stored Session, or undefined when it cannot be read back. */
export async function storedMarker(persistence, sessionId, signal) {
  try {
    const handle = await persistence.open(sessionId, 'read', { signal })
    try {
      const { events } = await handle.read(0, NOTICE_WINDOW, { signal })
      return readMarker(noticeTextOf(events))
    } finally {
      await handle.close()
    }
  } catch {
    return undefined
  }
}

/**
 * The folder of a Workspace. Since DSH 0.4 a Workspace has an environment with a
 * main directory and no path of its own. When neither can be read, its title
 * still tells the user which one it is.
 */
function pathOf(workspaces, { path, defaultEnvironmentId, title }) {
  if (path !== undefined) return path
  try {
    return workspaces.environments.mainDirectory(defaultEnvironmentId)
  } catch {
    return title
  }
}

/** The folder of the Workspace that lists the Session as a member, or null. */
function placeOf(workspaces, sessionId) {
  try {
    const workspace = workspaces.list().find(({ sessionIds }) => sessionIds.includes(sessionId))
    return workspace === undefined ? null : pathOf(workspaces, workspace)
  } catch {
    return null
  }
}

/**
 * Answer for a transcript that has a Session. It changes nothing: a Session that is
 * in no Workspace may have been taken out by the user, and nobody was asked here.
 */
async function answerExisting({ persistence, workspaces }, transcriptId, sessionId, signal) {
  const marker = await storedMarker(persistence, sessionId, signal)
  if (signal?.aborted) return aborted()
  const verified = marker?.transcript === transcriptId && marker.role === 'root'
  return ok({
    sessionId,
    workspacePath: placeOf(workspaces, sessionId),
    title: null,
    counts: verified ? { entries: marker.entries, dropped: marker.dropped } : {},
    warnings: [],
    continuation: verified ? continuationText(marker, sessionId) : '',
    alreadyImported: true,
    verified,
  })
}

// ---- steps 2 to 4: nothing of a Session is written ----

/** Read the model and check it again. Errors of a model may quote ids of the
 * transcript, so they get a fixed text. */
async function readValidModel({ readModel }, ref, signal) {
  const read = await readModel(ref, { signal })
  if (signal?.aborted) return aborted()
  const checked = isErr(read) ? read : validateModel(read.value)
  if (isErr(checked)) {
    return checked.code.startsWith('model-') ? err(checked.code, 'The transcript did not give a valid session model.') : checked
  }
  if (read.value.source.transcriptId !== ref.transcriptId) return invalid('transcript', 'The model belongs to another transcript.')
  return read
}

/** Decide the working directory. It must still be the one the user confirmed. */
async function decideCwd({ seam, config, home }, { cwd }, { cwdRecorded, cwdRelocated }, confirmed) {
  const mapped = await mapCwd({
    recorded: cwdRecorded,
    relocated: cwdRelocated,
    pathMap: config['instructions.pathMap'],
    allowedRoots: config['roots.allowedCwd'],
    userChoice: cwd,
    fallbackCwd: config['instructions.fallbackCwd'],
    userDir: config['instructions.userClaudeDir'],
    storeRoot: config['store.dir'],
    home,
  }, seam)
  if (isErr(mapped)) return mapped
  if (confirmed !== undefined && confirmed !== mapped.value.cwdLocal) return err('stale-preview', 'The working directory changed after the preview. Run the preview again.')
  return ok(mapped.value.cwdLocal)
}

/**
 * Store the kept images and return their references by block. An image that is
 * over a limit or that DSH refuses has no reference: the seed then shows a
 * placeholder and counts it. Stored images are content-addressed, so they do no
 * harm when the import stops later.
 */
async function storeImages(model, { attachments, config }, signal) {
  const stored = new Map()
  if (config['import.keepImages'] !== true || typeof attachments?.saveImage !== 'function') return stored
  const limits = {
    maxImages: config['context.maxImages'],
    imageMaxBytes: config['context.imageMaxBytes'],
    imageTotalBytes: config['context.imageTotalBytes'],
  }
  let state = { kept: 0, totalBytes: 0 }
  for (const block of keptImages(model)) {
    if (signal?.aborted) break
    const checked = checkImage(block, limits, state)
    if (isErr(checked)) continue
    state = checked.state
    const { mediaType, bytesBase64 } = checked.value
    const name = `image-${state.kept}.${mediaType.slice('image/'.length)}`
    try {
      stored.set(block, await attachments.saveImage({ data: Buffer.from(bytesBase64, 'base64'), mediaType, name }))
    } catch {
      // No reference: `toSeed` counts it as `image-not-stored`.
    }
  }
  return stored
}

/** The caps of 4.4. DSH copies a seed several times and reads the whole log on resume. */
function checkSize({ events, stats }, config) {
  if (events.length > config['import.maxEvents']) return err('too-large', 'The session has too many events. Import a smaller context window.')
  if (stats.noticeBytes > config['import.seedNoticeMaxBytes']) return err('too-large', 'The seed notice does not fit. Raise import.seedNoticeMaxBytes or confirm fewer linked sessions.')
  let bytes = 0
  for (const event of events) {
    bytes += utf8ByteLength(JSON.stringify(event)) + 1
    if (bytes > config['import.maxSeedBytes']) return err('too-large', 'The session is too large to store. Import a smaller context window.')
  }
  return ok(true)
}

/** The plugin's own rules, and what the notice must give back when it is read. */
function checkSeed({ header, events, stats }, linked) {
  if (stats.marker === undefined) return invalid('marker', 'The seed has no readable marker.')
  if (Object.keys(stats.linked).length !== Object.keys(linked).length) return invalid('linked', 'The list of linked sessions holds an invalid entry.')
  return validateSeed(events, header)
}

/**
 * DSH's own validation, on a Session that is not stored. The header it returns
 * carries the format version of this DSH.
 */
function checkWithDsh({ sessions }, { header, events }) {
  let session
  try {
    session = sessions.prepare(header.id, { seed: events, meta: { cwd: header.cwd, createdAt: header.createdAt } })
  } catch {
    return invalid('dsh-prepare', 'DSH refused the converted session.')
  }
  return session?.header?.version === SESSION_FORMAT_VERSION ? ok(true) : unsupported()
}

/**
 * Everything that can fail without a trace: read, map, convert and check. The
 * model is released on return.
 *
 * The restore of a linked session uses it too. It then passes `role: 'child'` and
 * the transcript id of the `root` in the request.
 * @param {object} services - as for `importSession`.
 * @param {{ref: object, cwd?: string, rules?: 'on'|'off', role?: 'root'|'child', root?: string}} request
 * @param {string} sessionId
 * @param {{signal?: AbortSignal, confirmed: object}} options - as for `importSession`.
 * @returns {Promise<object>} Result of `{seed, lastAtMs, warnings}`.
 */
export async function buildSeed(services, request, sessionId, { signal, confirmed }) {
  const { config, seam, home, toolInfo, gates, loadPack = loadProjectPack, now = Date.now } = services
  const read = await readValidModel(services, request.ref, signal)
  if (isErr(read)) return read
  const model = read.value
  const cwd = await decideCwd(services, request, model.identity, confirmed.cwdLocal)
  if (isErr(cwd)) return cwd
  const pack = await loadPack({ cwdLocal: cwd.value, config, home }, seam)
  if (isErr(pack)) return pack
  const images = await storeImages(model, services, signal)
  if (signal?.aborted) return aborted()

  const linked = confirmed.linked ?? {}
  const seed = await toSeedWithBreaks(model, {
    sessionId, cwdLocal: cwd.value, pack: pack.value, toolInfo, images, nowMs: now(), config,
    rules: request.rules, gates, linked, skills: confirmed.skills, role: request.role, root: request.root,
  })
  for (const check of [() => checkSize(seed, config), () => checkSeed(seed, linked), () => checkWithDsh(services, seed)]) {
    await giveWay()
    const checked = check()
    if (isErr(checked)) return checked
  }
  // The call can have been cancelled in one of the breaks.
  if (signal?.aborted) return aborted()
  return ok({ seed, lastAtMs: model.identity.lastAtMs, warnings: warningsOf(model, pack.value, seed.stats) })
}

/** Warnings of all parts as one list, equal codes added up. */
function warningsOf(model, pack, stats) {
  const counts = new Map()
  const flags = [
    ...(model.source.stable === true ? [] : [{ code: 'unstable-source', count: 1 }]),
    ...(model.context.interruptedTail === true ? [{ code: 'interrupted-tail', count: 1 }] : []),
  ]
  for (const { code, count } of [...model.diagnostics.warnings, ...pack.warnings, ...stats.warnings, ...flags]) {
    counts.set(code, (counts.get(code) ?? 0) + count)
  }
  return [...counts].map(([code, count]) => ({ code, count }))
}

// ---- steps 5 and 6: writing ----

/** `create` refused. When the Session may exist, the answer names it. */
function createFailure(error, sessionId, signal) {
  if (isAbort(error, signal)) return aborted()
  if (error?.name === 'SessionFormatUnsupportedError' || error?.name === 'SessionFormatError') return unsupported()
  if (error?.name === 'SessionAlreadyExistsError') return err('id-collision', 'Another import took the Session id. Nothing was overwritten; import again.')
  return withSession(err('persist-failed', 'The Session could not be created. If it appears in DSH, delete it.'), sessionId)
}

/**
 * Write the Session in one batch. After `create` the signal is ignored, because
 * a stopped write would leave half a Session. The handle is closed once on every
 * path, and `close` has returned when this function returns.
 */
async function writeSession({ persistence }, { header, events }, signal) {
  if (signal?.aborted) return aborted()
  let handle
  try {
    handle = await persistence.create(header, { signal })
  } catch (error) {
    return createFailure(error, header.id, signal)
  }
  let written = false
  try {
    await handle.append(events)
    await handle.flush()
    written = true
  } catch {
    // Reported below, after the handle is closed.
  }
  try {
    await handle.close()
  } catch {
    written = false
  }
  // DSH offers no way to remove a Session, so the user has to do it.
  return written ? ok(true) : withSession(err('persist-failed', 'The Session was not written completely. Delete it in DSH before you import again.'), header.id)
}

/** Add the Session to the Workspace of its directory; both calls can be repeated. */
async function attach(workspaces, sessionId, cwd) {
  try {
    const workspace = await workspaces.create(cwd)
    await workspace.attachSession(sessionId)
    return ok(pathOf(workspaces, workspace))
  } catch {
    return withSession(err('attach-failed', 'The Session is stored but is not in its Workspace. Another import does not add it; preview again with `reimport` to make a second Session.'), sessionId)
  }
}

/** Run a step that may fail without harm: a failure is the given warning. */
async function softly(code, step) {
  try {
    const result = await step()
    return result?.ok === false ? [{ code, count: 1 }] : []
  } catch {
    return [{ code, count: 1 }]
  }
}

async function runImport(services, request, { signal, confirmed = {} }) {
  if (signal?.aborted) return aborted()
  const target = await findTarget(services, request, signal)
  if (isErr(target)) return target
  const { sessionId } = target.value
  if (target.value.existing !== undefined) return answerExisting(services, request.ref.transcriptId, sessionId, signal)

  const built = await buildSeed(services, request, sessionId, { signal, confirmed })
  if (isErr(built)) return built
  const { seed, lastAtMs, warnings } = built.value
  const { header, events, stats } = seed
  // The lines were read after the approval was compared, so the files are compared again.
  if (services.isUnchanged !== undefined && !await services.isUnchanged()) return err('stale-preview', 'A transcript or a file beside it changed while it was read. Nothing was written. Run the preview again.')
  const written = await writeSession(services, seed, signal)
  if (isErr(written)) return written

  const { projectionCache, workspaces, recordContinuation } = services
  const late = await softly('projection-warm-failed', () => projectionCache?.coldSnapshot(header, 0, events))
  const attached = await attach(workspaces, sessionId, header.cwd)
  // The Session exists even when it could not be attached, so it is recorded.
  late.push(...await softly('ledger-write-failed', () => recordContinuation?.(ledgerEntryOf(stats.marker, sessionId))))
  if (isErr(attached)) return attached
  return ok({
    sessionId,
    workspacePath: attached.value,
    title: stats.title,
    counts: countsOf(stats),
    warnings: [...warnings, ...late],
    continuation: continuationText(stats.marker, sessionId, lastAtMs),
    alreadyImported: false,
    verified: true,
  })
}

const countsOf = ({ marker, prompts, assistantMessages, toolCalls, toolNotes, notices, unclassified, events, estimatedTokens }) => ({
  entries: marker.entries, dropped: marker.dropped, prompts, assistantMessages, toolCalls, toolNotes, notices, unclassified, events, estimatedTokens,
})

const hasServices = ({ persistence, sessions, workspaces }) => [
  persistence?.stat, persistence?.create, persistence?.open, sessions?.prepare, workspaces?.create,
].every((method) => typeof method === 'function')

/**
 * The answer for a transcript that has a Session already, or null. It reads no
 * transcript, so it can be given before the user is asked anything.
 * @param {object} services - `persistence` and `workspaces` of `importSession`.
 * @param {{folderKey: string, transcriptId: string}} ref
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<object>} Result of the value of `importSession`, or of null.
 */
export async function earlierImport(services, ref, { signal } = {}) {
  const target = await findTarget(services, { ref }, signal)
  if (isErr(target)) return target
  return target.value.existing === undefined ? ok(null) : answerExisting(services, ref.transcriptId, target.value.sessionId, signal)
}

/**
 * Import one root transcript as a stored Session, or answer for the Session an
 * earlier import wrote. Restored children do not come through here: DSH's
 * subagent manager writes them.
 *
 * @param {object} ctx - the DSH context; only its logger is used (codes only).
 * @param {object} services
 * @param {object} services.persistence - `ctx.sessionPersistence`.
 * @param {object} services.workspaces - `ctx.workspaceRegistry`.
 * @param {object} services.sessions - `ctx.sessions`, for `prepare`.
 * @param {object} [services.projectionCache] - `ctx.sessionProjectionCache`.
 * @param {object} [services.attachments] - `ctx.attachments`.
 * @param {(ref: object, options: {signal?: AbortSignal}) => Promise<object>} services.readModel
 *   - the `Result` of `buildModel` for the scan the gate admitted.
 * @param {object} services.seam - the read seam.
 * @param {object} services.config - the normalized configuration.
 * @param {{available?: Set<string>|null}} [services.toolInfo] - see `toSeed`.
 * @param {Function} [services.loadPack] - default `loadPack` of instructions.js.
 * @param {Record<string, string>} [services.gates] - see `noticeText`.
 * @param {() => Promise<boolean>} [services.isUnchanged] - asked just before the Session
 *   is created; false when a confirmed transcript or a file beside it is not the file it was.
 * @param {(entry: object) => unknown} [services.recordContinuation] - that of
 *   `createLedger`; it gets the `LedgerEntry` `ledgerEntryOf(marker, sessionId)`
 *   with the marker of the seed notice. A throw or a failed `Result` is a warning.
 * @param {() => number} [services.now]
 * @param {string} [services.home]
 * @param {{ref: {folderKey: string, transcriptId: string}, cwd?: string,
 *   reimport?: boolean, rules?: 'on'|'off'}} request
 * @param {object} [options]
 * @param {AbortSignal} [options.signal] - observed until the Session is created.
 * @param {{cwdLocal?: string, skills?: unknown[], linked?: object}} [options.confirmed]
 *   - what the user saw in the preview; another working directory is `stale-preview`.
 * @returns {Promise<{ok: true, value: {sessionId: string, workspacePath: string|null,
 *   title: string|null, counts: object, warnings: {code: string, count: number}[],
 *   continuation: string, alreadyImported: boolean, verified: boolean}}
 *   | {ok: false, code: string, message: string, sessionId?: string, rule?: string, index?: number}>}
 *   `sessionId` in a failure names a Session that exists or may exist.
 */
export async function importSession(ctx, services, request, options = {}) {
  const result = hasServices(services) ? await runImport(services, request, options) : unsupported()
  if (isErr(result)) ctx?.logger?.warn?.(`claude-sessions: import ended with ${result.code}`)
  return result
}
