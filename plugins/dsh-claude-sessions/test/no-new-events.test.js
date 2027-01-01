import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { SEED_EVENT_TYPES, validateSeed } from '../src/seed.js'
import { pluginSessions } from './fakes/dsh.js'
import { MODEL_NAMES, makeModel } from './fixtures/make-model.js'
import { CWD, SESSION_ID, seedOf } from './helpers/seed.js'

// Every fixture gives a seed of the ten known event types that passes both the
// plugin's check and the DSH rules (criteria 1 and 21).

const GOLDEN = new URL('./fixtures/golden/', import.meta.url)
const goldens = readdirSync(GOLDEN).filter((name) => name.endsWith('.model.json')).map((name) => [name, JSON.parse(readFileSync(new URL(name, GOLDEN), 'utf8'))])
const models = [...MODEL_NAMES.map((name) => [name, makeModel(name)]), ...goldens]
const TEN = [
  'turn/start', 'turn/end', 'step/start', 'step/end', 'system/message', 'user/message', 'assistant/message', 'tool/call', 'tool/result', 'session/title',
]

test('the allowlist is the ten types of the specification', () => {
  assert.deepEqual([...SEED_EVENT_TYPES].sort(), [...TEN].sort())
})

test('every fixture model gives a seed of these types that DSH accepts', () => {
  assert.ok(goldens.length >= 27)
  for (const [name, model] of models) {
    const { header, events } = seedOf(model)
    assert.deepEqual(events.filter(({ type }) => !TEN.includes(type)), [], name)
    assert.deepEqual(validateSeed(events, header), { ok: true, value: true }, name)
    assert.doesNotThrow(() => pluginSessions().prepare(SESSION_ID, { seed: events, meta: { cwd: CWD, createdAt: header.createdAt } }), name)
  }
})
