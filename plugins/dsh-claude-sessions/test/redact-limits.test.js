import { test } from 'node:test'
import assert from 'node:assert/strict'
import { redact, redactShown, PATTERN_BOUNDS } from '../src/redact.js'
import { convertResultSteps } from '../src/result-parts.js'
import { finishWithBreaks, partsOf } from '../src/steps.js'
import { makeService, plain } from './helpers/service.js'
import { startWork } from './helpers/work-time.js'

// AC-53: the time and size bounds of 5a on adversarial 4 MiB inputs. The whole
// pass is linear-time and size-bounded; a budget check fails closed with a
// `[redacted:time-budget]` remainder, and the end of a key is searched 64 times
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

test('the search for the end of a key runs 64 times, and no later key stays in view', () => {
  assert.equal(redact(privateKeySpam, 'mask', { timeBudgetMs: Infinity }).text, '[redacted:private-key]')
  const body = 'MIIEowIBAAKCAQEA7Zk2Wv9Xb4Lm6T'
  const key = `${privateKeyHeader}${body}\n-----END RSA ${'PRIVATE'} KEY-----\n`
  const exact = redact(`${key.repeat(64)}after`, 'mask')
  assert.deepEqual([exact.counts.get('private-key'), exact.text.endsWith('\nafter')], [64, true])
  assert.ok(!redact(`${key.repeat(200)}after`, 'mask').text.includes(body))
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

const CUT = '[redacted:time-budget]'
const ZERO_WIDTH = '\u200B'
const SPLIT_KEY = `s${ZERO_WIDTH}${API_KEY.slice(1)}`
/** A line of 4 MiB in UTF-8 that is `part` again and again. */
const lineOf = (part, start = '') => start + part.repeat(Math.floor((FOUR_MIB - 400) / Buffer.byteLength(part)))

test('a line of 4 MiB stays fast when its shown form is long or every sign needs work', () => {
  const inputs = {
    'one character that becomes 18': lineOf('\uFDFA', `token=abcdefgh1 ${SPLIT_KEY} `),
    'passwords in addresses': lineOf(`://u:p@${ZERO_WIDTH}`),
    'a character without a lower case of its length': lineOf('\u0130eyJ', `${API_KEY} ${SPLIT_KEY} `),
    'a keyword before a fullwidth colon': lineOf('token\uFF1A\u7136', `token=abcdefgh1 ${SPLIT_KEY} `),
  }
  for (const [name, text] of Object.entries(inputs)) {
    // With a budget for each pass alone eight times the first two took 11 s and more.
    const times = name.startsWith('a ') ? 3 : 8
    const done = startWork()
    for (let i = 0; i < times; i++) redactShown(text, 'mask')
    done(name)
  }
})

test('a shown form that is many times as long as its text is not searched, and nothing of it is shown', () => {
  const text = lineOf('\uFDFA', `token=abcdefgh1 ${SPLIT_KEY} `)
  assert.deepEqual(redactShown(text, 'mask'), { text: CUT, counts: new Map([['time-budget', 1]]) })
  assert.deepEqual(redactShown(text, 'warn'), { text, counts: new Map([['time-budget', 1]]) })
  // Text that only becomes three times as long, and a short one that becomes longer.
  for (const long of [lineOf('\u2026'), lineOf('\u00BD'), '\uFDFA '.repeat(3000)]) assert.equal(redactShown(long, 'mask').text === long, true)
})

test('hidden characters behind many keywords are read once', () => {
  const words = ['token=', 'secret=', 'passwd=', 'password=', 'apikey=', 'api_key=', 'api-key='].join('')
  const stop = startWork(3000)
  for (const sign of ['\u061C', ZERO_WIDTH]) {
    // The password of the URL covers all keywords, so that their values are never taken.
    const { text, counts } = redactShown(`://:${words}a@${sign.repeat(6900)}`.repeat(300), 'mask')
    assert.deepEqual([[...counts], text.includes('token=')], [[['url-credentials', 300]], false])
  }
  stop()
})

test('a pass ends after 100,000 secrets, and the rest is replaced', () => {
  const secrets = (count, sign = '') => `${sign}${'token=abcdefgh1 '.repeat(count)}`
  for (const sign of ['', '\u00E9']) {
    const all = redactShown(secrets(99_999, sign), 'mask', { timeBudgetMs: Infinity })
    assert.deepEqual([all.counts.get('assignment'), all.counts.has('time-budget')], [99_999, false])
    const cut = redactShown(secrets(100_001, sign), 'mask', { timeBudgetMs: Infinity })
    assert.deepEqual([...cut.counts], [['assignment', 100_000], ['time-budget', 1]])
    assert.ok(cut.text.endsWith(`token=[redacted:assignment]${CUT}`) && !cut.text.includes('abcdefgh'))
  }
})

test('what stands before a cut holds no secret, also none that is split', () => {
  // Each look at the clock comes 150 ms after the one before it, so the second of a pass is too late.
  let time = 0
  const text = `\u00E9 ${`${API_KEY} ${SPLIT_KEY} pass${ZERO_WIDTH}word=hunter2hunter2 `.repeat(3000)}`
  const { text: shown, counts } = redactShown(text, 'mask', { now: () => (time += 150) })
  assert.equal(counts.get('time-budget'), 1)
  assert.ok(shown.startsWith('\u00E9 [redacted:api-key] [redacted:api-key] password=[redacted:assignment] ') && shown.endsWith(CUT))
  assert.ok(!shown.includes(API_KEY.slice(1)) && !shown.includes('hunter2'))
})

test('ordinary long text never meets a limit, however slow the machine is', () => {
  const lines = {
    code: '  const total = sizes.reduce((sum, size) => sum + size, 0) // constru\u00E7\u00E3o\n', log: '2026-01-02T10:11:12Z INFO token: refreshed https://a.example/b?c=d :: caf\u00E9\n',
    Chinese: '\u8BF7\u68C0\u67E5 token\uFF1A\u5982\u679C\u8FC7\u671F\u5C31\u5237\u65B0\u4EE4\u724C\uFF0C\u7136\u540E\u518D\u6B21\u53D1\u9001\u3002\n', Vietnamese: 'Ti\u00EA\u0301ng Vi\u00EA\u0323t r\u00E2\u0301t \u0111e\u0323p. ',
  }
  for (const [name, line] of Object.entries(lines)) {
    let time = 0
    const text = lineOf(line, `${API_KEY} `)
    const { text: shown, counts } = redactShown(text, 'mask', { now: () => (time += 150) })
    assert.deepEqual([[...counts], shown === text.replace(API_KEY, '[redacted:api-key]')], [[['api-key', 1]], true], name)
  }
})

test('a long text counts as many steps, so the event loop goes on between the texts of one line', async () => {
  const long = 'x'.repeat(64 * 4096)
  assert.deepEqual([...convertResultSteps([{ type: 'text', text: long }, null, { type: 'text', text: 'x' }])], [65, 1, 1])
  let turns = 0
  const count = () => { turns++; timer = setImmediate(count) }
  let timer = setImmediate(count)
  const done = await finishWithBreaks((function* () {
    for (let i = 0; i < 4; i++) yield partsOf(long)
    return 'done'
  })())
  clearImmediate(timer)
  assert.deepEqual([done, turns >= 3], ['done', true])
})

test('a token is found behind a start of another one', () => {
  const body = 'A1b2'.repeat(9)
  for (const [text, masked] of [
    [`gh${'gh'}o_${body}`, 'gh[redacted:github-token]'], [`gh${'gh'}x_${body}`, `gh${'gh'}x_${body}`], [`xo${'xox'}b-${body}`, 'xo[redacted:slack-token]'],
    [`xoxb-${'xox'}p-${body}`, '[redacted:slack-token]'], [`${'gh'}p_${'gh'}u_${body}`, `${'gh'}p_[redacted:github-token]`],
  ]) assert.equal(redact(text, 'mask').text, masked)
})
