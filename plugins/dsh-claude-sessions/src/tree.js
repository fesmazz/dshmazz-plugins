/**
 * The confirmed tree: what one preview shows and one confirmation covers (C11;
 * session-import.md 4.3 and 4.5, linked-sessions.md 5.1 to 5.3; threat model
 * AC-13, AC-41).
 *
 * `previewTree` scans the root and its linked sessions, normalizes each one for
 * its figures and lets it go. `recheckTree` looks at the same files again when an
 * import was confirmed. Both give the material of one key: when a file, a
 * directory, the skills or an option changed in between, the keys differ.
 *
 * Every read runs under an admission of the gate. Nothing is written here.
 */

import { createHash } from 'node:crypto'
import { registerCodes } from './codes.js'
import { selectChain } from './context.js'
import { checkLinked, cleanSkillEntries, sessionIdFor } from './continuation.js'
import { cleanTitle, isoTime } from './display.js'
import { readCharge, scanCharge } from './gate.js'
import { loadPack as loadProjectPack, mapCwd } from './instructions.js'
import { buildGraph } from './links.js'
import { buildModel } from './normalize.js'
import { err, isErr, ok } from './result.js'
import { toSeedWithBreaks } from './seed.js'
import { TITLE_SIDECAR } from './store.js'
import { classify } from './toolmap.js'

registerCodes('tree', { 'not-previewed': 'warning' })

/** Bytes per token, as in the estimate of the seed. */
const BYTES_PER_TOKEN = 3.5
const MAX_RECORDED_CWD = 4096
const MAX_NAME_HINT = 24
const MAX_NAME = 32
const TOKEN_CHARS = 22

const aborted = () => err('aborted', 'The request was cancelled. Nothing was written.')
const tooLarge = (message) => err('too-large', message)

/** An argument that names a linked session which cannot be chosen, and why. */
const badChild = (localId, reason, message) => ({ ...err('bad-arguments', message), child: localId, reason })

// ---- one transcript ----

/** The `buildModel` options of a configuration; a window only lowers the budget. */
function modelOptions(config, window) {
  const limits = ['budgetBytes', 'summaryMaxBytes', 'promptMaxBytes', 'assistantTextMaxBytes', 'toolInputMaxBytes', 'toolResultMaxBytes',
    'noticeMaxBytes', 'maxNotices', 'maxEntries', 'maxSidecarReads', 'maxImages', 'imageMaxBytes', 'imageTotalBytes']
  const options = Object.fromEntries(limits.map((name) => [name, config[`context.${name}`]]))
  if (window !== undefined) options.budgetBytes = Math.min(options.budgetBytes, Math.floor(window * BYTES_PER_TOKEN))
  return {
    ...options,
    includeReasoning: config['import.includeReasoning'],
    keepImages: config['import.keepImages'],
    noticeKinds: config['import.noticeKinds'],
    readSidecars: config['reader.readSidecars'],
    redactMode: config['redact.mode'],
  }
}

/**
 * Scan one transcript and choose its active chain. The node table is charged
 * before the first line is read and dropped before the function returns.
 */
export async function scanTranscript({ store, config }, ref, admission) {
  const charge = admission.reserve(scanCharge(config))
  if (isErr(charge)) return charge
  try {
    // Before the scan: a change during it then shows as a newer change time.
    const before = await store.stat(ref)
    if (isErr(before)) return before
    const tree = await store.scan(ref, { signal: admission.signal })
    if (isErr(tree)) return tree
    const selected = selectChain(tree.value)
    if (isErr(selected)) return selected
    const { size, mtimeMs, headFingerprint, stable, counts, latest, linkHints } = tree.value
    return ok({
      ref,
      index: { size, mtimeMs, ctimeMs: before.value.ctimeMs, headFingerprint, stable, counts, latest, linkHints },
      selection: selected.value,
      selectedBytes: selected.value.picks.reduce((sum, { node }) => sum + node.length, 0),
    })
  } finally {
    charge.value()
  }
}

// ---- the files beside a transcript ----

/**
 * The state of a file beside a transcript, also of one that is not there: its text goes
 * into the Session, so an approval is bound to it. The title is part of the state,
 * because it is what the question to the user shows.
 * @param {object} [title] - Result of `readCustomTitle`, for the title file only.
 */
const sidecarState = (name, stat, title) => ({
  name,
  identity: isErr(stat) ? [stat.code] : [stat.value.size, stat.value.mtimeMs, stat.value.ctimeMs, stat.value.dev, stat.value.ino],
  title: title?.ok ? title.value : null,
})

/** The state now of the named files beside a transcript. */
async function lookAtSidecars(store, ref, names) {
  const states = []
  for (const name of names) {
    const stat = await store.statSidecar(ref, name)
    states.push(sidecarState(name, stat, name === TITLE_SIDECAR ? await store.readCustomTitle(ref) : undefined))
  }
  return states
}

/** True when two lists of states are the same. */
const sameStates = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/**
 * True when the files beside a transcript are now as they were when a reading looked
 * at them.
 * @param {Map<string, object>} seen - `sidecars` of `readTranscript`.
 */
export async function areSidecarsAsSeen({ store }, ref, seen) {
  return sameStates(await lookAtSidecars(store, ref, [...seen.keys()]), [...seen.values()])
}

/**
 * True when a reading looked at the files beside a transcript as an approval covers them.
 * A file that was another one during the reading only is not found by looking afterwards.
 * @param {Map<string, object>} seen - `sidecars` of `readTranscript`.
 * @param {object[]} sidecars - of `files` of `recheckTree`.
 */
export function wereSidecarsAsApproved(seen, sidecars) {
  const approved = new Map(sidecars.map((state) => [state.name, state]))
  return [...seen].every(([name, state]) => sameStates(state, approved.get(name)))
}

/** The two sidecar readers of a store, which keep in `seen` the first state of each file, by name. */
function watchedSidecars(store, seen) {
  // Looked at before the read: a change during it then shows as a newer change time.
  const keep = (name, ...state) => { if (!seen.has(name)) seen.set(name, sidecarState(name, ...state)) }
  return {
    async readCustomTitle(ref) {
      const stat = await store.statSidecar(ref, TITLE_SIDECAR)
      const title = await store.readCustomTitle(ref)
      keep(TITLE_SIDECAR, stat, title)
      return title
    },
    async readSidecar(ref, name, options) {
      keep(name, await store.statSidecar(ref, name))
      return store.readSidecar(ref, name, options)
    },
  }
}

const namesOf = (sidecars) => sidecars.map(({ name }) => name)

/**
 * Normalize a scanned transcript. The caller holds its charge.
 * @param {Map<string, object>} [options.sidecars] - gets the state of each file beside
 *   the transcript that was looked up, by name.
 */
export async function readTranscript({ store, config }, { ref, index, selection }, { window, signal, sidecars = new Map() }) {
  // The normalizer reads line by line and has no signal of its own.
  const readLine = async (...args) => (signal.aborted ? aborted() : store.readLine(...args))
  const reader = { ...store, ...watchedSidecars(store, sidecars), readLine }
  const model = await buildModel(reader, ref, index, selection, modelOptions(config, window))
  if (signal.aborted) return aborted()
  if (isErr(model)) {
    // The message of a model error can quote an id of the transcript (INV-7).
    return model.code.startsWith('model-') ? err(model.code, 'The transcript did not give a valid session model.') : model
  }
  // The tool table is a layer above the normalizer, so its answer is filled in here.
  const tools = model.value.tools.map((tool) => ({ ...tool, mapped: classify(tool.name).disposition }))
  return ok({ ...model.value, tools })
}

const recordedPath = (entry) => (typeof entry?.value === 'string' && entry.value.length <= MAX_RECORDED_CWD ? entry.value : undefined)

/** The directories a transcript names, as the input of `mapCwd`. */
const recordedCwds = ({ latest }) => ({ recorded: recordedPath(latest?.cwd), relocated: recordedPath(latest?.relocatedCwd) })

/** Decide the working directory of one transcript. */
function mapDirectory({ config, home, seam }, recorded, userChoice) {
  return mapCwd({
    ...recorded,
    userChoice,
    pathMap: config['instructions.pathMap'],
    allowedRoots: config['roots.allowedCwd'],
    fallbackCwd: config['instructions.fallbackCwd'],
    userDir: config['instructions.userClaudeDir'],
    storeRoot: config['store.dir'],
    home,
  }, seam)
}

const showCwd = (mapped) => (isErr(mapped)
  ? { local: null, how: null, problem: mapped.code }
  : { local: mapped.value.cwdLocal, how: mapped.value.how, problem: null })

/** Counts and the title of one transcript as the import would write it. */
function figuresOf(model, stats, selectedBytes) {
  const { prompts, assistantMessages, toolCalls, toolNotes, notices, unclassified, estimatedTokens, textBytes } = stats
  return {
    title: cleanTitle(stats.title),
    lastAt: isoTime(model.identity.lastAtMs),
    counts: { entries: model.entries.length, dropped: model.context.truncation.entriesDropped, prompts, assistantMessages, toolCalls, toolNotes, notices, unclassified },
    estimate: { tokens: estimatedTokens, textBytes },
    selectedBytes,
  }
}

const maskedOf = (warnings) => warnings.filter(({ code }) => /^secret-(masked|found):/.test(code)).reduce((sum, { count }) => sum + count, 0)

// ---- project rules ----

/**
 * The project rules of one directory: a digest of the deny and ask rules and of the
 * settings files that were refused, whose rules are lost.
 * @param {object} pack - an `InstructionPack`.
 * @returns {{digest: string, refused: string[]}} `refused` holds `settings-refused` codes.
 */
function policyOf({ permissions: { deny, ask }, warnings }) {
  const refused = warnings.map(({ code }) => code).filter((code) => code.startsWith('settings-refused')).sort()
  const rules = [deny, ask].map((list) => list.map(({ tool, claudeTool, specifier, source, raw }) => [tool, claudeTool, specifier, source, raw]))
  return { digest: createHash('sha256').update(JSON.stringify([rules, refused])).digest('hex'), refused }
}

/** The rules of a chosen linked session, which come from its own directory. */
async function childPolicy({ config, seam, home, loadPack = loadProjectPack }, cwd) {
  if (cwd === null) return ok(null)
  const pack = await loadPack({ cwdLocal: cwd, config, home }, seam)
  return isErr(pack) ? pack : ok(policyOf(pack.value))
}

// ---- names ----

/**
 * The teammate names of linked sessions (linked-sessions 5.5): a function of the
 * name hint and the local id. Equal names get a number in the order of the ids.
 * @param {{localId: string, nameHint: string|null}[]} nodes
 * @returns {Map<string, string>} name by local id.
 */
export function teammateNames(nodes) {
  const names = new Map()
  const taken = new Set()
  for (const { localId, nameHint } of [...nodes].sort((a, b) => (a.localId < b.localId ? -1 : 1))) {
    const hex = localId.slice('local_'.length)
    const hint = (nameHint ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+/, '').slice(0, MAX_NAME_HINT).replace(/-+$/, '')
    const base = hint === '' ? `linked-${hex.slice(0, 8)}` : `${hint}-${hex.slice(0, 6)}`
    let name = base
    for (let n = 2; taken.has(name); n++) name = `${base.slice(0, MAX_NAME - 1 - String(n).length)}-${n}`
    taken.add(name)
    names.set(localId, name)
  }
  return names
}

// ---- linked sessions ----

/** The graph with the user's answers for ambiguous links (linked-sessions 5.2). */
export async function applyMap(graph, map = {}, store) {
  const nodes = [...graph.nodes]
  for (const [localId, uuid] of Object.entries(map)) {
    const at = nodes.findIndex((node) => node.localId === localId)
    if (at < 0) return badChild(localId, 'not-listed', 'A local id in `map` is not a linked session of this transcript.')
    const node = nodes[at]
    if (node.status === 'resolved' && node.activeId === uuid) continue
    if (node.status !== 'ambiguous' || !node.claudeIds.includes(uuid) || uuid === graph.root.transcriptId) {
      return badChild(localId, 'ambiguous-link', 'A uuid in `map` is not one of the candidates of that linked session.')
    }
    const found = await store.resolve({ transcriptId: uuid })
    if (isErr(found)) return { ...found, child: localId }
    nodes[at] = { ...node, status: 'resolved', reason: null, activeId: uuid, folderKey: found.value.folderKey, evidence: [...node.evidence, 'user'] }
  }
  const linked = nodes.filter((node) => node.localId !== null)
  const count = (status) => linked.filter((node) => node.status === status).length
  return ok({ ...graph, nodes, stats: { linkedIds: linked.length, resolved: count('resolved'), ambiguous: count('ambiguous'), unresolved: count('unresolved') } })
}

/** Build the graph of a root model and apply the user's answers. */
export async function linkGraph({ store, config }, model, map, signal) {
  const graph = await buildGraph(model, {
    probeHeads: store.probeHeads, relatedIndex: store.relatedIndex, maxNodes: config['links.maxNodes'], maxDepth: config['links.maxDepth'], signal,
  })
  if (signal.aborted) return aborted()
  return applyMap(graph, map, store)
}

/** The candidates of a preview: the named ones first, then others in graph order. */
function candidatesOf(nodes, options, maxChildren) {
  const byId = new Map(nodes.map((node) => [node.localId, node]))
  for (const localId of new Set([...options.children, ...Object.keys(options.cwds)])) {
    if (!byId.has(localId)) return badChild(localId, 'not-listed', 'A local id is not a linked session of this transcript.')
  }
  for (const localId of options.children) {
    const { status, reason } = byId.get(localId)
    if (status !== 'resolved') return badChild(localId, reason, 'A linked session that is not resolved cannot be chosen.')
  }
  const uuids = options.children.map((localId) => byId.get(localId).activeId)
  if (new Set(uuids).size !== uuids.length) return badChild(options.children[0], 'ambiguous-link', 'Two chosen linked sessions are the same transcript.')
  const others = nodes.filter(({ localId, status }) => status === 'resolved' && !options.children.includes(localId))
  return ok([...options.children.map((localId) => byId.get(localId)), ...others].slice(0, maxChildren))
}

/** One line of the confirmed list, bound to the file that was read (5.3). */
const linkedEntry = ({ name, scanned, head, cwd }) => ({
  name, uuid: scanned.ref.transcriptId, folderKey: scanned.ref.folderKey, bytes: scanned.index.size, head, cwd, role: 'child',
})

/** Fingerprint, scan and directory of one linked session. */
async function scanChild(services, node, name, userChoice, admission) {
  const ref = { folderKey: node.folderKey, transcriptId: node.activeId }
  const probed = await services.store.probeHeads([ref], { signal: admission.signal })
  if (isErr(probed)) return probed
  const { head } = probed.value[0]
  if (head === null) return err('not-found', 'A linked transcript could not be read.')
  const scanned = await scanTranscript(services, ref, admission)
  if (isErr(scanned)) return scanned
  const recorded = recordedCwds(scanned.value.index)
  const mapped = await mapDirectory(services, recorded, userChoice)
  const child = { localId: node.localId, name, scanned: scanned.value, head, recorded, userChoice, shownCwd: showCwd(mapped), cwd: isErr(mapped) ? null : mapped.value.cwdLocal }
  // A directory that the notice cannot carry would be lost after the import.
  if (child.cwd !== null && checkLinked({ [node.localId]: linkedEntry(child) }, 1).dropped > 0) {
    return ok({ ...child, cwd: null, shownCwd: { local: null, how: null, problem: 'cwd-not-allowed' } })
  }
  return ok(child)
}

/**
 * Scan the candidates in turn, then take one charge for the root and the chosen ones
 * before a line of a linked session is read for its figures. A chosen child that
 * fails stops the preview; another one only gets its reason.
 */
async function admitChildren(services, { candidates, names, options, rootBytes }, admission) {
  const { config } = services
  const chosen = []
  const others = []
  const problems = new Map()
  for (const node of candidates) {
    const isChosen = options.children.includes(node.localId)
    const child = await scanChild(services, node, names.get(node.localId), options.cwds[node.localId], admission)
    if (admission.signal.aborted) return aborted()
    if (isErr(child)) {
      if (isChosen) return { ...child, child: node.localId }
      problems.set(node.localId, child.code)
    } else if (isChosen && child.value.cwd === null) {
      return badChild(node.localId, child.value.shownCwd.problem, 'A chosen linked session has no allowed working directory. Give one in `cwds`.')
    } else if (isChosen) {
      const policy = await childPolicy(services, child.value.cwd)
      if (isErr(policy)) return { ...policy, child: node.localId }
      chosen.push({ ...child.value, policy: policy.value })
    } else others.push(child.value)
  }
  const totalBytes = chosen.reduce((sum, { scanned }) => sum + scanned.selectedBytes, rootBytes)
  if (totalBytes > config['links.maxTreeBytes']) return tooLarge('The chosen sessions are larger than links.maxTreeBytes. Choose fewer linked sessions.')
  const charge = admission.reserve(chosen.reduce((sum, { scanned }) => sum + readCharge(scanned.selectedBytes), readCharge(rootBytes)))
  if (isErr(charge)) return charge

  // The others are shown for information, so they only use what is left.
  let shownBytes = totalBytes
  const admitted = [...chosen]
  for (const child of others) {
    const { selectedBytes } = child.scanned
    const extra = shownBytes + selectedBytes > config['links.maxTreeBytes'] ? tooLarge('') : admission.reserve(readCharge(selectedBytes))
    if (isErr(extra)) problems.set(child.localId, extra.code)
    else {
      shownBytes += selectedBytes
      admitted.push(child)
    }
  }
  return ok({ chosen, others, admitted, problems, totalBytes })
}

// ---- the key ----

const orderedEntries = (record) => Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1))

/** The options of one preview, complete, so that equal ones compare equal. */
export const optionsOf = ({ cwd = null, window = null, rules, reimport = false, children = [], cwds = {}, map = {} }, config) => ({
  // The configuration can switch the rules off for all, and then no option brings them back (hooks-policy 5).
  cwd, window, rules: config['policy.enforceProjectRules'] === false ? 'off' : rules ?? 'on', reimport, children: [...children].sort(), cwds, map,
})

/**
 * The preview key (ui.md 6): everything that one confirmation is bound to.
 * A file is bound by its change time too, which no program can put back, and so is every
 * file beside a transcript that its reading looks up.
 * @param {object} parts - `root`, `children` (the chosen ones), `skills`, `options`.
 * @returns {string} the token of the preview.
 */
export function keyOf({ root, children, skills, options }) {
  const file = ({ ref, size, mtimeMs, ctimeMs, head, cwd, policy, sidecars = [] }) => [
    ref.folderKey, ref.transcriptId, size, mtimeMs, ctimeMs, head, cwd, policy?.digest ?? null, sidecars.map(({ name, identity, title }) => [name, identity, title]),
  ]
  const text = JSON.stringify([
    3, file(root),
    children.map((child) => [child.localId, child.name, ...file(child)]).sort(([a], [b]) => (a < b ? -1 : 1)),
    skills.map(({ name, source, relPath }) => [name, source, relPath].join('\n')).sort(),
    { ...options, cwds: orderedEntries(options.cwds), map: orderedEntries(options.map) },
  ])
  return createHash('sha256').update(text).digest('base64url').slice(0, TOKEN_CHARS)
}

const rootPart = ({ ref, index }, cwd, policy, sidecars) => ({ ref, size: index.size, mtimeMs: index.mtimeMs, ctimeMs: index.ctimeMs, head: index.headFingerprint, cwd, policy, sidecars })
const childPart = ({ localId, name, scanned, head, cwd, policy }, sidecars) => ({ localId, name, ...rootPart(scanned, cwd, policy, sidecars), head })

const skillEntriesOf = (pack) => cleanSkillEntries(pack.skills.map(({ name, source, relPath }) => ({ name, source, relPath })))

// ---- preview ----

/** Rows for every linked session of the graph, in its order. */
function rowsOf(nodes, names, { chosen, others, problems }, figures) {
  const scanned = new Map([...chosen, ...others].map((child) => [child.localId, child]))
  return nodes.map((node) => {
    const child = scanned.get(node.localId)
    const problem = problems.get(node.localId) ?? child?.shownCwd.problem ?? (node.status === 'resolved' && child === undefined ? 'not-previewed' : null)
    return {
      localId: node.localId,
      name: names.get(node.localId),
      status: node.status,
      reason: node.reason ?? problem,
      evidence: node.evidence,
      transcriptId: node.activeId,
      candidates: node.status === 'ambiguous' ? node.claudeIds : [],
      folderKey: node.folderKey,
      cwd: child?.shownCwd ?? null,
      refusedSettings: child?.policy?.refused ?? [],
      title: null, lastAt: isoTime(node.lastAtMs), counts: null, estimate: null, selectedBytes: child?.scanned.selectedBytes ?? null,
      ...figures.get(node.localId),
      isSelectable: child !== undefined && child.cwd !== null,
      isSelected: chosen.some(({ localId }) => localId === node.localId),
    }
  })
}

/**
 * Read a transcript and its linked sessions for one preview.
 *
 * @param {object} services - `store`, `seam`, `config`, `home`, `now`, `gates`, and
 *   `loadPack` for tests.
 * @param {{ref: object, options: object, available: Set<string>|null}} request -
 *   `options` of `optionsOf`.
 * @param {object} admission - of the gate; it holds the lock of the root.
 * @returns {Promise<object>} Result of `{ token, root, children, model, pack, ... }`.
 *   `token` is null when the working directory is not usable, because such a
 *   preview cannot be confirmed.
 */
export async function previewTree(services, { ref, options, available }, admission) {
  const { config, seam, home, now, gates, loadPack = loadProjectPack } = services
  const { signal } = admission
  if (options.children.length > config['links.maxChildren']) return tooLarge('More linked sessions than links.maxChildren were chosen.')
  const scanned = await scanTranscript(services, ref, admission)
  if (isErr(scanned)) return scanned
  const { index, selectedBytes } = scanned.value
  const charge = admission.reserve(readCharge(selectedBytes))
  if (isErr(charge)) return charge
  const window = options.window ?? undefined
  const seen = new Map()
  const read = await readTranscript(services, scanned.value, { window, signal, sidecars: seen })
  if (isErr(read)) return read
  const model = read.value
  const sidecars = [...seen.values()]
  // The lines of the root name its links, so it is read alone. What is left of it is
  // as small as the window, and its charge must not stand beside those of the scans.
  charge.value()

  const mapped = await mapDirectory(services, recordedCwds(index), options.cwd ?? undefined)
  const cwd = isErr(mapped) ? null : mapped.value.cwdLocal
  const pack = cwd === null ? ok(null) : await loadPack({ cwdLocal: cwd, config, home }, seam)
  if (isErr(pack)) return pack
  const skills = pack.value === null ? [] : skillEntriesOf(pack.value)

  const graph = await linkGraph(services, model, options.map, signal)
  if (isErr(graph)) return graph
  const nodes = graph.value.nodes.filter(({ localId }) => localId !== null)
  const names = teammateNames(nodes)
  const candidates = candidatesOf(nodes, options, config['links.maxChildren'])
  if (isErr(candidates)) return candidates
  const tree = await admitChildren(services, { candidates: candidates.value, names, options, rootBytes: selectedBytes }, admission)
  if (isErr(tree)) return tree
  const { chosen, admitted, totalBytes } = tree.value

  const seedOptions = { nowMs: now(), config, toolInfo: { available }, rules: options.rules, gates }
  const linked = Object.fromEntries(chosen.map((child) => [child.localId, linkedEntry(child)]))
  const { stats } = await toSeedWithBreaks(model, { ...seedOptions, sessionId: sessionIdFor(ref.transcriptId), cwdLocal: cwd ?? '/', pack: pack.value ?? undefined, linked, skills })
  if (stats.noticeBytes > config['import.seedNoticeMaxBytes']) return tooLarge('The seed notice does not fit. Raise import.seedNoticeMaxBytes or choose fewer linked sessions.')

  const figures = new Map()
  const childSidecars = new Map()
  let maskedInChildren = 0
  for (const child of admitted) {
    const seenByChild = new Map()
    const childModel = await readTranscript(services, child.scanned, { window, signal, sidecars: seenByChild })
    if (isErr(childModel)) {
      if (signal.aborted || chosen.includes(child)) return { ...childModel, child: child.localId }
      tree.value.problems.set(child.localId, childModel.code)
      continue
    }
    const { stats: childStats } = await toSeedWithBreaks(childModel.value, {
      ...seedOptions, sessionId: sessionIdFor(child.scanned.ref.transcriptId), cwdLocal: child.cwd ?? '/', role: 'child', root: ref.transcriptId,
    })
    figures.set(child.localId, figuresOf(childModel.value, childStats, child.scanned.selectedBytes))
    childSidecars.set(child.localId, [...seenByChild.values()])
    if (chosen.includes(child)) maskedInChildren += maskedOf(childModel.value.diagnostics.warnings)
  }

  // The call can have been cancelled in a break of the last seed.
  if (signal.aborted) return aborted()

  const sidecarsOf = ({ localId }) => childSidecars.get(localId)
  return ok({
    token: cwd === null ? null : keyOf({
      root: rootPart(scanned.value, cwd, policyOf(pack.value), sidecars), children: chosen.map((child) => childPart(child, sidecarsOf(child))), skills, options,
    }),
    root: { ...figuresOf(model, stats, selectedBytes), cwd: showCwd(mapped) },
    children: rowsOf(nodes, names, tree.value, figures),
    totals: { transcripts: 1 + chosen.length, selectedBytes: totalBytes, maxTreeBytes: config['links.maxTreeBytes'], masked: maskedOf(model.diagnostics.warnings) + maskedInChildren },
    graph: graph.value,
    model: { mode: model.context.mode, stable: model.source.stable, truncation: model.context.truncation, tools: model.tools, warnings: model.diagnostics.warnings, isInterrupted: model.context.interruptedTail },
    pack: pack.value,
    skills: stats.skills,
    skillsLeftOut: config['skills.expose'] === 'imported' ? skills.length - stats.skills.length : 0,
    warnings: stats.warnings,
    // What an import needs to look at the same files again.
    confirmed: {
      linked,
      sidecars: namesOf(sidecars),
      children: chosen.map((child) => ({
        localId: child.localId, name: child.name, ref: child.scanned.ref, recorded: child.recorded, userChoice: child.userChoice, sidecars: namesOf(sidecarsOf(child)),
      })),
    },
  })
}

// ---- import ----

/** The state of one confirmed linked session now. Its lines are not read. */
async function recheckChild(services, child, signal) {
  const { store } = services
  const stat = await store.stat(child.ref)
  if (isErr(stat)) return stat
  const probed = await store.probeHeads([child.ref], { signal })
  if (isErr(probed)) return probed
  const mapped = await mapDirectory(services, child.recorded, child.userChoice)
  const cwd = isErr(mapped) ? null : mapped.value.cwdLocal
  const policy = await childPolicy(services, cwd)
  if (isErr(policy)) return policy
  const sidecars = await lookAtSidecars(store, child.ref, child.sidecars)
  return ok({ ...child, ...stat.value, head: probed.value[0].head, cwd, policy: policy.value, sidecars })
}

/**
 * True when every transcript still has the size and the times it had, and every file
 * beside it that was looked up the state it had.
 * @param {{store: object}} services
 * @param {{ref: object, size: number, mtimeMs: number, ctimeMs: number, sidecars: object[]}[]} files - of `recheckTree`.
 */
export async function areUnchanged({ store }, files) {
  for (const { ref, size, mtimeMs, ctimeMs, sidecars } of files) {
    const { ok: isThere, value } = await store.stat(ref)
    if (!isThere || value.size !== size || value.mtimeMs !== mtimeMs || value.ctimeMs !== ctimeMs) return false
    if (!sameStates(await lookAtSidecars(store, ref, namesOf(sidecars)), sidecars)) return false
  }
  return true
}

/**
 * Look at the files of a confirmed preview again.
 * @param {object} services - as for `previewTree`.
 * @param {{ref: object, options: object, sidecars: string[], children: object[]}} request -
 *   `sidecars` and `children` of `confirmed` of the preview.
 * @param {object} admission
 * @returns {Promise<object>} Result of `{ token, scanned, cwd, files }`; the token
 *   differs from that of the preview when anything changed, and `files` is for
 *   `areUnchanged` after the lines were read.
 */
export async function recheckTree(services, { ref, options, sidecars, children }, admission) {
  const { config, seam, home, loadPack = loadProjectPack } = services
  const scanned = await scanTranscript(services, ref, admission)
  if (isErr(scanned)) return scanned
  const mapped = await mapDirectory(services, recordedCwds(scanned.value.index), options.cwd ?? undefined)
  if (isErr(mapped)) return mapped
  const { cwdLocal: cwd } = mapped.value
  const pack = await loadPack({ cwdLocal: cwd, config, home }, seam)
  if (isErr(pack)) return pack
  const checked = []
  for (const child of children) {
    const now = await recheckChild(services, child, admission.signal)
    if (isErr(now)) return { ...now, child: child.localId }
    checked.push(now.value)
  }
  if (admission.signal.aborted) return aborted()
  const root = rootPart(scanned.value, cwd, policyOf(pack.value), await lookAtSidecars(services.store, ref, sidecars))
  return ok({ token: keyOf({ root, children: checked, skills: skillEntriesOf(pack.value), options }), scanned: scanned.value, cwd, files: [root, ...checked] })
}
