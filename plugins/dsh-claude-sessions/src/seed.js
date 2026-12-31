/**
 * The seed: the stored events of an imported Session (C6; session-import.md 3
 * and 4.3; threat model T-11, T-12, AC-10, AC-11).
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
import { SOURCE_KIND } from './continuation.js'
import { err, ok } from './result.js'
import { utf8ByteLength } from './text.js'

registerCodes('seed', { 'invalid-input': 'error' })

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
