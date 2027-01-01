import { test } from 'node:test'
import assert from 'node:assert/strict'
import { redact, PATTERN_BOUNDS } from '../src/redact.js'
import { runLines } from './fixtures/golden-harness.js'
import './helpers/umask.js'
import { startWork } from './helpers/work-time.js'

// AC-13: every class of 5a, built at run time so no token-shaped literal exists
// in the repository (AC-34 scans for them), both modes, no matched text in any
// diagnostic, and ordinary text untouched.

// Secret shapes assembled from fragments at run time (the literal anchor is
// split so the hygiene scanner never sees a token-shaped literal).
const AWS_AKIA = 'A' + 'KIA' + 'ABCDEFGHIJKLMNOP'
const AWS_ASIA = 'A' + 'SIA' + 'ABCDEFGHIJKLMNOP'
const GHP = 'gh' + 'p_' + 'a'.repeat(36)
const GHO = 'gh' + 'o_' + 'a'.repeat(36)
const GHU = 'gh' + 'u_' + 'a'.repeat(36)
const GHS = 'gh' + 's_' + 'a'.repeat(36)
const GHR = 'gh' + 'r_' + 'a'.repeat(36)
const GITHUB_PAT = 'github' + '_pat_' + 'a'.repeat(22)
const SLACK = 'xo' + 'xb-' + 'a'.repeat(10)
const API_KEY = 's' + 'k' + '-' + 'a'.repeat(20)
const GOOGLE_KEY = 'AI' + 'za' + 'a'.repeat(35)
const JWT = 'eyJ' + 'a'.repeat(7) + '.' + 'b'.repeat(10) + '.' + 'c'.repeat(10)
const BEARER = 'Bearer ' + 'd'.repeat(20)
const PRIVATE_KEY = '-----BEGIN RSA PRIVATE KEY-----\nMIIB fake body\n-----END RSA PRIVATE KEY-----'

const CLASSES = new Set(['private-key', 'aws-key-id', 'github-token', 'slack-token', 'api-key', 'google-key', 'jwt', 'bearer', 'url-credentials', 'assignment', 'key-name'])

test('every fixed-anchor class is masked, with a count and no matched text', () => {
  const cases = [
    [AWS_AKIA, 'aws-key-id'],
    [AWS_ASIA, 'aws-key-id'],
    [GHP, 'github-token'],
    [GHO, 'github-token'],
    [GHU, 'github-token'],
    [GHS, 'github-token'],
    [GHR, 'github-token'],
    [GITHUB_PAT, 'github-token'],
    [SLACK, 'slack-token'],
    [API_KEY, 'api-key'],
    [GOOGLE_KEY, 'google-key'],
    [JWT, 'jwt'],
    [BEARER, 'bearer'],
    [PRIVATE_KEY, 'private-key'],
  ]
  for (const [secret, cls] of cases) {
    const { text, counts } = redact(`pre ${secret} post`, 'mask')
    assert.ok(text.includes(`[redacted:${cls}]`), `${cls}: no mask in ${JSON.stringify(text)}`)
    assert.ok(!text.includes(secret), `${cls}: matched text leaked into the result`)
    assert.equal(counts.get(cls), 1, `${cls}: count`)
    assert.deepEqual([...counts.keys()], [cls], `${cls}: counts keyed by class only`)
  }
})

test('url-credentials masks only the password part', () => {
  const host = '@' + 'example.com'
  const { text, counts } = redact('see https://alice:secret1234' + host + ' now', 'mask')
  assert.equal(text, 'see https://alice:[redacted:url-credentials]' + host + ' now')
  assert.equal(counts.get('url-credentials'), 1)
  assert.ok(!text.includes('secret1234'), 'password leaked')
})

test('assignment masks only the value, for = and : forms', () => {
  const eq = redact('export MY_API_KEY=' + 'v'.repeat(8) + ' done', 'mask')
  assert.equal(eq.text, 'export MY_API_KEY=[redacted:assignment] done')
  assert.equal(eq.counts.get('assignment'), 1)

  const col = redact('x TOKEN:' + 'w'.repeat(8), 'mask')
  assert.equal(col.text, 'x TOKEN:[redacted:assignment]')
  assert.equal(col.counts.get('assignment'), 1)
})

test('key-name masks the whole string value under a sensitive key', () => {
  for (const key of ['password', 'passwd', 'secret', 'token', 'api_key', 'apikey', 'authorization', 'access_key']) {
    const { text, counts } = redact('any value at all', 'mask', { keyName: key })
    assert.equal(text, '[redacted:key-name]', key)
    assert.equal(counts.get('key-name'), 1, key)
  }
  // Case-insensitive key name, and a non-sensitive key stays untouched.
  assert.equal(redact('v', 'mask', { keyName: 'Password' }).text, '[redacted:key-name]')
  assert.equal(redact('v', 'mask', { keyName: 'username' }).text, 'v')
})

test('warn mode leaves the text unchanged and only counts', () => {
  const original = `x ${API_KEY} ${AWS_AKIA} ${JWT} y`
  const { text, counts } = redact(original, 'warn')
  assert.equal(text, original, 'warn mode must not modify text')
  assert.equal(counts.get('api-key'), 1)
  assert.equal(counts.get('aws-key-id'), 1)
  assert.equal(counts.get('jwt'), 1)
})

test('counts accumulate per class across occurrences', () => {
  const { counts } = redact(`${API_KEY} and ${API_KEY}`, 'mask')
  assert.equal(counts.get('api-key'), 2)
})

test('ordinary text is untouched and near-misses are not masked', () => {
  const ordinary = [
    'hello world, this is fine',
    'task-notification and skip',
    'tokenize without a separator',
    'a bearer of bad news is just words',
    'eyJunk without dots',
    'https://example.com/path (no credentials)',
    'user' + '@' + 'example.com (no password)',
    'TOKEN' + '=', // keyword but no value
    'TOKEN=' + 'short', // value under 8 chars
    'AKIA', // prefix without the 16-char run
    'AIza', // prefix without the 35-char run
  ]
  for (const s of ordinary) {
    const { text, counts } = redact(s, 'mask')
    assert.equal(text, s, `ordinary text changed: ${JSON.stringify(s)}`)
    assert.equal(counts.size, 0, `false positive in: ${JSON.stringify(s)}`)
  }
})

test('masked text and the diagnostic built from counts never carry the matched text', () => {
  const secret = API_KEY
  const { text, counts } = redact(`before ${secret} after`, 'mask')
  // The diagnostic the caller builds from a count: "secret-masked:<class>".
  const diagnostic = [...counts.keys()].map((cls) => `secret-masked:${cls}`).join(' ')
  assert.ok(!text.includes(secret), 'matched text in masked text')
  assert.ok(!diagnostic.includes(secret), 'matched text in diagnostic')
  assert.equal(diagnostic, 'secret-masked:api-key')
})

test('a backtracking-shaped input (dense near-miss anchors) completes in bounded time', () => {
  const spam = ('TOKEN' + 'x').repeat(20000) // 120k chars, no "=" so no match
  const done = startWork()
  // Without the time budget of `redact`, which a busy machine can use up.
  const { text, counts } = redact(spam, 'mask', { timeBudgetMs: Infinity })
  assert.equal(text, spam, 'no real secret was present')
  assert.equal(counts.size, 0)
  done()
})

test('PATTERN_BOUNDS declares a finite forward bound for every class (no unbounded quantifier)', () => {
  for (const cls of CLASSES) {
    assert.ok(Object.hasOwn(PATTERN_BOUNDS, cls), `missing bound for ${cls}`)
    const bound = PATTERN_BOUNDS[cls]
    assert.ok(Number.isSafeInteger(bound) && bound >= 0, `bad bound for ${cls}: ${bound}`)
    assert.ok(bound <= 16384, `unbounded forward scan for ${cls}: ${bound}`)
  }
  assert.deepEqual(new Set(Object.keys(PATTERN_BOUNDS)), CLASSES)
})

// ---- integration: buildModel wires redact.js into every text path (G25) ----

const CWD = '/Users/example/work/demo-redact'
const VERSION = '2.1.353'

let rseq = 0
const rid = () => `n${rseq++}`

const rbase = (type, uuid, parent) => ({
  type, uuid, parentUuid: parent ?? null, isSidechain: false, isMeta: false,
  isCompactSummary: false, timestamp: '2026-01-01T00:00:00.000Z', cwd: CWD, version: VERSION,
})

function rwarn(model, base) {
  return model.diagnostics.warnings.filter((w) => w.code.startsWith(base))
}

test('buildModel masks secrets in a prompt, tool input, result, summary and notice', async () => {
  const u = rid()
  const callId = rid()
  const assistantUuid = rid()
  const lines = [
    { ...rbase('user', u, null), origin: { kind: 'human' }, turnOrigin: 'human', promptSource: 'sdk', message: { role: 'user', content: `prompt ${API_KEY}` } },
    { ...rbase('assistant', assistantUuid, u), isApiErrorMessage: false, apiBlockIndex: 0, message: { role: 'assistant', id: rid(), model: 'neutral-model', content: [{ type: 'tool_use', id: callId, name: 'neutral-tool', input: { secret: GITHUB_PAT } }] } },
    { ...rbase('user', rid(), assistantUuid), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: [{ type: 'text', text: `result ${PRIVATE_KEY}` }] }] } },
  ]
  const result = await runLines(lines)
  assert.equal(result.ok, true, result.message)
  const model = result.value

  const promptText = model.entries.find((e) => e.kind === 'user').blocks[0].text
  assert.ok(promptText.includes('[redacted:api-key]'))
  assert.ok(!promptText.includes(API_KEY), 'matched text leaked')

  const input = model.entries.find((e) => e.kind === 'assistant').blocks.find((b) => b.type === 'tool_use').input
  assert.equal(input.secret, '[redacted:key-name]')

  const resultText = model.entries.find((e) => e.kind === 'tool_result').blocks[0].text
  assert.ok(resultText.includes('[redacted:private-key]'))
  assert.ok(!resultText.includes('BEGIN RSA'), 'private key leaked')

  // Counts only in diagnostics, keyed by class.
  assert.ok(rwarn(model, 'secret-masked:api-key').length >= 1)
  assert.ok(rwarn(model, 'secret-masked:key-name').length >= 1)
  assert.ok(rwarn(model, 'secret-masked:private-key').length >= 1)
  // No matched text in any diagnostic.
  for (const w of model.diagnostics.warnings) assert.ok(!/BEGIN RSA|sk-[A-Za-z0-9]/.test(w.code), 'diagnostic leaked text')
})

test('buildModel masks a secret in a surviving notice (peer-message)', async () => {
  const promptUuid = rid()
  const peerUuid = rid()
  const lines = [
    { ...rbase('user', promptUuid, null), origin: { kind: 'human' }, turnOrigin: 'human', promptSource: 'sdk', message: { role: 'user', content: 'start' } },
    { ...rbase('user', peerUuid, promptUuid), isMeta: true, origin: { kind: 'peer', from: 'local_0'.padEnd(18, '0') }, turnOrigin: 'peer', promptSource: 'system', message: { role: 'user', content: `notice ${BEARER}` } },
    { ...rbase('assistant', rid(), peerUuid), isApiErrorMessage: false, apiBlockIndex: 0, message: { role: 'assistant', id: rid(), model: 'neutral-model', content: [{ type: 'text', text: 'done' }] } },
  ]
  const result = await runLines(lines)
  assert.equal(result.ok, true, result.message)
  const notice = result.value.entries.find((e) => e.kind === 'notice')
  assert.ok(notice.text.includes('[redacted:bearer]'), 'notice secret not masked')
  assert.ok(!notice.text.includes(BEARER), 'notice matched text leaked')
})

test('warn mode leaves text unchanged and only counts secret-found', async () => {
  const u = rid()
  const lines = [
    { ...rbase('user', u, null), origin: { kind: 'human' }, turnOrigin: 'human', promptSource: 'sdk', message: { role: 'user', content: `see ${API_KEY} here` } },
  ]
  const result = await runLines(lines, { opts: { redactMode: 'warn' } })
  assert.equal(result.ok, true)
  const promptText = result.value.entries[0].blocks[0].text
  assert.ok(promptText.includes(API_KEY), 'warn mode must not modify text')
  assert.ok(rwarn(result.value, 'secret-found:api-key').length >= 1)
})
