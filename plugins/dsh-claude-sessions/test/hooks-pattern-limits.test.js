import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeConfig } from '../src/config.js'
import { createGates, readGates } from '../src/gates.js'
import { startWork } from './helpers/work-time.js'

// AC-53, T-60: the gate settings are literals, matching is linear and bounded, and
// a setting that is not valid blocks the tools of its gate.

const MiB = 1024 * 1024
const governed = () => ({})

function gatesOf(row) {
  const { config } = normalizeConfig(row, { home: '/work' })
  const codes = []
  const { guards } = createGates({ config, rowConfig: row, governedBy: governed, report: (code) => codes.push(code) })
  return { codes, deny: (name, args) => guards.map((guard) => guard({ name, arguments: args })).find((found) => found !== undefined)?.info.code }
}
const cost = (linePrefix) => ({ 'hooks.costJustification.enabled': true, 'hooks.costJustification.linePrefix': linePrefix })
const review = (reviewWords) => ({ 'hooks.modelPolicy.enabled': true, 'hooks.modelPolicy.lightModels': ['light'], 'hooks.modelPolicy.reviewWords': reviewWords })
const stateOf = (row, name) => readGates(normalizeConfig(row, { home: '/work' }).config, row).gates.find((gate) => gate.name === name).state

test('a prefix that looks like a regular expression is a literal', () => {
  for (const prefix of ['(a+)+$', '.*.*.*x', '[', '^Cost', '\\d+']) {
    const { deny } = gatesOf(cost(prefix))
    assert.equal(deny('subagent', { prompt: `${prefix} y` }), undefined, prefix)
    assert.equal(deny('subagent', { prompt: `${'a'.repeat(30)}x 1 Cost` }), 'hook-cost-justification', prefix)
  }
})

test('the limits of the prefix', () => {
  for (const prefix of ['x', 'x'.repeat(80), 'Cost choice: ', 'custo é']) assert.equal(stateOf(cost(prefix), 'costJustification'), 'on', prefix)
  for (const prefix of ['', 'x'.repeat(81), 'a\nb', 'a\0', '\x7f', 'a\u0085', 'a\u2028b', ' x', '\tx', '   ']) assert.equal(stateOf(cost(prefix), 'costJustification'), 'refused', JSON.stringify(prefix))
})

test('the limits of the review words', () => {
  const words = (count) => Array.from({ length: count }, (_, i) => `w${i}`)
  for (const list of [['x'], words(16), ['a'.repeat(32)], ['pre-merge']]) assert.equal(stateOf(review(list), 'modelPolicy'), 'on')
  for (const list of [[], words(17), ['a'.repeat(33)], [''], ['Review'], ['two words'], ['(a+)+$'], ['é'], [5], 'review', null]) assert.equal(stateOf(review(list), 'modelPolicy'), 'refused', JSON.stringify(list))
})

test('hostile fields end within a fixed time and are cut', () => {
  const { deny } = gatesOf({ ...cost('Cost choice:'), ...review(['review', 'a'.repeat(32)]) })
  const fields = ['a'.repeat(4 * MiB), ' '.repeat(4 * MiB), '-'.repeat(4 * MiB), '\n'.repeat(4 * MiB), `${'x'.repeat(MiB)}\nCost choice: a review`, 'Cost '.repeat(MiB), ' \t\n'.repeat(MiB), 'İ'.repeat(MiB)]
  const done = startWork()
  for (const prompt of fields) assert.equal(deny('subagent', { prompt, model: 'light' }), 'hook-cost-justification')
  done()
})

test('no expression is built from a setting', (t) => {
  const original = globalThis.RegExp
  t.after(() => { globalThis.RegExp = original })
  globalThis.RegExp = class { constructor() { throw new Error('built') } }
  const { deny } = gatesOf({ ...cost('(a+)+$'), ...review(['review']) })
  const found = deny('subagent', { prompt: '(a+)+$ review', model: 'light' })
  globalThis.RegExp = original
  assert.equal(found, 'hook-model-policy')
})
