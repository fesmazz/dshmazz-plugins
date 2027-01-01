/**
 * Enforcement of the imported project rules (C8; hooks-policy.md 5; threat
 * model TB4, T-28, T-55, T-62).
 *
 * The `deny` and `ask` rules of a continued Session restrict that Session and
 * its subagents. They never grant anything: the listener returns `deny`, `ask` or
 * what the other listeners decided, and the guard can only deny.
 *
 * DSH runs the `tools/pre-execute` listeners, then asks the user when they say
 * `ask`, and runs the guards only on a call that is allowed. The first listener
 * that does not call `next()` decides, so another plugin can answer `allow`
 * before this listener is reached. The guard therefore checks the rules again,
 * and denies a call that an `ask` rule covers and that the user did not allow.
 *
 * A guard is synchronous and cannot resolve links. It uses the real paths that the
 * listener found for the same call. Without them a path rule cannot be excluded, so
 * a call that it could be about is denied. A link that is changed while the user is
 * asked is not seen: the seam has no synchronous lookup.
 *
 * A listener in front can turn the question into an `allow`. DSH writes each question
 * and its answer to the Session, so the guard looks there for the answer of the user.
 *
 * Rule text comes from a repository. No message, log or code holds any of it.
 */

import { posix } from 'node:path'
import { registerCodes } from './codes.js'
import { denial } from './denial.js'
import { isOk } from './result.js'
import { absolutePath, createMeter, matchPermissions, pathArguments } from './settings.js'

registerCodes('policy', {
  'rule-ask': 'info',
  'rule-ask-bypassed': 'warning',
  'rule-deny': 'info',
})

/** Missing directories above a new file that are followed. */
const MAX_MISSING_LEVELS = 64
/**
 * Lookups in the file system for one call. A patch of `MAX_PATHS` new files in a tree of
 * nine Sessions needs about 5,000.
 */
const MAX_LOOKUPS = 8192

const TEXTS = Object.freeze({
  deny: (number, tool) => `Blocked by project rule #${number} (${tool}) imported from the Claude settings. Imported rules can only restrict. Choose another approach or ask the user.`,
  ask: (number, tool) => `Project rule #${number} imported from the Claude settings asks for confirmation for ${tool}.`,
  bypassed: (number) => `Project rule #${number} asks for confirmation and no confirmation was requested; action stopped.`,
  failed: 'Project rules could not be evaluated; action stopped.',
})

// ---- paths ----

const MISSING = Symbol('missing')

/**
 * The lookups of one call. Each name is looked up once in the real directory it is in,
 * and nothing is looked up below a missing directory, so that the many paths of a patch
 * share their work. Once `MAX_LOOKUPS` are used, every other name is unknown.
 * @param {{realpath: Function, lstat: Function}} candidate - of the read seam.
 * @returns {(path: string) => Promise<string|null>} see `realPathOf`.
 */
function createLookup({ realpath, lstat }) {
  const places = new Map()
  let left = MAX_LOOKUPS

  /** The real path of a name, `MISSING`, or null when it is not known. */
  async function look(path) {
    if (left-- <= 0) return null
    const real = await realpath(path)
    if (isOk(real)) return real.value
    if (real.code !== 'not-found' || left-- <= 0) return null
    // A link to a missing target is unknown: a write through it would create the target.
    const itself = await lstat(path)
    return !isOk(itself) && itself.code === 'not-found' ? MISSING : null
  }

  /**
   * The real path, or null when it is not known. A file that does not exist yet has the
   * real path of the directory above it. Links are followed before `..` is taken, as the
   * system does. DSH refuses a path whose `..` crosses a missing directory; here such a
   * directory counts as a plain one, which is what it is when it is created later.
   */
  return async function realPathOf(path) {
    let current = '/'
    let missing = 0
    for (const name of path.split('/')) {
      if (name === '' || name === '.') continue
      if (name === '..') {
        current = posix.dirname(current)
        missing = Math.max(0, missing - 1)
        continue
      }
      const next = `${current === '/' ? '' : current}/${name}`
      if (missing === 0 && !places.has(next)) places.set(next, await look(next))
      const place = missing === 0 ? places.get(next) : MISSING
      if (place === null) return null
      current = place === MISSING ? next : place
      if (place === MISSING && ++missing > MAX_MISSING_LEVELS) return null
    }
    return current
  }
}

/**
 * The absolute paths a call names, `null` for what cannot be read: `lexical` without dot
 * segments, and `spellings` to look up. The system follows a link before it takes `..`,
 * so the real path of `link/../key` is not that of `key`.
 */
function namedPaths(call, bases) {
  const named = pathArguments(call)
  if (named === null) return [null]
  const found = new Map()
  for (const path of named) {
    for (const base of bases) {
      const lexical = absolutePath(path, base)
      if (lexical === null) return [null]
      if (!found.has(lexical)) found.set(lexical, new Set([lexical]))
      if (path.includes('..')) found.get(lexical).add(path.startsWith('/') ? path : `${base}/${path}`)
    }
  }
  return [...found].map(([lexical, spellings]) => ({ lexical, spellings: [...spellings] }))
}

// ---- the question to the user ----

/** Our question together with that of a later listener, whose reason the user must see too. */
function joinedAsk(ours, other) {
  if (other?.kind !== 'ask') return ours
  const join = (text) => (typeof text === 'string' && text !== '' ? `${ours.reason} ${text}` : ours.reason)
  const localized = Object.entries(other.displayReason ?? {}).map(([locale, text]) => [locale, join(text)])
  return { kind: 'ask', reason: join(other.reason), displayReason: { en: join(other.reason), ...Object.fromEntries(localized) } }
}

/**
 * True when the user allowed the call. `from` is the length of the Session log when the
 * question was put: a call id comes from the model and can repeat an older one.
 */
function wasAllowed({ agent, callId }, from) {
  if (!Number.isSafeInteger(from)) return false
  const questions = new Set()
  for (const { type, data } of agent.session.snapshotEvents(from)) {
    if (type === 'approval/asked' && data.callId === callId) questions.add(data.id)
    if (type === 'approval/decided' && data.outcome === 'allowed-once' && questions.has(data.id)) return true
  }
  return false
}

// ---- decision ----

/** The entries whose rules apply: those of a joined entry, without the ones switched off. */
function activeSources(entry) {
  const sources = entry === undefined ? [] : entry.sources ?? [entry]
  return sources.filter(({ marker, rules }) => marker?.rules !== 'off' && rules.deny.length + rules.ask.length > 0)
}

/**
 * @param {object} services
 * @param {(agent: object) => object|undefined} services.governedBy - from deliver.js.
 * @param {{candidate: {realpath: Function, lstat: Function}}} services.seam
 * @param {string} services.home
 * @param {{get: (session: object) => string}} [services.workingDirectory] - `ctx.workingDirectory`.
 * @param {(code: string) => void} services.report
 * @returns {{onPreExecute: Function, guard: Function}}
 */
export function createRulePolicy({ governedBy, seam, home, workingDirectory, report }) {
  /**
   * What the listener found out about a call, for the guard. Both are keyed by the
   * execution itself, which DSH hands to the listener and to the guard: a call id
   * comes from the model and can repeat in another Session.
   */
  const resolutions = new WeakMap()
  /** The length of the Session log when the listener asked about a call. */
  const asked = new WeakMap()
  let realHome

  /**
   * The directories a relative path can start from: where the tools of the agent
   * work now, which can change during the Session, and the directory of the import.
   */
  function basesOf(exec, source) {
    const session = exec.agent?.session
    const current = workingDirectory?.get(session) ?? session?.header?.cwd
    return [...new Set([current ?? source.cwdLocal, source.cwdLocal])]
  }

  async function resolve(exec, sources) {
    realHome ??= seam.candidate.realpath(home).then((real) => (isOk(real) ? real.value : home))
    const paths = new Set(sources.flatMap((source) => namedPaths(exec, basesOf(exec, source)).flatMap((path) => path?.spellings ?? [])))
    const realPathOf = createLookup(seam.candidate)
    const reals = new Map()
    for (const path of paths) reals.set(path, await realPathOf(path))
    return { reals, home: await realHome }
  }

  /**
   * The first rule that applies, any `deny` before any `ask`. `number` is the place
   * in the list of its own pack, as the preview counts it.
   * @param {boolean} isStrict - take a real path that nobody looked up as unknown,
   *   which every path rule matches, instead of leaving it out.
   * @returns {{found: object|null, isPartial: boolean}} `isPartial` when one was left out.
   */
  function match(exec, sources, { reals, home: base }, isStrict = true) {
    let ask = null
    let isPartial = false
    // One budget for all packs: a tree of Sessions must not multiply the work.
    const meter = createMeter()
    for (const source of sources) {
      const resolvedPaths = namedPaths(exec, basesOf(exec, source)).flatMap((path) => {
        if (path === null) return [null]
        const known = isStrict ? path.spellings : path.spellings.filter((spelling) => reals.has(spelling))
        isPartial ||= known.length < path.spellings.length
        return [path.lexical, ...known.map((spelling) => reals.get(spelling) ?? null)]
      })
      // The spellings of most paths lead to one place, which is compared once.
      const call = { name: exec.name, arguments: exec.arguments, resolvedPaths: [...new Set(resolvedPaths)] }
      const found = matchPermissions(source.rules, call, { cwd: source.cwdLocal, projectRoot: source.projectRoot, home: base }, meter)
      if (found?.decision === 'deny') return { found, isPartial }
      ask ??= found
    }
    return { found: ask, isPartial }
  }

  /** The restriction the rules put on a call, or undefined. */
  async function decide(exec) {
    try {
      const sources = activeSources(governedBy(exec.agent))
      if (sources.length === 0) return undefined
      const resolution = await resolve(exec, sources)
      resolutions.set(exec, resolution)
      const { found } = match(exec, sources, resolution)
      if (found === null) return undefined
      const { decision, number, rule: { tool } } = found
      report(`rule-${decision}`)
      if (decision === 'deny') return { kind: 'deny', ...denial('rule-deny', TEXTS.deny(number, tool)) }
      const reason = TEXTS.ask(number, tool)
      return { kind: 'ask', reason, displayReason: { en: reason } }
    } catch {
      report('hook-error')
      return { kind: 'deny', ...denial('hook-error', TEXTS.failed) }
    }
  }

  async function onPreExecute(exec, next) {
    const decision = await decide(exec)
    if (decision === undefined) return next()
    if (decision.kind === 'deny') return decision
    // A confirmation must not hide that a later listener refuses the call.
    const other = await next()
    if (other?.kind === 'deny' || other?.kind === 'cancel') return other
    asked.set(exec, exec.agent.session.seq)
    return joinedAsk(decision, other)
  }

  function guard(exec) {
    try {
      const askedAt = asked.get(exec)
      asked.delete(exec)
      const sources = activeSources(governedBy(exec.agent))
      if (sources.length === 0) return undefined
      const resolution = resolutions.get(exec) ?? { reals: new Map(), home }
      const { found, isPartial } = match(exec, sources, resolution, false)
      if (found?.decision === 'deny') {
        report('rule-deny')
        return denial('rule-deny', TEXTS.deny(found.number, found.rule.tool))
      }
      const isAllowed = askedAt !== undefined && wasAllowed(exec, askedAt)
      if (found !== null && !isAllowed) {
        report('rule-ask-bypassed')
        return denial('rule-ask-bypassed', TEXTS.bypassed(found.number))
      }
      if (!isPartial) return undefined
      const { found: possible } = match(exec, sources, resolution)
      if (possible === null || (possible.decision === 'ask' && isAllowed)) return undefined
    } catch {
      // Falls through to the denial.
    }
    report('hook-error')
    return denial('hook-error', TEXTS.failed)
  }

  return { onPreExecute, guard }
}
