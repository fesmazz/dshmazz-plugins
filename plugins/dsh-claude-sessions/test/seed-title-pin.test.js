import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assistant, modelOf, prompt, seedOf } from './helpers/seed.js'

// The title is pinned once, after the first turn (criterion 8). The title rules
// themselves are tested with `normalizeTitle`.

function titleOf(identity, config = {}) {
  const model = modelOf([prompt('a'), assistant('b'), prompt('c')])
  Object.assign(model.identity, identity)
  const { events, stats } = seedOf(model, { config })
  const found = events.filter(({ type }) => type === 'session/title')
  assert.equal(found.length, 1)
  assert.equal(events[found[0].seq - 1].type, 'turn/end')
  assert.equal(events[found[0].seq - 1].data.turn, 1)
  assert.deepEqual(found[0].data, { title: found[0].data.title, messageSeqs: [], source: { kind: 'user' } })
  assert.equal(stats.title, found[0].data.title)
  return found[0].data.title
}

test('the title of the session is pinned after the first turn', () => {
  assert.equal(titleOf({ title: 'My work' }), 'My work')
})

test('the prefix is added before the cut', () => {
  assert.equal(titleOf({ title: 'My work' }, { 'import.titlePrefix': '[Claude] ' }), '[Claude] My work')
  const long = titleOf({ title: '\u00e9'.repeat(40) }, { 'import.titlePrefix': '[C] ' })
  assert.equal(long, `[C] ${'\u00e9'.repeat(38)}`)
  assert.equal(Buffer.byteLength(long), 80)
})

test('a session without a title is named by the day of its last activity', () => {
  assert.equal(titleOf({ title: null, lastAtMs: Date.UTC(2026, 1, 3) }), 'Claude session 2026-02-03')
  assert.equal(titleOf({ title: null, lastAtMs: null }), 'Claude session 2027-01-15')
  assert.equal(titleOf({ title: null, lastAtMs: Number.MAX_SAFE_INTEGER }), 'Claude session 2027-01-15')
  assert.equal(titleOf({ title: ' \u202e', lastAtMs: null }, { 'import.titlePrefix': '[C] ' }), '[C] Claude session 2027-01-15')
})
