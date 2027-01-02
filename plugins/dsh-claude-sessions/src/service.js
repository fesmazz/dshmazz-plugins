/**
 * The service behind the tools and the slash command (C11; ui.md 3 and 6,
 * session-import.md 4.3; threat model TB6, TB7).
 *
 * `createService` owns the list and preview caches and the import gate. Every
 * method returns a value or a typed failure; both are plain JSON. A listing or a
 * preview writes nothing. An import writes one Session, and only after the user
 * approved the preview it is bound to.
 */

import { randomBytes, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { approvalText, askApproval, restoreApprovalText } from './approval.js'
import { READ_ARGUMENTS, readArguments } from './arguments.js'
import { registerCodes } from './codes.js'
import { MAX_IMPORTS, NOTICE_WINDOW, createLedger, noticeTextOf, readLinked, sessionIdFor } from './continuation.js'
import { isContinued, rootIdOf } from './deliver.js'
import { cleanPath, cleanTitle, cleanWarnings, isoTime } from './display.js'
import { createGate, readCharge } from './gate.js'
import { availableTools, isTurnOpen, routeOf, routeOfAgent, serviceOf, sessionsOf } from './host.js'
import { earlierImport, importSession } from './import.js'
import * as ledgerFiles from './ledger-fs.js'
import { createReadBudget, quotedBytes, readPage, searchLinked } from './links-read.js'
import { restoreLinked, restoredUnlisted, stale as staleRestore, tooMany } from './links-restore.js'
import { createListings, createPreviews } from './references.js'
import { err, isErr, ok } from './result.js'
import { createSeam } from './store-fs.js'
import { createStore } from './store.js'
import { classify, displayName, reasonFamily } from './toolmap.js'
import { areUnchanged, linkGraph, optionsOf, previewTree, readTranscript, recheckTree, scanTranscript, wereSidecarsAsApproved } from './tree.js'

registerCodes('ui', {
  'caller-not-allowed': 'error',
  'not-continued': 'error',
})

const LIST_ARGUMENTS = { names: ['query', 'limit', 'offset'] }
const PREVIEW_ARGUMENTS = { names: ['session', 'cwd', 'window', 'rules', 'reimport', 'children', 'cwds', 'map'], required: ['session'] }
const IMPORT_ARGUMENTS = { names: [...PREVIEW_ARGUMENTS.names, 'previewToken'], required: ['session', 'previewToken'] }
const LINKS_ARGUMENTS = { names: ['session', 'map'] }
const RESTORE_ARGUMENTS = { names: ['linkedIds'] }

const REBUILD_ARGUMENTS = { names: [] }

/** Tools of one preview that are returned by name. */
const MAX_TOOLS = 100

const unsupported = () => err('unsupported-dsh', 'This DSH version lacks a service or uses another Session format. Update the plugin.')
const notOnList = (message) => err('not-on-list', message)
const REIMPORT = 'Import the original session again with `reimport`'
/** Why a preview for a restore cannot choose a linked session. A restore takes no directory and no transcript. */
function notRestorable({ child, reason }) {
  const message = reason === 'ambiguous-link' ? `More than one transcript can be this linked session, and a restore cannot choose one. ${REIMPORT}, and choose its transcript in \`map\`.`
    : reason.startsWith('cwd-') ? `The linked session has no directory that can be used here, and a restore cannot choose one. ${REIMPORT}, and give its directory in \`cwds\`.`
      : 'The transcript of this linked session is not known, so it cannot be restored.'
  return { ...err(reason, message), child }
}
const noSession = () => err('caller-not-allowed', 'This call has no agent Session, so it can use no listing.')

/** DSH refuses a question outside a turn. The command is mostly typed there, so its preview stays valid. */
const noTurn = () => err('approval-denied', 'Nothing was written. DSH can ask for your approval only while the agent works on a message. Repeat this command during a turn, or ask the agent to do it.')

const stalePreview = () => err('stale-preview', 'A transcript or a file beside it, a directory, the project rules, the skills, the model or an option is not what the preview showed. Preview again with the options you want and show it to the user.')

/** Options in one form, whatever the order of their keys was. */
const sameOptions = (a, b) => JSON.stringify(sortedKeys(a)) === JSON.stringify(sortedKeys(b))
const sortedKeys = (value) => (value === null || typeof value !== 'object' || Array.isArray(value) ? value
  : Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedKeys(value[key])])))

/** True for a Session that a person opened. One that shows no origin is refused. */
const isOwnSession = ({ header }) => header !== null && typeof header === 'object' && header.origin !== 'subagent'

/** The parts that a test can replace. */
function partsOf(config, { seam, now = Date.now, env = process.env, ...rest }) {
  const readSeam = seam ?? createSeam({ store: config['store.dir'], userClaude: config['instructions.userClaudeDir'], toolResults: config['reader.readSidecars'] })
  return {
    seam: readSeam,
    now,
    home: homedir(),
    store: createStore({ seam: readSeam, config, now }),
    ledger: createLedger({ config, env, files: ledgerFiles, now }),
    random: () => randomBytes(2).toString('hex'),
    newId: randomUUID,
    deadline: (ms) => AbortSignal.timeout(ms),
    ...rest,
  }
}

/** The rows of a listing that match a query, newest first. */
function matching(items, query = '') {
  const wanted = query.toLowerCase()
  return items.filter((item) => [item.title, item.cwdRecorded].some((text) => text?.toLowerCase().includes(wanted)) || wanted === '')
}

const continuedRow = ({ session, importedAtMs, role, state }) => ({ session, importedAt: isoTime(importedAtMs), role, state })

/** Rules of the project as numbers: their text comes from a repository. */
const rulesOf = (pack, mode, config) => ({
  mode, isEnforced: mode === 'on', offBy: config['policy.enforceProjectRules'] === false ? 'configuration' : undefined, deny: pack?.permissions.deny.length ?? 0, ask: pack?.permissions.ask.length ?? 0,
})

/** The tools of a transcript. Only a name that cannot carry text is passed on. */
function toolRows(tools, available) {
  let hidden = 0
  return tools.slice(0, MAX_TOOLS).map(({ name, ...tool }) => {
    const { dsh } = classify(name)
    const isSafe = displayName(name, 1) === name
    return { ...tool, name: isSafe ? name : displayName(name, ++hidden), dsh, family: reasonFamily(name, available), isAvailable: available === null || available.has(dsh) }
  })
}

const GATES_OFF = Object.freeze({ stopGate: 'off', costJustification: 'off', modelPolicy: 'off' })

/** A warning for the gates whose settings are not valid. */
function gateWarnings(gates) {
  const names = Object.keys(GATES_OFF).filter((name) => gates[name] === 'refused')
  return names.length === 0 ? [] : [{ code: 'hook-config-invalid', count: names.length, names }]
}

const namesOf = (children) => children.map(({ localId, name }) => ({ localId, name }))

/**
 * @param {object} ctx - the DSH context; services are read from it on each call.
 * @param {Record<string, unknown>} config - the normalized configuration.
 * @param {object} [deps]
 * @param {boolean} [deps.isSupported] - false makes every method answer
 *   `unsupported-dsh` without a look at the store.
 * @param {Record<string, 'off'|'on'|'refused'>} [deps.gates] - the gates of
 *   `registerHooks`, for the texts; default all off.
 * @param {AbortSignal} [deps.unload] - aborts running work when the plugin ends.
 * @param {object} [deps.teammates] - of `createTeammates`; without it nothing can be restored.
 * @param {object} [deps.board] - of `createLinkBoard`; it gets what a restore and a
 *   links report found out, for the text of the instruction provider.
 *   The other parts (`seam`, `store`, `ledger`, `now`, `random`, `newId`,
 *   `deadline`, `home`, `env`, `loadPack`) have defaults.
 * @returns {{list: Function, preview: Function, import: Function, links: Function, restore: Function, read: Function, findPreview: Function, rebuild: Function, recall: Function}}
 *   each takes one request `{agent, channel, args, signal}` and returns a `Result`.
 *   `channel` is `tool` (default) or `command`; `args` are the unchecked arguments.
 *   `import` and `restore` also take `toolName` and `callId`, for the question to the user.
 *   `findPreview` and `rebuild` are for the command only: no tool may offer them.
 *   `recall` takes an agent and returns nothing.
 */
export function createService(ctx, config, { isSupported = true, unload, gates = GATES_OFF, teammates, board, ...deps } = {}) {
  const parts = isSupported ? partsOf(config, deps) : undefined
  const services = { ...parts, config, gates }
  const { store, ledger, now, random } = services
  const gate = createGate({ budgetBytes: config['import.budgetBytes'], unload })
  const listings = isSupported ? createListings({ now, random }) : undefined
  const previews = isSupported ? createPreviews({ now, ttlMs: config['ui.confirmTtlSeconds'] * 1000 }) : undefined

  const persistence = () => serviceOf(ctx, 'sessionPersistence')

  /**
   * Run one method: checked arguments in, plain JSON out. An error that nobody
   * expected gets a fixed text, because its own could name a path.
   */
  const method = (spec, work) => async (request) => {
    if (!isSupported) return unsupported()
    const { agent, channel = 'tool', signal } = request
    const read = readArguments(request.args, spec)
    if (isErr(read)) return read
    const { session } = agent ?? {}
    if (session === null || typeof session !== 'object') return noSession()
    const { values, warnings } = read.value
    try {
      const result = await work({ ...request, session, channel, signal, args: values })
      // DSH takes only lossless JSON, and an undefined field is none.
      return JSON.parse(JSON.stringify(isErr(result) ? result : ok({ ...result.value, warnings: [...warnings, ...result.value.warnings] })))
    } catch {
      ctx.logger?.warn?.('claude-sessions: a request failed without a known cause')
      return err('io-error', 'The plugin failed. The cause is not shown, because it can hold text of the transcript.')
    }
  }

  const list = method(LIST_ARGUMENTS, async ({ session, channel, args, signal: own }) => {
    const signal = AbortSignal.any([own, unload].filter((one) => one !== undefined && one !== null))
    const { query, limit = Math.min(config['ui.listLimit'], 50), offset = 0 } = args
    const found = await store.list({ signal })
    if (isErr(found)) return found
    // Cleaned before the search, so that a hit says nothing about masked text.
    const items = found.value.items.map((item) => ({ ...item, title: cleanTitle(item.title), cwdRecorded: cleanPath(item.cwdRecorded) }))
    const matches = matching(items, query)
    const page = matches.slice(offset, offset + limit)
    const listingId = listings.add(session, channel, page.map(({ folderKey, id }) => ({ folderKey, transcriptId: id })))
    const { state, discarded, continued, warnings } = await ledger.continuedIn({ persistence: persistence() }, page.map(({ id }) => id), { signal })
    return ok({
      listingId,
      candidates: page.map(({ id, title, cwdRecorded, lastAtMs, bytes }, at) => ({
        index: at + 1, reference: `${listingId}#${at + 1}`, transcriptId: id, title, cwdRecorded, lastAt: isoTime(lastAtMs), bytes,
        continued: (continued[id] ?? []).map(continuedRow),
      })),
      total: matches.length,
      nextOffset: offset + page.length < matches.length && page.length > 0 ? offset + page.length : null,
      isTruncated: found.value.truncated,
      ledger: { state, discarded },
      gates,
      warnings: [...cleanWarnings(warnings.map((code) => ({ code, count: 1 }))), ...gateWarnings(gates)],
    })
  })

  /** The Sessions that hold an earlier import; null when the store cannot say. */
  async function existingSessions(transcriptId, signal) {
    const { continued } = await ledger.continuedIn({ persistence: persistence() }, [transcriptId], { signal })
    const times = new Map((continued[transcriptId] ?? []).map((row) => [row.session, continuedRow(row).importedAt]))
    try {
      const found = []
      for (let n = 1; n <= MAX_IMPORTS; n++) {
        const id = sessionIdFor(transcriptId, n)
        if (await persistence().stat(id, { signal }) !== undefined) found.push({ session: id, importedAt: times.get(id) ?? null })
      }
      return found
    } catch {
      return null
    }
  }

  function previewValue(ref, options, tree, existing, available) {
    const { root, model, pack } = tree
    const warnings = cleanWarnings([...model.warnings, ...pack?.warnings ?? [], ...tree.warnings])
    const isDrop = ({ code }) => /-dropped(:|$)/.test(code)
    const { linkedIds, resolved, ambiguous, unresolved } = tree.graph.stats
    return {
      folderKey: ref.folderKey,
      transcriptId: ref.transcriptId,
      ...root,
      mode: model.mode,
      isStable: model.stable,
      isInterrupted: model.isInterrupted,
      dropped: warnings.filter(isDrop),
      unclassified: root.counts.unclassified,
      masked: { mode: config['redact.mode'], total: tree.totals.masked },
      includesReasoning: config['import.includeReasoning'],
      includesImages: config['import.keepImages'],
      skills: tree.skills,
      skillsLeftOut: tree.skillsLeftOut,
      rules: rulesOf(pack, options.rules, config),
      gates,
      tools: toolRows(model.tools, available),
      route: routeOf(ctx),
      links: { found: linkedIds, resolved, ambiguous, unresolved, selected: options.children.length, limit: tree.graph.limits.reason },
      tree: { children: tree.children, totals: tree.totals },
      existingSessions: existing,
      options,
      warnings: [...warnings.filter((warning) => !isDrop(warning)), ...gateWarnings(gates)],
    }
  }

  const preview = method(PREVIEW_ARGUMENTS, async ({ agent, session, channel, args, signal }) => {
    const found = listings.resolve(session, channel, args.session)
    if (isErr(found)) return found
    const ref = found.value
    const options = optionsOf(args, config)
    return gate.run({ signal }, async (admission) => {
      const locked = admission.lock(ref.transcriptId)
      if (isErr(locked)) return locked
      const available = availableTools(ctx, agent)
      const tree = await previewTree(services, { ref, options, available }, admission)
      if (isErr(tree)) return tree
      const value = previewValue(ref, options, tree.value, await existingSessions(ref.transcriptId, admission.signal), available)
      const { token, confirmed, skills } = tree.value
      if (token === null) return ok({ ...value, previewToken: null, expiresAt: null })
      const expiresAtMs = previews.add({ sessionId: session.id, channel, token }, { token, ref, options, value, skills, ...confirmed })
      return ok({ ...value, previewToken: token, expiresAt: isoTime(expiresAtMs) })
    })
  })

  /**
   * The token of a preview that this Session saw in the same channel for the same
   * transcript and options, or null. The command has it in place of a token that
   * the user would have to type.
   */
  const findPreview = method(PREVIEW_ARGUMENTS, async ({ session, channel, args }) => {
    const found = listings.resolve(session, channel, args.session)
    if (isErr(found)) return found
    const options = optionsOf(args, config)
    const seen = previews.newest({ sessionId: session.id, channel }, (preview) => sameOptions(preview.ref, found.value) && sameOptions(preview.options, options))
    return ok({ previewToken: seen?.token ?? null, warnings: [] })
  })

  /** Write the ledger anew from the markers of the stored Sessions. */
  const rebuild = method(REBUILD_ARGUMENTS, async ({ session, channel, signal: own }) => {
    if (channel !== 'command' || !isOwnSession(session)) return err('caller-not-allowed', 'Only the slash command of the user can rebuild the ledger.')
    const signal = AbortSignal.any([own, unload].filter((one) => one !== undefined && one !== null))
    const rebuilt = await ledger.rebuildLedger({ persistence: persistence() }, { signal })
    return isErr(rebuilt) ? rebuilt : ok({ ...rebuilt.value, warnings: cleanWarnings(rebuilt.value.warnings.map((code) => ({ code, count: 1 }))) })
  })

  /** The services of DSH that write a Session. */
  const writingServices = () => ({
    ...services,
    persistence: persistence(),
    sessions: sessionsOf(ctx),
    attachments: serviceOf(ctx, 'attachments'),
  })

  /** What the import takes from DSH and from this plugin. */
  const importServices = ({ scanned, files }, { agent, options }) => ({
    ...writingServices(),
    workspaces: serviceOf(ctx, 'workspaceRegistry'),
    projectionCache: serviceOf(ctx, 'sessionProjectionCache'),
    toolInfo: { available: availableTools(ctx, agent) },
    recordContinuation: ledger.recordContinuation,
    async readModel(ref, { signal }) {
      const seen = new Map()
      const read = await readTranscript(services, scanned, { window: options.window ?? undefined, signal, sidecars: seen })
      if (!isErr(read) && !wereSidecarsAsApproved(seen, files[0].sidecars)) return stalePreview()
      // A line that cannot be read any more is most often a changed file.
      return isErr(read) && !signal.aborted && !await areUnchanged(services, files) ? stalePreview() : read
    },
    isUnchanged: () => areUnchanged(services, files),
  })

  /** Import exactly what was approved, inside the gate. */
  async function importApproved({ agent, approved, route }, admission) {
    const { ref, options, sidecars, children, linked, skills } = approved
    const locked = admission.lock(ref.transcriptId)
    if (isErr(locked)) return locked
    const now = await recheckTree(services, { ref, options, sidecars, children }, admission)
    if (isErr(now)) return now
    const { token, scanned, cwd } = now.value
    if (token !== approved.token || !sameOptions(route, routeOf(ctx))) return stalePreview()
    const charge = admission.reserve(readCharge(scanned.selectedBytes))
    if (isErr(charge)) return charge
    const { reimport, rules } = options
    const request = { ref, cwd: options.cwd ?? undefined, reimport, rules }
    const imported = await importSession(ctx, importServices(now.value, { agent, options }), request, { signal: admission.signal, confirmed: { cwdLocal: cwd, skills, linked } })
    if (isErr(imported)) return imported
    return ok(importValue(imported.value, children))
  }

  /** An earlier import has its own list, so the linked sessions of this call are not in it. */
  const importValue = (imported, children) => ({
    ...imported,
    warnings: cleanWarnings(imported.warnings),
    confirmedChildren: imported.alreadyImported ? [] : namesOf(children),
    unrecordedChildren: imported.alreadyImported ? namesOf(children) : [],
  })

  /** The value for a transcript that has its Session already, or null. No question is needed for it. */
  async function answerEarlier({ ref, options, children }, signal) {
    const services = { persistence: persistence(), workspaces: serviceOf(ctx, 'workspaceRegistry') }
    // Without a store nothing is known here; the import itself then refuses.
    if (options.reimport || typeof services.persistence?.stat !== 'function') return ok(null)
    return gate.run({ signal }, async (admission) => {
      const locked = admission.lock(ref.transcriptId)
      if (isErr(locked)) return locked
      const earlier = await earlierImport(services, ref, { signal: admission.signal })
      return isErr(earlier) || earlier.value === null ? earlier : ok(importValue(earlier.value, children))
    })
  }

  /** Transcripts with an open question, so that a second call adds no other one. */
  const asked = new Set()

  const importOne = method(IMPORT_ARGUMENTS, async ({ agent, session, channel, args, signal, toolName, callId }) => {
    // Text that steers a delegated agent must not reach a question to the user.
    if (!isOwnSession(session)) return err('caller-not-allowed', 'A subagent cannot import. The user can do it in their own Session.')
    const found = listings.resolve(session, channel, args.session)
    if (isErr(found)) return found
    const owner = { sessionId: session.id, channel, token: args.previewToken }
    const approved = previews.find(owner)
    if (approved === undefined || !sameOptions(approved.ref, found.value) || !sameOptions(approved.options, optionsOf(args, config))) return stalePreview()

    const { transcriptId } = approved.ref
    if (asked.has(transcriptId)) return err('busy', 'The user is being asked about this transcript now.')
    asked.add(transcriptId)
    try {
      const earlier = await answerEarlier(approved, signal)
      if (isErr(earlier)) return earlier
      if (earlier.value !== null) {
        previews.drop(owner)
        return earlier
      }
      if (isTurnOpen(ctx, session) === false) return noTurn()
      const route = routeOf(ctx)
      const answer = await askApproval(ctx, { agent, toolName, callId, text: approvalText(approved.value, route), signal })
      if (isErr(answer)) {
        // A preview that the user refused is not asked about again.
        previews.drop(owner)
        return answer
      }
      const imported = await gate.run({ signal }, (admission) => importApproved({ agent, approved, route }, admission))
      if (!isErr(imported)) previews.drop(owner)
      return imported
    } finally {
      asked.delete(transcriptId)
    }
  })

  /** The transcript a links report is about: a listed one, or that of this Session. */
  async function linksTarget({ agent, session, channel, args }) {
    if (args.session !== undefined) return listings.resolve(session, channel, args.session)
    const marker = isContinued(agent)
    if (marker === undefined) return err('not-continued', 'This Session continues no Claude Code session. Name one from the list.')
    return store.resolve({ transcriptId: marker.transcript })
  }

  const links = method(LINKS_ARGUMENTS, async (request) => {
    const target = await linksTarget(request)
    if (isErr(target)) return target
    return gate.run({ signal: request.signal }, async (admission) => {
      const locked = admission.lock(target.value.transcriptId)
      if (isErr(locked)) return locked
      const scanned = await scanTranscript(services, target.value, admission)
      if (isErr(scanned)) return scanned
      const charge = admission.reserve(readCharge(scanned.value.selectedBytes))
      if (isErr(charge)) return charge
      const model = await readTranscript(services, scanned.value, { signal: admission.signal })
      if (isErr(model)) return model
      const graph = await linkGraph(services, model.value, request.args.map, admission.signal)
      if (isErr(graph)) return graph
      const sizes = {}
      for (const { key, activeId, folderKey } of graph.value.nodes) {
        const stat = activeId === null || folderKey === null ? undefined : await store.stat({ folderKey, transcriptId: activeId })
        if (stat?.ok) sizes[key] = stat.value.size
      }
      if (request.args.session === undefined) board?.setGraph(request.session.id, graph.value)
      const nodes = graph.value.nodes.map((node) => ({ ...node, cwdRecorded: cleanPath(node.cwdRecorded) }))
      return ok({ transcriptId: target.value.transcriptId, graph: { ...graph.value, nodes }, sizes, warnings: [] })
    })
  })

  /** Preview one linked session that is not on the confirmed list, for the question about it. */
  async function previewUnlisted({ agent, session, signal }, marker, localId) {
    const root = await store.resolve({ transcriptId: marker.transcript })
    if (isErr(root)) return root
    // The directory of the Session is the one that the user chose at its import.
    const options = optionsOf({ children: [localId], cwd: session.header.cwd, rules: marker.rules }, config)
    // No other linked session is read.
    const own = { ...services, config: { ...config, 'links.maxChildren': 1 } }
    return gate.run({ signal }, async (admission) => {
      const locked = admission.lock(marker.transcript)
      if (isErr(locked)) return locked
      const tree = await previewTree(own, { ref: root.value, options, available: availableTools(ctx, agent) }, admission)
      if (isErr(tree)) {
        if (tree.reason === 'not-listed') return notOnList('This id is not a linked session of the imported transcript.')
        return tree.code === 'bad-arguments' && typeof tree.reason === 'string' ? notRestorable(tree) : tree
      }
      const { token, children, confirmed } = tree.value
      if (token === null) return err('cwd-not-allowed', 'The directory of this Session is not allowed any more, so nothing can be previewed for it.')
      return ok({ ref: root.value, options, token, row: children.find(({ isSelected }) => isSelected), ...confirmed })
    })
  }

  /**
   * Restore a linked session that was not confirmed at the import: preview it, ask
   * the user about it alone, and look at the files again after the answer. The
   * command first gives the text of the question and does nothing. It goes on when
   * it is called with `isConfirmed` while nothing has changed since.
   */
  async function restoreUnlisted({ agent, session, channel, signal, toolName, callId, isConfirmed = false }, { marker, known, count }, localId) {
    // Before the question: an answer could change nothing here.
    if (count >= config['links.maxChildren']) return tooMany()
    const shown = await previewUnlisted({ agent, session, signal }, marker, localId)
    if (isErr(shown)) return shown
    const { ref, options, token, row, sidecars, children } = shown.value
    const entry = shown.value.linked[localId]
    if (Object.values(known).some(({ name }) => name === entry.name)) return err('child-failed', 'Another linked session of this Session has the same teammate name.')
    if (asked.has(entry.uuid)) return err('busy', 'The user is being asked about this transcript now.')
    const route = routeOfAgent(agent)
    const text = restoreApprovalText(row, route, options.rules === 'on')
    if (channel === 'command') {
      const owner = { sessionId: session.id, channel, token }
      if (!isConfirmed || previews.find(owner) === undefined) {
        previews.add(owner, { token })
        return ok({ unconfirmed: { localId, name: entry.name, text }, warnings: [] })
      }
      if (isTurnOpen(ctx, session) === false) return noTurn()
      previews.drop(owner)
    }
    asked.add(entry.uuid)
    try {
      const answer = await askApproval(ctx, { agent, toolName, callId, text, signal })
      if (isErr(answer)) return err(answer.code, 'The restore was not approved, so nothing was restored. Do not ask again unless the user wants it.')
      return await gate.run({ signal }, async (admission) => {
        const locked = admission.lock(marker.transcript)
        if (isErr(locked)) return locked
        const now = await recheckTree(services, { ref, options, sidecars, children }, admission)
        if (isErr(now)) return now
        if (now.value.token !== token || !sameOptions(route, routeOfAgent(agent))) return staleRestore()
        // The root and this linked session, in this order.
        const { files } = now.value
        const approval = { isUnchanged: () => areUnchanged(services, files), sidecars: files[1].sidecars }
        return restoreEntries({ agent, marker, entries: [[localId, entry]], approval }, admission)
      })
    } finally {
      asked.delete(entry.uuid)
    }
  }

  /** The confirmed list, read from the Session each time and never from a cache or a link. */
  const confirmedList = (session) => readLinked(noticeTextOf(session.snapshotEvents(0, NOTICE_WINDOW)), { maxChildren: config['links.maxChildren'] })

  /** Restore entries of a list and keep the outcome for the provider text. */
  async function restoreEntries({ agent, marker, entries, approval }, admission) {
    const restored = await restoreLinked({ ...writingServices(), teammates }, { agent, marker, entries, approval }, admission)
    if (!isErr(restored)) board?.setRows(agent.session.id, restored.value.children)
    return restored
  }

  const restore = method(RESTORE_ARGUMENTS, async (request) => {
    const { agent, session, args, signal } = request
    // Text that steers a delegated agent must not start Sessions.
    if (!isOwnSession(session)) return err('caller-not-allowed', 'A subagent cannot restore linked sessions. The user can do it in their own Session.')
    const marker = isContinued(agent)
    if (marker === undefined || marker.role !== 'root') return err('not-continued', 'This Session continues no Claude Code session, so it has no linked session to restore.')
    if (teammates === undefined || typeof serviceOf(ctx, 'subagents')?.startActivation !== 'function') return unsupported()
    const linked = confirmedList(session)
    // One that the user agreed to alone is on no list. It needs no second question, only its limit again.
    const before = await restoredUnlisted({ teammates, persistence: persistence() }, { agent, marker, linked }, signal)
    if (isErr(before)) return before
    const { entries, count } = before.value
    const known = { ...linked, ...Object.fromEntries(entries) }
    const ids = args.linkedIds ?? [...Object.keys(linked), ...entries.filter(([, { isBlocked }]) => isBlocked).map(([id]) => id)]
    const unlisted = ids.filter((id) => !Object.hasOwn(known, id))
    if (unlisted.length > 0) {
      return ids.length === 1 ? restoreUnlisted(request, { marker, known, count }, ids[0])
        : notOnList('A linked session of this call was not confirmed at the import. Restore it in a call of its own, so that the user can be asked about it.')
    }
    return gate.run({ signal }, (admission) => restoreEntries({ agent, marker, entries: ids.map((id) => [id, known[id]]) }, admission))
  })

  /**
   * Show the restored linked sessions that are on no list in the provider text, also
   * after a restart. For the `agent/created` listener; it never throws.
   */
  async function recall(agent) {
    try {
      const marker = isContinued(agent)
      if (marker?.role !== 'root' || !isOwnSession(agent.session) || teammates === undefined) return
      const found = await restoredUnlisted({ teammates, persistence: persistence() }, { agent, marker, linked: confirmedList(agent.session) }, unload)
      if (!isErr(found) && found.value.entries.length > 0) board?.setFound(agent.session.id, found.value.entries)
    } catch {
      // The text then lacks a line; the child stays blocked and its denial says why.
    }
  }

  const budget = createReadBudget(config)

  /** The number of the open turn; undefined when DSH does not tell it. */
  function turnOf(session) {
    try {
      return serviceOf(ctx, 'agents').turnBoundaryOf(session).lastTurn
    } catch {
      return undefined
    }
  }

  const read = method(READ_ARGUMENTS, async ({ agent, session, args, signal }) => {
    const { linkedId, before, limit, query } = args
    if (isContinued(agent)?.role !== 'root') return err('not-continued', 'This Session continues no Claude Code session, so it has no linked session to read.')
    if (query === undefined && linkedId === undefined) return err('bad-arguments', 'Name the linked session in `linkedId`, or give a `query`.')
    if (query !== undefined && (before !== undefined || limit !== undefined)) return err('bad-arguments', '`before` and `limit` are for a page and not for a search with `query`.')
    const linked = confirmedList(session)
    if (linkedId === undefined ? Object.keys(linked).length === 0 : !Object.hasOwn(linked, linkedId)) return notOnList('Only a linked session that the user confirmed at the import can be read.')
    const counted = budget.countCall(session.id, turnOf(session))
    if (isErr(counted)) return counted

    const entry = linked[linkedId]
    let isAdmitted = false
    let found
    try {
      found = await gate.run({ signal }, async (gated) => {
        const admission = { ...gated, reserve(bytes) {
          const charge = gated.reserve(bytes)
          isAdmitted ||= !isErr(charge)
          return charge
        } }
        if (query !== undefined) {
          const entries = linkedId === undefined ? Object.entries(linked) : [[linkedId, entry]]
          return searchLinked(services, { entries, query, deadline: services.deadline(config['links.searchTimeMs']) }, admission)
        }
        const locked = admission.lock(entry.uuid)
        return isErr(locked) ? locked : readPage(services, { entry, before, limit: Math.min(limit ?? Infinity, config['links.readLines']) }, admission)
      })
    } finally {
      // One that found the gate busy has read nothing.
      counted.value({ isRead: isAdmitted || found?.code !== 'busy' })
    }
    if (isErr(found)) return found
    const taken = budget.take(rootIdOf(agent), quotedBytes(found.value.hits ?? found.value.messages))
    return isErr(taken) ? taken : ok({ ...(query === undefined ? { linkedId, name: entry.name } : { query }), ...found.value, warnings: [] })
  })

  return Object.freeze({ list, preview, import: importOne, links, restore, recall, read, findPreview, rebuild })
}
