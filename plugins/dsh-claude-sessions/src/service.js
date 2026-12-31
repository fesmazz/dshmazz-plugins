/**
 * The service behind the tools and the slash command (C11; ui.md 3 and 6,
 * session-import.md 4.3; threat model TB6, TB7).
 *
 * `createService` owns the list and preview caches and the import gate. Every
 * method returns a value or a typed failure; both are plain JSON. A listing or a
 * preview writes nothing.
 */

import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { readArguments } from './arguments.js'
import { registerCodes } from './codes.js'
import { MAX_IMPORTS, createLedger, sessionIdFor } from './continuation.js'
import { isContinued } from './deliver.js'
import { cleanPath, cleanTitle, cleanWarnings, isoTime } from './display.js'
import { createGate, readCharge } from './gate.js'
import { availableTools, routeOf, serviceOf } from './host.js'
import * as ledgerFiles from './ledger-fs.js'
import { createListings, createPreviews } from './references.js'
import { err, isErr, ok } from './result.js'
import { createSeam } from './store-fs.js'
import { createStore } from './store.js'
import { classify } from './toolmap.js'
import { linkGraph, optionsOf, previewTree, readTranscript, scanTranscript } from './tree.js'

registerCodes('ui', {
  'caller-not-allowed': 'error',
  'not-continued': 'error',
})

const LIST_ARGUMENTS = { names: ['query', 'limit', 'offset'] }
export const PREVIEW_ARGUMENTS = { names: ['session', 'cwd', 'window', 'rules', 'reimport', 'children', 'cwds', 'map'], required: ['session'] }
const LINKS_ARGUMENTS = { names: ['session', 'map'] }

/** Tools of one preview that are returned by name. */
const MAX_TOOLS = 100

const unsupported = () => err('unsupported-dsh', 'This DSH version lacks a service or uses another Session format. Update the plugin.')
const noSession = () => err('caller-not-allowed', 'This call has no agent Session, so it can use no listing.')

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
  mode, isEnforced: mode === 'on' && config['policy.enforceProjectRules'] !== false, deny: pack?.permissions.deny.length ?? 0, ask: pack?.permissions.ask.length ?? 0,
})

/**
 * @param {object} ctx - the DSH context; services are read from it on each call.
 * @param {Record<string, unknown>} config - the normalized configuration.
 * @param {object} [deps]
 * @param {boolean} [deps.isSupported] - false makes every method answer
 *   `unsupported-dsh` without a look at the store.
 * @param {AbortSignal} [deps.unload] - aborts running work when the plugin ends.
 *   The other parts (`seam`, `store`, `ledger`, `now`, `random`, `home`, `env`,
 *   `loadPack`) have defaults.
 * @returns {{list: Function, preview: Function, links: Function}} each takes one
 *   request `{agent, channel, args, signal}` and returns a `Result`. `channel` is
 *   `tool` (default) or `command`; `args` are the unchecked arguments.
 */
export function createService(ctx, config, { isSupported = true, unload, ...deps } = {}) {
  const parts = isSupported ? partsOf(config, deps) : undefined
  const services = { ...parts, config }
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
      return isErr(result) ? result : ok(JSON.parse(JSON.stringify({ ...result.value, warnings: [...warnings, ...result.value.warnings] })))
    } catch {
      ctx.logger?.warn?.('claude-sessions: a request failed without a known cause')
      return err('io-error', 'The plugin failed. The cause is not shown, because it can hold text of the transcript.')
    }
  }

  const list = method(LIST_ARGUMENTS, async ({ session, channel, args, signal }) => {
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
      warnings: cleanWarnings(warnings.map((code) => ({ code, count: 1 }))),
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
      tools: model.tools.slice(0, MAX_TOOLS).map((tool) => ({ ...tool, isAvailable: available === null || available.has(classify(tool.name).dsh) })),
      route: routeOf(ctx),
      links: { found: linkedIds, resolved, ambiguous, unresolved, selected: options.children.length, limit: tree.graph.limits.reason },
      tree: { children: tree.children, totals: tree.totals },
      existingSessions: existing,
      options,
      warnings: warnings.filter((warning) => !isDrop(warning)),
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
      const expiresAtMs = previews.add({ sessionId: session.id, channel, token }, { ref, options, value, skills, ...confirmed })
      return ok({ ...value, previewToken: token, expiresAt: isoTime(expiresAtMs) })
    })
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
      const nodes = graph.value.nodes.map((node) => ({ ...node, cwdRecorded: cleanPath(node.cwdRecorded) }))
      return ok({ transcriptId: target.value.transcriptId, graph: { ...graph.value, nodes }, sizes, warnings: [] })
    })
  })

  return Object.freeze({ list, preview, links })
}
