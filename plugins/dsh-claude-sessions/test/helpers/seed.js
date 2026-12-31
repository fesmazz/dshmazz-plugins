/**
 * Shared set-up of the seed tests: small synthetic models that pass
 * `validateModel`, and `toSeed` with a normalized configuration. Every id comes
 * from the generator, so none is real.
 */

import assert from 'node:assert/strict'
import { normalizeConfig } from '../../src/config.js'
import { validateModel } from '../../src/model.js'
import { toSeed } from '../../src/seed.js'
import { uuidOf } from '../fixtures/make-links.js'
import { makeModel } from '../fixtures/make-model.js'

export const NOW = 1800000000000
export const CWD = '/work/demo'
export const SESSION_ID = 'claude-demo'

export const text = (value) => ({ type: 'text', text: value })
export const use = (callId, name, input = {}) => ({ type: 'tool_use', callId, name, input })
export const prompt = (...blocks) => ({ kind: 'user', authority: 'user', blocks: blocks.map((block) => (typeof block === 'string' ? text(block) : block)) })
export const assistant = (...blocks) => ({ kind: 'assistant', model: 'synthetic-model', blocks: blocks.map((block) => (typeof block === 'string' ? text(block) : block)) })
export const result = (callId, value, extra = {}) => ({
  kind: 'tool_result', callId, isError: false, synthetic: false, truncated: null, sidecar: null, blocks: Array.isArray(value) ? value : [text(value)], ...extra,
})
export const notice = (noticeKind, value) => ({ kind: 'notice', authority: 'none', noticeKind, text: value })
export const summary = (value) => ({ kind: 'summary', text: value })

/** A valid model of the given entries; ids and times are filled in. */
export function modelOf(entries, change = () => {}) {
  const model = makeModel('whole')
  model.source.transcriptId = uuidOf(0)
  model.entries = entries.map((entry, i) => ({ id: `entry-${i}`, tsMs: 1700000000000 + i, ...entry }))
  model.context.mode = entries[0]?.kind === 'summary' ? 'compacted' : 'whole'
  const names = model.entries.flatMap((entry) => (entry.kind === 'assistant' ? entry.blocks : [])).filter((block) => block.type === 'tool_use').map(({ name }) => name)
  model.tools = [...Map.groupBy(names, (name) => name)].map(([name, all]) => ({ name, calls: all.length, mapped: 'unknown' }))
  change(model)
  assert.deepEqual(validateModel(model), { ok: true, value: true })
  return model
}

/** The seed of a model; `config` holds raw configuration keys. */
export function seedOf(model, { config = {}, ...options } = {}) {
  return toSeed(model, { sessionId: SESSION_ID, cwdLocal: CWD, nowMs: NOW, config: normalizeConfig(config).config, ...options })
}

/** The message of a message event, or undefined. */
export const messageOf = (event) => (event.type === 'user/message' ? event.data : event.data.message)
export const userMessages = (events) => events.filter(({ type }) => type === 'user/message').map(({ data }) => data)
export const textOf = (message) => message.content.map((block) => block.text ?? '').join('\n')
/** User messages after the seed notice. */
export const history = (events) => userMessages(events).slice(1)
export const noticeOf = ({ events }) => textOf(userMessages(events)[0])

/** One short line per event: type and place, or role, source and text. */
export function outline(events) {
  return events.map(({ type, data }) => {
    switch (type) {
      case 'turn/start': case 'turn/end': return `${type} ${data.turn}`
      case 'step/start': case 'step/end': return `${type} ${data.turn}.${data.step}`
      case 'user/message': return `user ${data.source.form}: ${textOf(data).split('\n')[0].slice(0, 40)}`
      case 'assistant/message': return `assistant: ${data.message.content.map((block) => (block.type === 'tool-call' ? `<${block.id} ${block.name}>` : block.text.slice(0, 40))).join(' ')}`
      case 'tool/call': return `call ${data.callId} ${data.name} ${data.arguments}`
      case 'tool/result': return `result ${data.message.toolCallId}${data.message.isError ? ' error' : ''}: ${textOf(data.message)}`
      case 'session/title': return `title: ${data.title}`
      default: return type
    }
  })
}
