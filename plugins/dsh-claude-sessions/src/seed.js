/**
 * The seed: the stored events of an imported Session (C6; session-import.md 3
 * and 4.3; threat model T-11, T-12, AC-10, AC-11).
 *
 * `toSeed` turns a normalized model into the events of an ordinary DSH
 * conversation. Everything in it is history: a call is written only with its
 * recorded answer, a human prompt as recalled text of this plugin, and all text
 * without a role of its own (summary, notices, results of unmapped tools) inside
 * a fence. Ids are counted here and never taken from the transcript.
 *
 * `validateSeed` is the plugin's own gate before anything is written. It is
 * stricter than DSH: only the ten event types of a plain conversation pass, no
 * message may pose as the current user, and every recorded call is answered.
 * The rules were compared with `dsh-session/src/{index,surface,repair}.ts` of
 * the target release.
 *
 * The module is pure: it executes nothing and performs no I/O.
 */

import { registerCodes } from './codes.js'
import { SOURCE_KIND, checkLinked, cleanSkillEntries, markerOf, readLinked, readMarker, readSkillEntries } from './continuation.js'
import { plainTitle } from './display.js'
import { noticeMessage, noticeSummary, noticeText, resultNoteMessage, summaryText } from './notice-template.js'
import { err, ok } from './result.js'
import { finish, finishWithBreaks } from './steps.js'
import { utf8ByteLength } from './text.js'
import { classify, displayName, mapCall, mapResult } from './toolmap.js'

registerCodes('seed', {
  'invalid-input': 'error',
  'empty-assistant': 'warning',
  'image-not-stored': 'warning',
})

/** DSH's Session format version; a plain-JS plugin cannot read the constant (SI-V1). */
export const SESSION_FORMAT_VERSION = 4

/** The only event types a seed may hold: none of them grants, asks or executes. */
export const SEED_EVENT_TYPES = Object.freeze([
  'turn/start', 'turn/end', 'step/start', 'step/end', 'system/message',
  'user/message', 'assistant/message', 'tool/call', 'tool/result', 'session/title',
])

const SUMMARY_MAX_CHARS = 120
const TITLE_MAX_BYTES = 80
/** Tool input is a string in an event, so real events are far flatter. */
const MAX_DEPTH = 32

const ENVELOPE_KEYS = new Set(['type', 'seq', 'time', 'data', 'surfaceOp', 'sourceEventSeqs'])
const HEADER_KEYS = ['version', 'id', 'createdAt', 'cwd', 'isSeeded']
const MESSAGE_TYPES = new Set(['system/message', 'user/message', 'assistant/message', 'tool/result'])
const SESSION_ID_RE = /^[a-z0-9-]{1,64}$/

const isCount = (value) => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
const isText = (value) => typeof value === 'string' && value !== ''

// ---- building ----

const PROVIDER = 'claude-sessions-import'
const MODEL_RE = /^[A-Za-z0-9._:-]{1,64}$/
const IMAGE_PLACEHOLDER = '[image omitted]'
/** Rough bytes per token for the estimate (SI-V12). */
const BYTES_PER_TOKEN = 3.5
const MAX_DATE_MS = 8.64e15

/** Stands in for a missing result. `validateModel` refuses such a model; if one
 * gets here, the call must still not look successful. */
const NO_RESULT = Object.freeze({
  tsMs: null,
  isError: true,
  blocks: Object.freeze([Object.freeze({ type: 'text', text: 'No result of this call was recorded. Its outcome is unknown; check before you repeat it.' })]),
})

const textBlock = (text) => ({ type: 'text', text })
const hasText = (block) => typeof block.text === 'string' && block.text.trim() !== ''
const pluginSource = (form, summary) => ({ kind: SOURCE_KIND, form, ...(summary === undefined ? {} : { summary }) })

const toolMapConfig = (config) => ({
  argBytes: config['toolMap.argBytes'],
  noteInputBytes: config['toolMap.noteInputBytes'],
  noteResultBytes: config['toolMap.noteResultBytes'],
})

/**
 * The image blocks of a model whose bytes were kept. The importer stores each
 * one and gives `toSeed` a `Map` from the block to its attachment reference.
 */
export function keptImages(model) {
  return model.entries.flatMap((entry) => entry.blocks ?? [])
    .filter((block) => block.type === 'image' && block.omitted !== true && isText(block.bytesBase64))
}

/** The pinned title (3.5). A session without a title gets one with its date. */
function titleOf({ title, lastAtMs }, nowMs, prefix) {
  const time = isCount(lastAtMs) && lastAtMs <= MAX_DATE_MS ? lastAtMs : nowMs
  return plainTitle(prefix + (plainTitle(title) ?? `Claude session ${new Date(time).toISOString().slice(0, 10)}`))
}

/**
 * Decide once how every call is shown, because the notice at the start already
 * needs the last plan.
 */
function* mapCalls(model, { config, linked, available }) {
  const names = new Map(Object.entries(linked).map(([localId, { name }]) => [localId, name]))
  const unsafe = new Map([...new Set(model.tools.map(({ name }) => name).filter((name) => displayName(name, 1) !== name))].map((name, index) => [name, index + 1]))
  const mappings = new Map()
  let lastPlan = null
  for (const block of model.entries.flatMap((entry) => (entry.kind === 'assistant' ? entry.blocks : []))) {
    if (block.type !== 'tool_use') continue
    const mapping = mapCall(block, { config, linked: names, available, unknownIndex: unsafe.get(block.name) ?? 0 })
    yield
    mappings.set(block, mapping)
    if (mapping.kind === 'call' && mapping.dsh === 'todo_write') lastPlan = mapping.arguments.todos
  }
  return { mappings, lastPlan }
}

/** Writes the events in order; it knows turns, steps, ids and time. */
class SeedWriter {
  constructor({ startMs, title }) {
    this.events = []
    this.time = startMs
    this.title = title
    this.turn = 0
    this.step = 0
    this.messages = 0
    this.calls = 0
    /** An assistant message exists in the open turn, and then also in its open step. */
    this.answered = false
    /** Quoted messages that wait for the next step. */
    this.pending = []
    this.textBytes = 0
  }

  /** Move the clock forward; a time that is missing or earlier changes nothing. */
  at(tsMs) {
    if (isCount(tsMs)) this.time = Math.max(this.time, tsMs)
  }

  add(type, data, extra) {
    const seq = this.events.length
    this.events.push({ type, seq, time: this.time, data, ...extra })
    return seq
  }

  message(role, content, source, extra) {
    for (const { text = '', arguments: args = '' } of content) this.textBytes += utf8ByteLength(text) + utf8ByteLength(args)
    return { id: `m-${++this.messages}`, role, content, source, ...extra }
  }

  user(content, source) {
    this.add('user/message', this.message('user', content, source), { surfaceOp: 'append' })
  }

  startTurn() {
    this.turn++
    this.step = 0
    this.answered = false
    this.add('turn/start', { turn: this.turn })
    this.startStep()
  }

  startStep() {
    this.step++
    this.add('step/start', { turn: this.turn, step: this.step })
  }

  endStep() {
    this.add('step/end', { turn: this.turn, step: this.step })
  }

  endTurn() {
    this.endStep()
    this.add('turn/end', { turn: this.turn, reason: { kind: 'completed' } })
    if (this.turn === 1) this.add('session/title', { title: this.title, messageSeqs: [], source: { kind: 'user' } })
  }

  /** The empty head holds node 0; DSH puts its real system prompt there. */
  head() {
    this.add('system/message', { turn: this.turn, step: this.step, message: this.message('system', [], { kind: 'system-prompt' }) }, { surfaceOp: 'append' })
  }

  hold(message, tsMs) {
    this.pending.push({ ...message, tsMs })
  }

  flush() {
    for (const { form, summary, text, tsMs } of this.pending.splice(0)) {
      this.at(tsMs)
      this.user([textBlock(text)], pluginSource(form, summary))
    }
  }

  /** A human prompt opens a turn, unless the first turn still waits for one. */
  prompt(content, tsMs) {
    if (this.turn > 1 || this.answered) {
      this.endTurn()
      this.at(tsMs)
      this.startTurn()
    }
    this.flush()
    this.at(tsMs)
    this.user(content, pluginSource('recall'))
  }

  /** An assistant message answers the open step or opens the next one. */
  assistant(content, model, tsMs) {
    if (this.answered) {
      this.endStep()
      this.startStep()
    }
    this.flush()
    this.at(tsMs)
    const source = { kind: 'model', provider: PROVIDER, model: typeof model === 'string' && MODEL_RE.test(model) ? model : 'unknown' }
    this.add('assistant/message', { turn: this.turn, step: this.step, message: this.message('assistant', content, source), stream: [] }, { surfaceOp: 'append' })
    this.answered = true
  }

  callBlock({ dsh, arguments: args }) {
    return { type: 'tool-call', id: `call-${++this.calls}`, name: dsh, arguments: JSON.stringify(args) }
  }

  call({ id, name, arguments: args }) {
    return this.add('tool/call', { turn: this.turn, step: this.step, callId: id, name, arguments: args })
  }

  result({ id }, callSeq, { blocks, isError }, tsMs) {
    this.at(tsMs)
    const message = this.message('tool', blocks, { kind: 'tool', callId: id }, { toolCallId: id, isError })
    this.add('tool/result', { turn: this.turn, step: this.step, message }, { surfaceOp: 'append', sourceEventSeqs: [callSeq] })
  }
}

/** Turns the entries of one model into events through a `SeedWriter`. One message can
 * hold thousands of calls, so its methods are generators with a step for each block. */
class Conversion {
  constructor(model, writer, { mappings, images, config }) {
    this.writer = writer
    this.mappings = mappings
    this.images = config['import.keepImages'] === true && images instanceof Map ? images : new Map()
    this.toolConfig = toolMapConfig(config)
    this.includeReasoning = config['import.includeReasoning'] === true
    this.results = new Map(model.entries.filter(({ kind }) => kind === 'tool_result').map((entry) => [entry.callId, entry]))
    this.warnings = new Map()
    this.counts = { prompts: 0, assistantMessages: 0, toolCalls: 0, toolNotes: 0, notices: 0, unclassified: 0 }
  }

  warn(code) {
    this.warnings.set(code, (this.warnings.get(code) ?? 0) + 1)
  }

  image(block) {
    const attachment = this.images.get(block)
    if (isPlainObject(attachment) && isText(attachment.attachmentId)) return { type: 'image', attachment }
    if (block.omitted !== true) this.warn('image-not-stored')
    return textBlock(IMAGE_PLACEHOLDER)
  }

  * entry(entry) {
    yield
    switch (entry.kind) {
      case 'user': return this.prompt(entry)
      case 'assistant': return yield* this.assistant(entry)
      case 'notice': return this.notice(entry)
      default: return undefined // the summary is written first, a result with its call
    }
  }

  prompt({ blocks, tsMs }) {
    const content = [
      ...blocks.filter((block) => block.type === 'text' && hasText(block)).map(({ text }) => textBlock(text)),
      ...blocks.filter((block) => block.type === 'image').map((block) => this.image(block)),
    ]
    if (content.length === 0) return this.warn('empty-assistant')
    this.counts.prompts++
    return this.writer.prompt(content, tsMs)
  }

  notice(entry) {
    this.counts.notices++
    if (entry.noticeKind === 'user-unclassified') this.counts.unclassified++
    this.writer.hold(noticeMessage(entry), entry.tsMs)
  }

  * assistant({ blocks, model, tsMs }) {
    const content = []
    const calls = []
    const notes = []
    for (const block of blocks) {
      if (block.type === 'text' && hasText(block)) content.push(textBlock(block.text))
      if (block.type === 'reasoning' && this.includeReasoning && hasText(block)) content.push({ type: 'reasoning', text: block.text })
      if (block.type !== 'tool_use') continue
      const mapping = this.mappings.get(block)
      const result = this.results.get(block.callId) ?? NO_RESULT
      this.countMapping(mapping)
      if (mapping.kind === 'call') {
        const call = this.writer.callBlock(mapping)
        content.push(call)
        calls.push({ call, mapping, result })
      } else {
        content.push(textBlock(mapping.text))
        notes.push({ mapping, result })
      }
    }
    if (content.length === 0) return this.warn('empty-assistant')
    this.counts.assistantMessages++
    this.writer.assistant(content, model, tsMs)
    yield* this.answers(calls)
    return yield* this.noteResults(notes)
  }

  countMapping(mapping) {
    if (mapping.kind === 'call') {
      this.counts.toolCalls++
      if (mapping.coerced.includes('status-unknown')) this.warn('toolmap-status-coerced')
      return
    }
    this.counts.toolNotes++
    if (mapping.family === 'unmappable-arguments') this.warn('toolmap-args-invalid')
  }

  /** All calls of the message, then all recorded results in call order. */
  * answers(calls) {
    const seqs = calls.map(({ call }) => this.writer.call(call))
    for (const [index, { call, mapping, result }] of calls.entries()) {
      yield
      const mapped = mapResult(mapping, result.blocks, result.isError, this.toolConfig)
      const blocks = mapped.blocks.map((block) => (block.type === 'image' ? this.image(block) : textBlock(block.text)))
      this.writer.result(call, seqs[index], { blocks, isError: mapped.isError }, result.tsMs)
    }
  }

  /** A result without a DSH call becomes a quoted message; an acknowledgement
   * has no text and leaves nothing. */
  * noteResults(notes) {
    for (const { mapping, result } of notes) {
      yield
      const { text } = mapResult(mapping, result.blocks, result.isError, this.toolConfig)
      if (text !== '') this.writer.hold(resultNoteMessage(text), result.tsMs)
    }
  }
}

/**
 * Turn a normalized model into the seed of a DSH Session (session-import 3).
 * Pure and deterministic: the same input gives the same events.
 *
 * @param {object} model - a `NormalizedSession` that passed `validateModel`.
 * @param {object} options
 * @param {string} options.sessionId - from `sessionIdFor`.
 * @param {string} options.cwdLocal - the working directory decided at import.
 * @param {object} [options.pack] - `InstructionPack`; only `ignored` is read.
 * @param {{available?: Set<string>|null}} [options.toolInfo] - the DSH tools the
 *   continued agent sees; null trusts the tool table.
 * @param {Map<object, object>} [options.images] - stored references by image
 *   block (`keptImages`); used only when `import.keepImages` is on.
 * @param {number} options.nowMs - the import time.
 * @param {object} options.config - the normalized configuration.
 * @param {'on'|'off'} [options.rules] - default `on`. It is `off` whenever
 *   `policy.enforceProjectRules` is false, because then nothing enforces them.
 * @param {Record<string, 'off'|'on'|'refused'>} [options.gates] - see `noticeText`; default all off.
 * @param {'root'|'child'} [options.role]
 * @param {string|null} [options.root] - root transcript id of a child.
 * @param {object} [options.linked] - the confirmed child list by `local_<id>`.
 * @param {{name: string, source: string, relPath: string}[]} [options.skills] -
 *   the skills shown in the confirmed preview; written only when `skills.expose`
 *   is `imported`. Entries that do not fit in the notice are left out at the end.
 * @returns {{header: object, events: object[], stats: object}} check the seed
 *   with `validateSeed` before use. `stats.marker`, `stats.skills` and
 *   `stats.linked` are what the readers get back from the written notice.
 */
export const toSeed = (model, options) => finish(seedSteps(model, options))

/** `toSeed` with breaks, so that a long session does not hold up the Host. */
export const toSeedWithBreaks = (model, options) => finishWithBreaks(seedSteps(model, options))

function* seedSteps(model, {
  sessionId, cwdLocal, pack, toolInfo, images, nowMs, config,
  rules = 'on', gates, role = 'root', root = null, linked = {}, skills = [],
}) {
  const available = toolInfo?.available ?? null
  const maxChildren = config['links.maxChildren']
  const confirmed = checkLinked(linked, maxChildren)
  const { mappings, lastPlan } = yield* mapCalls(model, { config: toolMapConfig(config), linked: confirmed.linked, available })
  const notice = noticeText(model, {
    marker: markerOf(model, { importedAtMs: nowMs, rules: config['policy.enforceProjectRules'] === false ? 'off' : rules, role, root }),
    skills: config['skills.expose'] === 'imported' ? cleanSkillEntries(skills) : [],
    linked: confirmed.linked,
    available,
    lastPlan,
    ignored: pack?.ignored,
    gates,
    config,
  })

  const { firstAtMs } = model.identity
  const writer = new SeedWriter({
    startMs: isCount(firstAtMs) ? firstAtMs : nowMs,
    title: titleOf(model.identity, nowMs, config['import.titlePrefix'] ?? ''),
  })
  const conversion = new Conversion(model, writer, { mappings, images, config })
  writer.startTurn()
  writer.head()
  writer.user([textBlock(notice)], pluginSource('notice', noticeSummary(model)))
  const summary = model.entries.find(({ kind }) => kind === 'summary')
  if (summary !== undefined) writer.user([textBlock(summaryText(summary.text))], pluginSource('recall'))
  for (const entry of model.entries) yield* conversion.entry(entry)
  writer.flush()
  writer.endTurn()

  return {
    header: { version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: writer.events[0].time, cwd: cwdLocal, isSeeded: false },
    events: writer.events,
    stats: {
      ...conversion.counts,
      events: writer.events.length,
      turns: writer.turn,
      textBytes: writer.textBytes,
      estimatedTokens: Math.ceil(writer.textBytes / BYTES_PER_TOKEN),
      noticeBytes: utf8ByteLength(notice),
      title: writer.title,
      tools: model.tools.map((tool) => ({ ...tool, mapped: classify(tool.name).disposition })),
      lastPlan,
      marker: readMarker(notice),
      skills: readSkillEntries(notice),
      linked: readLinked(notice, { maxChildren }),
      linkedDropped: confirmed.dropped,
      warnings: [...conversion.warnings].map(([code, count]) => ({ code, count })),
    },
  }
}

// ---- checking ----

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** True when `value` holds exactly these keys. */
function hasKeys(value, keys) {
  return isPlainObject(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}

/** True when JSON gives the value back unchanged. The depth cap also ends a cycle. */
function isLosslessJson(value, depth = 0) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0)
  if (depth >= MAX_DEPTH) return false
  // `Array.from` reads a hole as undefined, which JSON would turn into null.
  if (Array.isArray(value)) return Array.from(value).every((item) => isLosslessJson(item, depth + 1))
  return isPlainObject(value) && Object.values(value).every((item) => isLosslessJson(item, depth + 1))
}

/** Raised by a rule and turned into a Result at the module's edge. */
class RuleError extends Error {
  constructor(rule) {
    super(rule)
    this.rule = rule
  }
}

function must(condition, rule) {
  if (!condition) throw new RuleError(rule)
}

// ---- messages ----

const BLOCK_CHECKS = Object.freeze({
  text: (block) => hasKeys(block, ['type', 'text']) && typeof block.text === 'string',
  reasoning: (block) => hasKeys(block, ['type', 'text']) && typeof block.text === 'string',
  image: (block) => hasKeys(block, ['type', 'attachment']) && isPlainObject(block.attachment) && isText(block.attachment.attachmentId),
  'tool-call': (block) => hasKeys(block, ['type', 'id', 'name', 'arguments']) &&
    isText(block.id) && isText(block.name) && typeof block.arguments === 'string',
})

/** What each message type may hold: its role, blocks, keys and source. */
const MESSAGE_RULES = Object.freeze({
  'system/message': { role: 'system', blocks: [], source: (source) => hasKeys(source, ['kind']) && source.kind === 'system-prompt' },
  'user/message': { role: 'user', blocks: ['text', 'image'], source: isPluginSource },
  'assistant/message': {
    role: 'assistant',
    blocks: ['text', 'reasoning', 'tool-call'],
    source: (source) => hasKeys(source, ['kind', 'provider', 'model']) && source.kind === 'model' && isText(source.provider) && isText(source.model),
  },
  'tool/result': {
    role: 'tool',
    blocks: ['text', 'image'],
    extra: ['toolCallId', 'isError'],
    source: (source, message) => hasKeys(source, ['kind', 'callId']) && source.kind === 'tool' && isText(source.callId) && source.callId === message.toolCallId,
  },
})

/** Every user-role message names this plugin as its source: `kind: 'user'` would
 * read as an instruction of the current user (AC-54). */
function isPluginSource(source) {
  if (!isPlainObject(source) || source.kind !== SOURCE_KIND) return false
  if (source.form === 'notice') return hasKeys(source, ['kind', 'form', 'summary']) && isText(source.summary) && source.summary.length <= SUMMARY_MAX_CHARS
  return hasKeys(source, ['kind', 'form']) && (source.form === 'recall' || source.form === 'relay')
}

function checkMessage(type, message) {
  const { role, blocks, extra = [], source } = MESSAGE_RULES[type]
  must(hasKeys(message, ['id', 'role', 'content', 'source', ...extra]), 'message-shape')
  must(isText(message.id), 'message-id')
  must(message.role === role, 'message-role')
  must(source(message.source, message), 'message-source')
  must(Array.isArray(message.content), 'message-content')
  must(message.content.length > 0 || type === 'system/message', 'message-content')
  must(message.content.every((block) => blocks.includes(block?.type) && BLOCK_CHECKS[block.type](block)), 'message-content')
  if (type === 'tool/result') must(typeof message.isError === 'boolean', 'message-shape')
}

// ---- log ----

/** Walks the events in order and holds what the later rules need. */
class SeedCheck {
  constructor() {
    this.turn = 0
    this.turnOpen = false
    this.step = 0
    this.stepOpen = false
    this.answered = false
    this.messageIds = new Set()
    this.callIds = new Set()
    /** Calls announced by the assistant message of the open step, by id. */
    this.pending = new Map()
    this.titled = false
    this.headed = false
    this.time = 0
  }

  event(event, index) {
    must(isPlainObject(event) && Object.keys(event).every((key) => ENVELOPE_KEYS.has(key)), 'envelope')
    must(SEED_EVENT_TYPES.includes(event.type), 'event-type')
    must(isLosslessJson(event), 'json')
    must(event.seq === index, 'seq')
    must(isCount(event.time) && event.time >= this.time, 'time')
    must(isPlainObject(event.data), 'envelope')
    must(event.surfaceOp === (MESSAGE_TYPES.has(event.type) ? 'append' : undefined), 'surface')
    must(event.type === 'tool/result' || !Object.hasOwn(event, 'sourceEventSeqs'), 'surface')
    this.time = event.time
    this[event.type](event.data, event)
  }

  /** The event belongs to the open step. */
  inStep(data, keys) {
    must(hasKeys(data, ['turn', 'step', ...keys]), 'event-data')
    must(this.stepOpen && data.turn === this.turn && data.step === this.step, 'step')
  }

  message(type, message) {
    checkMessage(type, message)
    must(!this.messageIds.has(message.id), 'message-id')
    this.messageIds.add(message.id)
  }

  'turn/start'(data) {
    must(hasKeys(data, ['turn']), 'event-data')
    must(!this.turnOpen && data.turn === this.turn + 1, 'turn')
    this.turn = data.turn
    this.turnOpen = true
    this.step = 0
  }

  'turn/end'(data) {
    must(hasKeys(data, ['turn', 'reason']) && hasKeys(data.reason, ['kind']) && data.reason.kind === 'completed', 'event-data')
    must(this.turnOpen && !this.stepOpen && this.step > 0 && data.turn === this.turn, 'turn')
    this.turnOpen = false
  }

  'step/start'(data) {
    must(hasKeys(data, ['turn', 'step']), 'event-data')
    must(this.turnOpen && !this.stepOpen && data.turn === this.turn && data.step === this.step + 1, 'step')
    this.step = data.step
    this.stepOpen = true
    this.answered = false
  }

  'step/end'(data) {
    this.inStep(data, [])
    must(this.pending.size === 0, 'call-unanswered')
    this.stepOpen = false
  }

  /** The empty head comes first and once: DSH replaces node 0 with its prompt. */
  'system/message'(data) {
    this.inStep(data, ['message'])
    must(!this.headed && this.messageIds.size === 0, 'system-head')
    this.message('system/message', data.message)
    this.headed = true
  }

  'user/message'(data) {
    must(this.stepOpen, 'step')
    must(this.headed, 'system-head')
    must(this.pending.size === 0, 'call-unanswered')
    this.message('user/message', data)
  }

  'assistant/message'(data) {
    this.inStep(data, ['message', 'stream'])
    must(Array.isArray(data.stream) && data.stream.length === 0, 'event-data')
    must(this.headed, 'system-head')
    must(!this.answered, 'step')
    this.message('assistant/message', data.message)
    this.answered = true
    for (const block of data.message.content.filter(({ type }) => type === 'tool-call')) {
      must(!this.callIds.has(block.id), 'call-id')
      this.callIds.add(block.id)
      this.pending.set(block.id, { block, seq: null })
    }
  }

  'tool/call'(data, { seq }) {
    this.inStep(data, ['callId', 'name', 'arguments'])
    const call = this.pending.get(data.callId)
    must(call !== undefined && call.seq === null, 'call-id')
    must(call.block.name === data.name && call.block.arguments === data.arguments, 'call-mismatch')
    call.seq = seq
  }

  'tool/result'(data, { sourceEventSeqs }) {
    this.inStep(data, ['message'])
    this.message('tool/result', data.message)
    const call = this.pending.get(data.message.toolCallId)
    must(call !== undefined && call.seq !== null, 'result-orphan')
    must(Array.isArray(sourceEventSeqs) && sourceEventSeqs.length === 1 && sourceEventSeqs[0] === call.seq, 'surface')
    this.pending.delete(data.message.toolCallId)
  }

  'session/title'(data) {
    must(hasKeys(data, ['title', 'messageSeqs', 'source']) && hasKeys(data.source, ['kind']), 'event-data')
    must(data.source.kind === 'user' && Array.isArray(data.messageSeqs) && data.messageSeqs.length === 0, 'event-data')
    must(!this.titled && !this.turnOpen && this.turn > 0, 'title')
    must(isText(data.title) && utf8ByteLength(data.title) <= TITLE_MAX_BYTES, 'title')
    this.titled = true
  }

  end() {
    must(this.turn > 0 && !this.turnOpen, 'turn')
  }
}

function checkHeader(header, events) {
  must(hasKeys(header, HEADER_KEYS), 'header')
  must(header.version === SESSION_FORMAT_VERSION && header.isSeeded === false, 'header')
  must(typeof header.id === 'string' && SESSION_ID_RE.test(header.id), 'header')
  must(typeof header.cwd === 'string' && header.cwd.startsWith('/') && !header.cwd.includes('\0'), 'header')
  must(isCount(header.createdAt) && header.createdAt === events[0]?.time, 'header')
}

/**
 * Check a seed before it is given to DSH.
 * @param {object[]} events - the events `toSeed` built.
 * @param {object} header - the Session header.
 * @returns {{ok: true, value: true} | {ok: false, code: 'invalid-input',
 *   message: string, index: number, rule: string}} `rule` names the broken rule
 *   and `index` the event (-1 for the header, the event count for the log's
 *   end); no content of the seed is repeated.
 */
export function validateSeed(events, header) {
  const list = Array.isArray(events) ? events : []
  let index = 0
  try {
    const check = new SeedCheck()
    for (; index < list.length; index++) check.event(list[index], index)
    check.end()
    index = -1
    checkHeader(header, list)
  } catch (error) {
    if (!(error instanceof RuleError)) throw error
    return { ...err('invalid-input', `the seed breaks the rule ${error.rule}`), index, rule: error.rule }
  }
  return ok(true)
}
