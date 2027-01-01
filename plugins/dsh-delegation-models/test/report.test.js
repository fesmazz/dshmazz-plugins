import assert from 'node:assert/strict'
import test from 'node:test'

import { BUNDLED_RATES } from '../src/rates.js'
import { summarizeAgents } from '../src/report.js'

// A Sunday, so outside the peak hours.
const time = Date.parse('2026-11-01T12:00Z')
const call = (model, inputTokens, outputTokens = 0, provider = 'deepseek-account') => ({
  time, provider, model, inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: inputTokens + outputTokens, requests: 1,
})

test('separates team and subagent rows and totals cost', () => {
  const report = summarizeAgents([
    { id: 'a', name: 'lead', role: 'lead', records: [call('deepseek-flash', 1_000_000)] },
    { id: 'b', name: 'impl', role: 'teammate', records: [call('deepseek-v4-pro', 1_000_000)] },
    { id: 'c', name: 'review', role: 'subagent', status: 'closed', records: [call('deepseek-flash', 0, 1_000_000)] },
  ], BUNDLED_RATES)

  assert.deepEqual(report.team.map(({ name, cost }) => [name, cost]), [['lead', 0.15], ['impl', 0.66]])
  assert.deepEqual(report.subagents.map(({ name, cost, status }) => [name, cost, status]), [['review', 0.6, 'closed']])
  assert.equal(report.totals.cost, 1.41)
  assert.equal(report.totals.usage.totalTokens, 3_000_000)
  assert.equal(report.byModel.length, 2)
})

test('an agent that changed its model is priced call by call, and its row names the next route', () => {
  const report = summarizeAgents([
    { id: 'a', name: 'lead', role: 'lead', provider: 'deepseek-account', model: 'deepseek-flash', records: [call('deepseek-v4-pro', 1_000_000), call('deepseek-flash', 1_000_000)] },
    { id: 'b', name: 'closed', role: 'subagent', records: [call('deepseek-v4-pro', 0)] },
  ], BUNDLED_RATES)
  assert.deepEqual([report.team[0].cost, report.team[0].model, report.subagents[0].model], [0.81, 'deepseek-flash', 'deepseek-v4-pro'])
  assert.deepEqual(report.byModel.map(({ model, cost }) => [model, cost]), [['deepseek-v4-pro', 0.66], ['deepseek-flash', 0.15]])
})

test('calls without a price are counted, keep a null cost and do not enter the model split', () => {
  const report = summarizeAgents([{ id: 'a', name: 'x', role: 'subagent', records: [call('nope', 100, 100, 'unknown'), call('nope', 1, 0, 'unknown')] }], BUNDLED_RATES)
  assert.equal(report.subagents[0].cost, null)
  assert.deepEqual([report.totals.cost, report.totals.unpriced, report.byModel.length], [0, 2, 0])
})

test('empty input returns zeroed totals', () => {
  const report = summarizeAgents([], BUNDLED_RATES)
  assert.deepEqual([report.team, report.subagents, report.totals.cost, report.totals.usage.requests], [[], [], 0, 0])
})
