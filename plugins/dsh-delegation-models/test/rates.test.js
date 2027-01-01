import assert from 'node:assert/strict'
import test from 'node:test'

import { BUNDLED_RATES, RATE_UNIT, costOf, isOldSnapshot, rateFor, validateRateCard } from '../src/rates.js'

test('the bundled snapshot is a valid card', () => {
  const result = validateRateCard(BUNDLED_RATES)
  assert.equal(result.ok, true)
  assert.equal(result.card.unit, RATE_UNIT)
  assert.equal(result.card.models.length, 4)
  assert.deepEqual(result.card, JSON.parse(JSON.stringify(BUNDLED_RATES)), 'nothing of it is lost')
})

test('validation reports every offending field', () => {
  const result = validateRateCard({
    version: 2,
    currency: '',
    unit: 'per_token',
    models: [
      { provider: '', model: 'm', input: -1, cacheRead: 0, cacheWrite: 0, output: 0 },
      { provider: 'p', model: 'm', input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      { provider: 'p', model: 'm', input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    ],
  })
  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('version')))
  assert.ok(result.errors.some((error) => error.includes('currency')))
  assert.ok(result.errors.some((error) => error.includes('unit')))
  assert.ok(result.errors.some((error) => error.includes('provider')))
  assert.ok(result.errors.some((error) => error.includes('non-negative')))
  assert.ok(result.errors.some((error) => error.includes('repeats')))
})

test('rateFor matches the exact provider/model route', () => {
  assert.equal(rateFor(BUNDLED_RATES, 'deepseek-account', 'deepseek-flash').model, 'deepseek-flash')
  assert.equal(rateFor(BUNDLED_RATES, 'deepseek-account', 'missing'), undefined)
})

const MILLION = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 }

test('costOf estimates input, output, cache read and cache write', () => {
  assert.deepEqual(costOf(BUNDLED_RATES, 'deepseek-account', 'deepseek-flash', MILLION), { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0, total: 0.753 })
})

test('a request in the peak hours has the peak price, and the API key has the prices of the account', () => {
  const at = (iso) => costOf(BUNDLED_RATES, 'deepseek-official', 'deepseek-v4-pro', { ...MILLION, time: Date.parse(iso) }).input
  // 2026-11-02 is a Monday.
  assert.deepEqual(['2026-11-02T00:59Z', '2026-11-02T01:00Z', '2026-11-02T04:00Z', '2026-11-02T09:59Z', '2026-11-01T02:00Z'].map(at), [0.66, 1.32, 0.66, 1.32, 0.66])
  const everyDay = { ...BUNDLED_RATES, peakWeekdaysUtc: undefined }
  assert.equal(costOf(everyDay, 'deepseek-official', 'deepseek-v4-pro', { ...MILLION, time: Date.parse('2026-11-01T02:00Z') }).input, 1.32)
})

test('the peak part of a card is checked', () => {
  const row = { provider: 'p', model: 'm', input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  const card = (change, rowChange = {}) => validateRateCard({ version: 1, currency: 'USD', unit: RATE_UNIT, models: [{ ...row, ...rowChange }], ...change })
  assert.equal(card({ peakHoursUtc: [[1, 4]], peakWeekdaysUtc: [1] }).ok, true)
  for (const bad of [card({ peakHoursUtc: [[4, 1]] }), card({ peakHoursUtc: 'x' }), card({ peakWeekdaysUtc: [7] }), card({}, { peak: { input: 1 } })]) assert.equal(bad.ok, false)
})

test('only the unchanged old snapshot is taken for it', () => {
  const old = [
    { provider: 'deepseek-account', model: 'deepseek-flash', input: 0.28, cacheRead: 0.028, cacheWrite: 0.28, output: 1.1 },
    { provider: 'deepseek-account', model: 'deepseek-v4-pro', input: 0.55, cacheRead: 0.055, cacheWrite: 0.55, output: 2.2 },
  ]
  assert.deepEqual([isOldSnapshot({ currency: 'USD', models: old }), isOldSnapshot({ currency: 'CNY', models: old }), isOldSnapshot({ currency: 'USD', models: [{ ...old[0], input: 0.3 }, old[1]] }), isOldSnapshot(undefined)], [true, false, false, false])
})

test('costOf returns undefined for an unrated route', () => {
  assert.equal(costOf(BUNDLED_RATES, 'other', 'model', { inputTokens: 1 }), undefined)
})
