import { test } from 'node:test'
import assert from 'node:assert/strict'
import { redact, PATTERN_BOUNDS } from '../src/redact.js'

// AC-53: the time and size bounds of 5a on adversarial 4 MiB inputs. The whole
// pass is linear-time and size-bounded; a budget check fails closed with a
// `[redacted:time-budget]` remainder, and at most 8 private-key block scans run
// per string.

const MiB = 1024 * 1024
const FOUR_MIB = 4 * MiB

const API_KEY = 's' + 'k' + '-' + 'a'.repeat(20)

/** A controllable clock: returns each value in turn, then repeats the last. */
function makeClock(times) {
  let i = 0
  return () => times[Math.min(i++, times.length - 1)]
}

const privateKeyHeader = '-----BEGIN RSA PRIVATE KEY-----\n'
const privateKeySpam = privateKeyHeader.repeat(Math.ceil(FOUR_MIB / privateKeyHeader.length))
const tokenSpam = ('TOKEN' + 'x').repeat(Math.ceil(FOUR_MIB / 6))
const jwtSpam = ('eyJ' + 'a'.repeat(4000) + '.').repeat(Math.ceil(FOUR_MIB / 4005))

test('4 MiB adversarial inputs finish within a fixed time (linear pass)', () => {
  const inputs = { 'private-key headers': privateKeySpam, 'TOKEN without =': tokenSpam, 'eyJ runs': jwtSpam }
  for (const [name, input] of Object.entries(inputs)) {
    assert.ok(input.length >= FOUR_MIB, `${name}: input under 4 MiB`)
    const start = Date.now()
    const result = redact(input, 'mask', { timeBudgetMs: Infinity })
    const elapsed = Date.now() - start
    assert.equal(typeof result.text, 'string', `${name}: no text`)
    assert.ok(result.counts instanceof Map, `${name}: no counts map`)
    assert.ok(elapsed < 5000, `${name}: took ${elapsed}ms`)
  }
})

test('at most 8 private-key block scans run per string', () => {
  const { text, counts } = redact(privateKeySpam, 'mask', { timeBudgetMs: Infinity })
  assert.equal(counts.get('private-key'), 8)
  // The 9th+ headers are left untouched, so the cap is real, not a full mask.
  const remaining = text.split('[redacted:private-key]').join('')
  assert.ok(remaining.includes(privateKeyHeader.trim()), 'cap masked everything, not just 8 blocks')
})

test('a secret spanning a 256 KiB boundary is still masked (window overlap)', () => {
  const boundary = 256 * 1024
  const input = 'a'.repeat(boundary - 12) + API_KEY + 'z'.repeat(50)
  const { text, counts } = redact(input, 'mask', { timeBudgetMs: Infinity })
  assert.ok(text.includes('[redacted:api-key]'), 'secret straddling the boundary was lost')
  assert.ok(!text.includes(API_KEY), 'secret leaked')
  assert.equal(counts.get('api-key'), 1)
})

test('the time budget fails closed: mask replaces the remainder, warn only counts', () => {
  const input = 'safe ' + API_KEY + ' tail'
  const masked = redact(input, 'mask', { now: makeClock([0, 100]), timeBudgetMs: 50 })
  assert.equal(masked.text, '[redacted:time-budget]')
  assert.equal(masked.counts.get('time-budget'), 1)

  const warned = redact(input, 'warn', { now: makeClock([0, 100]), timeBudgetMs: 50 })
  assert.equal(warned.text, input)
  assert.equal(warned.counts.get('time-budget'), 1)
})

test('no time-budget marker appears when the budget is not exceeded', () => {
  const r = redact('hello ' + API_KEY, 'mask', { now: () => 0, timeBudgetMs: 50 })
  assert.equal(r.text, 'hello [redacted:api-key]')
  assert.ok(!r.counts.has('time-budget'))
})

test('every pattern forward bound is finite and at most 16 KiB (no unbounded quantifier)', () => {
  for (const [cls, bound] of Object.entries(PATTERN_BOUNDS)) {
    assert.ok(Number.isSafeInteger(bound) && bound >= 0, `bad bound for ${cls}`)
    assert.ok(bound <= 16 * 1024, `unbounded forward scan for ${cls}: ${bound}`)
  }
})

test('an exhausted time budget fails closed before scanning (L4)', () => {
  let t = 0
  const r = redact('Bearer ' + 'a'.repeat(2000), 'mask', { timeBudgetMs: 0, now: () => ++t })
  assert.ok(r.counts.has('time-budget'))
  assert.ok(r.text.includes('[redacted:time-budget]'))
})
