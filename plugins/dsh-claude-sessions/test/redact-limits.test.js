import { test } from 'node:test'
import assert from 'node:assert/strict'
import { redact, redactShown, PATTERN_BOUNDS } from '../src/redact.js'
import { makeService, plain } from './helpers/service.js'
import { startWork } from './helpers/work-time.js'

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
    const done = startWork()
    const result = redact(input, 'mask', { timeBudgetMs: Infinity })
    assert.equal(typeof result.text, 'string', `${name}: no text`)
    assert.ok(result.counts instanceof Map, `${name}: no counts map`)
    done(name)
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

/** A text that starts a secret again and again and never, or always, ends it. */
const REPEATED = {
  jwt: 'eyJ', 'jwt without a second part': `eyJ${'a'.repeat(20)}`, 'jwt with a short part': 'eyJaaaaaaaaaa.a.', 'jwt behind a key': `${'s'}k-${'a'.repeat(20)}eyJ`,
  'private key': '-----BEGIN ', 'private key header': privateKeyHeader, 'api key': 's' + 'k-', 'aws key': 'AK' + 'IA', 'aws key in lower case': 'AK' + 'IAa',
  'github token': 'gh' + 'p_', 'github token that is short': `${'gh'}p_${'a'.repeat(35)} `, 'github pat': 'github_' + 'pat_', 'google key': `${'AI'}za${'a'.repeat(34)} `, 'slack token': 'xo' + 'xb- ',
  bearer: 'Bearer ', 'bearer that is short': `Bearer ${'a'.repeat(19)} `, url: '://', 'url with a user': '://a:', 'url without a password': '://a@',
  assignment: 'token:', 'assignment that is short': 'token=abcdefg ', 'assignment with a quote': 'password:"', 'capital letters': 'ABC def ',
}

test('a text that repeats the start of any pattern costs linear time', () => {
  for (const [name, part] of Object.entries(REPEATED)) {
    const text = part.repeat(Math.ceil(FOUR_MIB / part.length))
    // Each alone, so that one slow pattern is not lost among the others.
    const done = startWork()
    redactShown(text, 'mask', { timeBudgetMs: Infinity })
    redactShown(`\u00E9${text}`, 'mask', { timeBudgetMs: Infinity })
    done(name)
  }
})

test('the preview of a file with 100 results that start a token without end stays usable', async (t) => {
  const setup = makeService(t, { transcripts: ({ project }) => {
    const made = plain(project)
    for (let i = 0; i < 100; i++) made.call('Bash', { command: 'ls' }, 'eyJ'.repeat(100_000))
    return [made]
  } })
  const done = startWork()
  const shown = await setup.preview()
  done()
  assert.deepEqual([shown.ok, shown.masked.total], [true, 0], shown.message)
})

test('a JWT is found wherever its first part can start in a longer run', () => {
  const tail = `.${'b'.repeat(10)}.${'c'.repeat(10)}`
  const masked = (text) => redact(text, 'mask', { timeBudgetMs: Infinity }).text
  for (const [first, kept] of [
    [`eyJ${'a'.repeat(4093)}`, ''],
    [`eyJ${'a'.repeat(4094)}`, null],
    [`eyJ${'a'.repeat(50)}eyJ${'a'.repeat(4093)}`, `eyJ${'a'.repeat(50)}`],
    [`${'eyJ'.repeat(3000)}a`, 'eyJ'.repeat(3000 - 1365)],
    [`eyJ${'a'.repeat(5000)}eyJ${'a'.repeat(6)}`, null],
    [`eyJ${'a'.repeat(5000)}eyJ${'a'.repeat(7)}`, `eyJ${'a'.repeat(5000)}`],
  ]) {
    assert.equal(masked(`x ${first}${tail} y`), kept === null ? `x ${first}${tail} y` : `x ${kept}[redacted:jwt] y`, `${first.length}`)
  }
  // Each of these starts a token that ends in the next one.
  assert.equal(masked(`eyJaaaaaaa.eyJbbbbbbb${tail}`), '[redacted:jwt].cccccccccc')
  for (const part of ['b'.repeat(9), 'b'.repeat(4097)]) assert.equal(masked(`eyJaaaaaaa.${part}.${'c'.repeat(10)}`), `eyJaaaaaaa.${part}.${'c'.repeat(10)}`)
})

test('the lower case of a text has its length, so a secret behind \u0130 is masked where it stands', () => {
  const text = `\u0130\u0130\u212A BEARER ${'a'.repeat(20)} end, Token=abcdefgh`
  assert.equal(redact(text, 'mask').text, '\u0130\u0130\u212A [redacted:bearer] end, Token=[redacted:assignment]')
})
