/**
 * The opt-in gates of the plugin configuration (C8; hooks-policy.md 6; threat
 * model T-49, T-50, T-60). They are `ctx.tools.guard` functions, so they can deny
 * a call and nothing else, and no listener can lift a denial. The stop gate also has
 * two listeners, which count and steer (`stop-gate.js`).
 *
 * A gate that is enabled with an invalid configuration denies every call of its
 * tools: the owner wanted a gate there. The configuration is read once, from the
 * plugin row only.
 *
 * Matching uses no regular expression made from the configuration: the prefix is a
 * literal and the review words are looked up in a set, in one pass over a bounded
 * part of the text.
 */

import { registerCodes } from './codes.js'
import { CONFIG_KEYS } from './config.js'
import { denial } from './denial.js'
import { err } from './result.js'
import { createStopGate } from './stop-gate.js'

registerCodes('gates', {
  'hook-config-invalid': 'error',
  'hook-cost-justification': 'info',
  'hook-gate-off': 'error',
  'hook-model-policy': 'info',
})

/** The part of a field that is read. */
export const MAX_FIELD_CHARS = 64 * 1024
export const MAX_FIELD_LINES = 400
const MAX_PREFIX_CHARS = 80
const MAX_REVIEW_WORDS = 16

const TEXTS = Object.freeze({
  costJustification: 'Cost justification missing: start the brief with a line "Cost choice: <option>; because <condition>; guard: <guard>".',
  modelPolicy: 'Model policy: choose a stronger model for a review.',
  refused: (name) => `Gate ${name} is enabled but its configuration is invalid; its tools are blocked until the owner fixes it.`,
  failed: (name) => `Hook error (${name}); action stopped`,
})

// ---- configuration ----

const isText = (value, max = Infinity) => typeof value === 'string' && value.length > 0 && value.length <= max
const isTextList = (value) => Array.isArray(value) && value.every((item) => isText(item))
const isToolName = (value) => isText(value, 128) && !/\s/.test(value)
const isToolList = (value) => Array.isArray(value) && value.length > 0 && value.every(isToolName)
/** White space before a line is skipped, so a prefix that starts with it would never match. */
const isPrefix = (value) => isText(value, MAX_PREFIX_CHARS) && !/^\s|[\p{Cc}\u2028\u2029]/u.test(value)
const isWordList = (value) => isTextList(value) && value.length > 0 && value.length <= MAX_REVIEW_WORDS && value.every((word) => /^[a-z0-9-]{1,32}$/.test(word))

const KNOWN_KEYS = new Set(CONFIG_KEYS.map(({ key }) => key))
const defaultOf = (key) => CONFIG_KEYS.find((entry) => entry.key === key).default

/** The checks of the leaf keys below `hooks.<gate>.`; `enabled` and `tools` are common. */
const CHECKS = Object.freeze({
  stopGate: { maxAddedLines: (value) => Number.isSafeInteger(value) && value >= 0, steer: (value) => typeof value === 'boolean' },
  costJustification: { field: isText, linePrefix: isPrefix },
  modelPolicy: { field: isText, lightModels: isTextList, reviewWords: isWordList },
})

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** `hooks:` with nothing below it asks for no gate. */
const isEmptyHooks = (key, value) => key === 'hooks' && (value === null || value === undefined || (isRecord(value) && Object.keys(value).length === 0))

/** A key in the wrong form that only says that something is off, so no tool has to be blocked for it. */
const asksForNothing = ([key, value]) => key.endsWith('.enabled') && value === false

/**
 * The keys below `hooks` that no setting has, with their values. A gate that is
 * written as nested objects is read as its dotted keys, so that it can be named.
 * @returns {[string, unknown][]}
 */
function unknownHookKeys(row) {
  const found = []
  const visit = (key, value) => {
    const children = isRecord(value) && key.split('.').length < 3 ? Object.entries(value) : []
    if (children.length === 0) found.push([key, value])
    for (const [name, child] of children) visit(`${key}.${name}`, child)
  }
  for (const [key, value] of Object.entries(row)) {
    if ((key === 'hooks' || key.startsWith('hooks.')) && !KNOWN_KEYS.has(key) && !isEmptyHooks(key, value)) visit(key, value)
  }
  return found
}

/** True when an unknown key names the gate, or names none and so could mean each. */
function isAboutGate(key, name) {
  const [, named] = key.split('.')
  return named === name || named === undefined || !Object.hasOwn(CHECKS, named)
}

/**
 * The settings of one gate. `config` alone does not show a mistake, because the
 * normalization has put a default in its place, so the plugin row is read as well. A
 * key of the row that no setting has refuses its gate, whatever `enabled` says: what
 * the owner wanted of the gate is not known, unless such keys only switch it off.
 * @param {[string, unknown][]} unknown - the unknown keys that can be about this gate.
 * @returns {{name: string, state: 'off'|'on'|'refused', settings: object}} the tools
 *   of a refused gate are those named and the default ones.
 */
function readGate(name, valueOf, unknown) {
  const checks = { enabled: (value) => typeof value === 'boolean', tools: isToolList, ...CHECKS[name] }
  const settings = {}
  let isValid = true
  for (const [leaf, isLeafValid] of Object.entries(checks)) {
    const key = `hooks.${name}.${leaf}`
    const value = valueOf(key)
    settings[leaf] = value
    if (isLeafValid(value)) continue
    isValid = false
    settings[leaf] = leaf === 'tools' ? [value, defaultOf(key)].flat().filter((tool) => typeof tool === 'string') : defaultOf(key)
  }
  // Only a plain `false` switches a gate off; any other value was meant to say something.
  const isOff = valueOf(`hooks.${name}.enabled`) === false
  if (unknown.every(asksForNothing)) return { name, state: isOff ? 'off' : isValid ? 'on' : 'refused', settings }
  const meant = unknown.filter(([key]) => key === `hooks.${name}.tools`).flatMap(([, value]) => value).filter((tool) => typeof tool === 'string')
  return { name, state: 'refused', settings: { ...settings, tools: [...settings.tools, ...meant] } }
}

/**
 * @param {Record<string, unknown>} config - the normalized configuration.
 * @param {unknown} [rowConfig] - the configuration of the plugin row as it was written.
 * @returns {{gates: object[], isForAll: boolean, isScopeValid: boolean, hasUnknownKeys: boolean}}
 *   a scope that is not valid counts as the wider one.
 */
export function readGates(config, rowConfig) {
  const row = rowConfig !== null && typeof rowConfig === 'object' ? rowConfig : {}
  const valueOf = (key) => (Object.hasOwn(row, key) ? row[key] : config[key])
  const scope = valueOf('hooks.scope')
  const unknown = unknownHookKeys(row)
  const isScopeUnknown = unknown.some(([key]) => key.split('.')[1] === 'scope')
  return {
    gates: Object.keys(CHECKS).map((name) => readGate(name, valueOf, unknown.filter(([key]) => isAboutGate(key, name)))),
    isForAll: scope !== 'continued' || isScopeUnknown,
    isScopeValid: (scope === 'continued' || scope === 'all') && !isScopeUnknown,
    hasUnknownKeys: unknown.length > 0,
  }
}

// ---- matching ----

/** Only A to Z: other letters can change their length or become an ASCII letter. */
const lowerAscii = (text) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase())

/** The start of a text that is read: at most 64 Ki characters and 400 lines. */
function boundedPart(text) {
  const part = text.slice(0, MAX_FIELD_CHARS)
  let end = -1
  for (let lines = 0; lines < MAX_FIELD_LINES; lines++) {
    end = part.indexOf('\n', end + 1)
    if (end === -1) return part
  }
  return part.slice(0, end)
}

/** True when a line starts with the prefix, after spaces and tabs. */
function hasLine(text, prefix) {
  const wanted = lowerAscii(prefix)
  return lowerAscii(boundedPart(text)).split('\n').some((line) => line.replace(/^[ \t]+/, '').startsWith(wanted))
}

/** True when one of the words stands alone; `-` belongs to a word. */
function hasWord(text, words) {
  for (const [word] of lowerAscii(boundedPart(text)).matchAll(/[a-z0-9-]+/g)) {
    if (words.has(word)) return true
  }
  return false
}

const fieldOf = ({ arguments: args }, field) => (args !== null && typeof args === 'object' && Object.hasOwn(args, field) ? args[field] : undefined)

// ---- gates ----

/** The stateless gates: settings to a function that gives a denial or undefined. */
const RULES = Object.freeze({
  costJustification({ field, linePrefix }) {
    return (exec) => {
      const text = fieldOf(exec, field)
      return typeof text === 'string' && hasLine(text, linePrefix) ? undefined : denial('hook-cost-justification', TEXTS.costJustification)
    }
  },
  modelPolicy({ field, lightModels, reviewWords }) {
    const normalize = (id) => lowerAscii(id.trim())
    const light = new Set(lightModels.map(normalize))
    const words = new Set(reviewWords)
    return (exec) => {
      const [model, text] = [fieldOf(exec, 'model'), fieldOf(exec, field)]
      const isLightReview = typeof model === 'string' && light.has(normalize(model)) && typeof text === 'string' && hasWord(text, words)
      return isLightReview ? denial('hook-model-policy', TEXTS.modelPolicy) : undefined
    }
  },
})

/**
 * One guard for a gate that is not off. An error denies the tools of this gate and
 * no other call.
 */
function createGuard({ name, state, settings }, decideOn, isInScope, report) {
  const tools = new Set(settings.tools)
  const refusal = state === 'refused' ? denial('hook-config-invalid', TEXTS.refused(name)) : undefined
  const decide = refusal === undefined ? decideOn : () => refusal
  return (exec) => {
    if (!tools.has(exec.name)) return undefined
    try {
      const denied = isInScope(exec.agent) ? decide(exec) : undefined
      // A refused gate was reported at the start.
      if (denied !== undefined && denied !== refusal) report(denied.info.code)
      return denied
    } catch {
      report('hook-error')
      return denial('hook-error', TEXTS.failed(name))
    }
  }
}

/**
 * @param {object} services - those of `registerHooks`, and `report`, which receives each code.
 * @returns {{guards: Function[], stopGate: object|undefined, states: Record<string, 'off'|'on'|'refused'>,
 *   isConfigValid: boolean, resetStopGate: Function}} `stopGate` holds the listeners of a stop gate that is on.
 */
export function createGates(services) {
  const { config, rowConfig, governedBy, report } = services
  const { gates, isForAll, isScopeValid, hasUnknownKeys } = readGates(config, rowConfig)
  const isInScope = (agent) => isForAll || governedBy(agent) !== undefined
  const active = gates.filter(({ state }) => state !== 'off')
  const { settings } = active.find(({ name, state }) => name === 'stopGate' && state === 'on') ?? {}
  const stopGate = settings === undefined ? undefined : createStopGate(settings, { ...services, isInScope })
  const decisionOf = (gate) => (gate.state === 'refused' ? undefined : gate.name === 'stopGate' ? stopGate.decide : RULES[gate.name](gate.settings))
  return {
    guards: active.map((gate) => createGuard(gate, decisionOf(gate), isInScope, report)),
    stopGate,
    states: Object.freeze(Object.fromEntries(gates.map(({ name, state }) => [name, state]))),
    isConfigValid: !hasUnknownKeys && active.every(({ state }) => state === 'on') && (isScopeValid || active.length === 0),
    resetStopGate: (agent) => stopGate?.reset(agent) ?? err('hook-gate-off', 'The stop gate is not on.'),
  }
}
