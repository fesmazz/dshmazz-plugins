import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hasLongMarkRun, normalizeTitle, normalizeUnicode, tailUtf8, truncateUtf8, utf8ByteLength } from '../src/text.js'
import { sanitizeText } from '../src/normalize.js'
import { runLines } from './fixtures/golden-harness.js'
import './helpers/umask.js'
import { startWork } from './helpers/work-time.js'

// AC-16: titles are normalized to 80 UTF-8 bytes with no ESC, CSI/OSC, control
// or bidi characters. This file covers the `text.js` cases; WP-14 extends it
// with the identity.title order and agentName/mode cases.

test('normalizeTitle strips ANSI escape sequences, control and bidi characters', () => {
  // A CSI colour sequence, an OSC sequence, NUL, DEL and a bidi mark, around
  // literal words with spaces that survive.
  const hostile = 'Re\x1b[31md text \x1b]0;title\x07tail\u0000\u007f\u202eend'
  const title = normalizeTitle(hostile)
  assert.equal(title, 'Red text tailend')
  assert.ok(!title.includes('\u001b'), 'an ESC survived')
  assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(title), 'a control character survived')
  assert.ok(!/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/.test(title), 'a bidi/zero-width character survived')
})

test('normalizeTitle collapses whitespace and trims', () => {
  assert.equal(normalizeTitle('  spaced\t\ntitle  '), 'spaced title')
  assert.equal(normalizeTitle('line1\nline2'), 'line1 line2')
})

test('normalizeTitle returns null for a non-string or empty result', () => {
  assert.equal(normalizeTitle(null), null)
  assert.equal(normalizeTitle(42), null)
  assert.equal(normalizeTitle(''), null)
  assert.equal(normalizeTitle('   '), null)
  assert.equal(normalizeTitle('\u001b[31m'), null)
})

test('normalizeTitle truncates to 80 UTF-8 bytes on a code-point boundary', () => {
  const ascii = normalizeTitle('a'.repeat(200))
  assert.equal(ascii.length, 80)
  assert.equal(utf8ByteLength(ascii), 80)

  // 79 ASCII bytes + a 3-byte character: the cut lands before the character.
  const multibyte = normalizeTitle('a'.repeat(79) + '€')
  assert.equal(utf8ByteLength(multibyte), 79)
  assert.equal(multibyte, 'a'.repeat(79))
})

test('truncateUtf8 never splits a multi-byte character', () => {
  assert.equal(truncateUtf8('hello', 80), 'hello')
  assert.equal(truncateUtf8('abc', 3), 'abc')
  assert.equal(truncateUtf8('abc', 2), 'ab')
  // Cutting in the middle of the euro sign backs up to the whole code point.
  assert.equal(truncateUtf8('a€', 2), 'a')
  assert.equal(truncateUtf8('€€', 4), '€')
  assert.equal(truncateUtf8('', 5), '')
  assert.equal(truncateUtf8('abc', 0), '')
  assert.equal(truncateUtf8(null, 5), '')
})

test('utf8ByteLength counts bytes, not code units', () => {
  assert.equal(utf8ByteLength('abc'), 3)
  assert.equal(utf8ByteLength('€'), 3)
  assert.equal(utf8ByteLength('a😀b'), 6)
})

// ---- identity.title order, agentName and identity.mode (section 6) ----

const CWD = '/Users/example/work/demo-title'
const VERSION = '2.1.353'

let seq = 0
const uid = () => `n${seq++}`

const base = (type, uuid, parent) => ({
  type, uuid, parentUuid: parent ?? null, isSidechain: false, isMeta: false,
  isCompactSummary: false, timestamp: '2026-01-01T00:00:00.000Z', cwd: CWD, version: VERSION,
})

const prompt = (uuid, parent) => ({
  ...base('user', uuid, parent), origin: { kind: 'human' }, turnOrigin: 'human',
  promptSource: 'sdk', message: { role: 'user', content: 'hello' },
})

const answer = (uuid, parent) => ({
  ...base('assistant', uuid, parent), isApiErrorMessage: false, apiBlockIndex: 0,
  message: { role: 'assistant', id: uid(), model: 'neutral-model', content: [{ type: 'text', text: 'hi' }] },
})

const turn = (parent) => {
  const u = prompt(uid(), parent)
  const a = answer(uid(), u.uuid)
  return { u, a }
}

/** One plain turn plus the given metadata lines, then the identity model. */
async function identityModel(metadata, { sidecars = {}, opts = {} } = {}) {
  const t = turn(null)
  const lines = [t.u, t.a, ...metadata]
  const result = await runLines(lines, { sidecars, opts })
  assert.equal(result.ok, true, result.message)
  return result.value.identity
}

test('title order: custom-title.json sidecar, then custom-title, agent-name, none; the last prompt is never a title', async () => {
  const customTitleLine = { type: 'custom-title', customTitle: 'line title' }
  const agentNameLine = { type: 'agent-name', agentName: 'agent title' }
  const lastPromptLine = { type: 'last-prompt', lastPrompt: 'prompt title', leafUuid: null }

  // Sidecar wins over the line and every other source.
  const sidecar = await identityModel([customTitleLine, agentNameLine, lastPromptLine], {
    sidecars: { 'custom-title.json': JSON.stringify({ customTitle: 'sidecar title' }) },
  })
  assert.equal(sidecar.title, 'sidecar title')
  assert.equal(sidecar.titleSource, 'custom-title')

  // Custom-title line wins over agent-name and last-prompt.
  const line = await identityModel([customTitleLine, agentNameLine, lastPromptLine])
  assert.equal(line.title, 'line title')
  assert.equal(line.titleSource, 'custom-title')

  // agent-name is the last source.
  const agent = await identityModel([agentNameLine, lastPromptLine])
  assert.equal(agent.title, 'agent title')
  assert.equal(agent.titleSource, 'agent-name')

  // The text of a prompt is no title (AC-16).
  const lastPrompt = await identityModel([lastPromptLine])
  assert.equal(lastPrompt.title, null)
  assert.equal(lastPrompt.titleSource, 'none')

  // Nothing → none.
  const none = await identityModel([])
  assert.equal(none.title, null)
  assert.equal(none.titleSource, 'none')
})

test('agentName is normalized like a title and defaults to null', async () => {
  const noAgent = await identityModel([])
  assert.equal(noAgent.agentName, null)

  const hostile = { type: 'agent-name', agentName: '  Agent\u200e\u001b[31m Name  ' }
  const withAgent = await identityModel([hostile])
  assert.equal(withAgent.agentName, 'Agent Name')
})

test('identity.mode is the last mode line matching the pattern, else null', async () => {
  const normal = await identityModel([{ type: 'mode', mode: 'normal' }])
  assert.equal(normal.mode, 'normal')

  // An invalid value (out-of-pattern) is ignored.
  const invalid = await identityModel([{ type: 'mode', mode: 'not valid!' }])
  assert.equal(invalid.mode, null)
})

test('permission-mode is recorded as a diagnostic, never a model field', async () => {
  const result = await runLines((() => {
    const t = turn(null)
    return [t.u, t.a, { type: 'permission-mode', permissionMode: 'auto' }]
  })())
  assert.equal(result.ok, true)
  assert.equal(result.value.identity.mode, null)
  assert.ok(result.value.diagnostics.warnings.some((w) => w.code === 'permission-mode:auto'))
})

test('only the permission modes of Claude Code are named; any other word is counted as other', async () => {
  const codeOf = async (permissionMode) => {
    const { u, a } = turn(null)
    const { value } = await runLines([u, a, { type: 'permission-mode', permissionMode }])
    return value.diagnostics.warnings.map(({ code }) => code).filter((code) => code.startsWith('permission-mode'))
  }
  for (const mode of ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']) assert.deepEqual(await codeOf(mode), [`permission-mode:${mode}`])
  for (const mode of ['Ignore-all-rules', 'AUTO', 'constructor', 'two words', '', '\u202e', 'x'.repeat(5000)]) assert.deepEqual(await codeOf(mode), ['permission-mode:other'])
  assert.deepEqual(await codeOf(7), [])
})

test('cwdRecorded and cwdRelocated come from the transcript tail', async () => {
  const identity = await identityModel([{ type: 'relocated', relocatedCwd: '/Users/example/work/demo-relocated' }])
  assert.equal(identity.cwdRecorded, CWD)
  assert.equal(identity.cwdRelocated, '/Users/example/work/demo-relocated')
})

test('a recorded directory with a NUL or half a character is no directory, and the session stays readable', async () => {
  for (const bad of ['/srv/\u0000app', '/srv/\ud800']) {
    const { u, a } = turn(null)
    const result = await runLines([{ ...u, cwd: bad }, { ...a, cwd: bad }, { type: 'relocated', relocatedCwd: bad }])
    assert.equal(result.ok, true, result.message)
    assert.deepEqual([result.value.identity.cwdRecorded, result.value.identity.cwdRelocated], [null, null])
  }
})

test('a secret-shaped title or agent name is masked (F-2)', async () => {
  const customTitleLine = { type: 'custom-title', customTitle: 'key ' + 'sk-' + 'a'.repeat(20) }
  const masked = await identityModel([customTitleLine])
  assert.ok(!masked.title.includes('sk-'), `secret survived in title: ${masked.title}`)
  const agentNameLine = { type: 'agent-name', agentName: 'token ' + 'ghp_' + 'a'.repeat(36) }
  const maskedAgent = await identityModel([agentNameLine])
  assert.ok(!maskedAgent.agentName.includes('ghp_'), `secret survived in agent name: ${maskedAgent.agentName}`)
})

test('normalizeUnicode is String.normalize up to 32 marks in a row and linear beyond', () => {
  const marks = (pairs) => `e${'\u0301\u0316'.repeat(pairs)}`
  for (const form of ['NFC', 'NFD', 'NFKC']) {
    for (const text of ['', 'caf\u00e9 \ufb01', marks(16), `${marks(16)}${marks(16)}`]) assert.equal(normalizeUnicode(text, form), text.normalize(form))
  }
  assert.deepEqual([hasLongMarkRun(marks(16)), hasLongMarkRun(`${marks(16)}\u0301`)], [false, true])
  // The halfwidth sound marks are letters until NFKC turns them into marks.
  for (const [text, form] of [[marks(1 << 19), 'NFC'], [marks(1 << 19), 'NFKC'], [`a${'\uff9e\u0301'.repeat(1 << 19)}`, 'NFKC']]) {
    const done = startWork()
    const normalized = normalizeUnicode(`${text}z`, form)
    done(form)
    assert.ok(normalized.endsWith('z') && normalized.length > text.length - 3)
  }
})

test('a secret is masked before the cut, also when a hidden character splits it and in the mode warn', async () => {
  const secret = `${'gh'}p_${'a1B2'.repeat(9)}`
  for (const redactMode of ['mask', 'warn']) {
    for (const hidden of ['', '\u200b', '\u00ad', '\u001b[0m']) {
      const value = `${'x'.repeat(60)} ${secret.slice(0, 2)}${hidden}${secret.slice(2)}`
      const identity = await identityModel([{ type: 'custom-title', customTitle: value }, { type: 'agent-name', agentName: value }], { opts: { redactMode } })
      for (const text of [identity.title, identity.agentName]) assert.equal(text, `${'x'.repeat(60)} [redacted:github-to`, JSON.stringify(hidden))
    }
  }
})

/** The cut as it is defined: whole characters, one after the other, while they fit. */
function cutSlowly(characters, maxBytes) {
  let used = 0
  const kept = []
  for (const character of characters) {
    used += new TextEncoder().encode(character).length
    if (used > maxBytes) break
    kept.push(character)
  }
  return kept
}

test('both cuts keep the characters that fit, at every limit and with half characters', () => {
  const pieces = ['a', '\u007f', '\u0080', '\u00e9', '\u07ff', '\u0800', '\u4e2d', '\uffff', '\u{1F600}', '\ud83d', '\ude00']
  const texts = pieces.flatMap((a) => pieces.flatMap((b) => pieces.map((c) => `${a}${b}${c}${a}${b}`)))
  for (const text of ['', ...texts]) {
    const size = new TextEncoder().encode(text).length
    assert.equal(utf8ByteLength(text), size)
    for (let limit = -1; limit <= size + 1; limit++) {
      assert.equal(truncateUtf8(text, limit), cutSlowly([...text], limit).join(''), JSON.stringify([text, limit]))
      assert.equal(tailUtf8(text, limit), cutSlowly([...text].reverse(), limit).reverse().join(''), JSON.stringify([text, limit]))
    }
  }
})

test('a text is cleaned as one would do it character by character', () => {
  const pieces = ['a', '\0', '\r', '\n', '\u{1F600}', '\ud83d', '\ude00']
  for (const text of pieces.flatMap((a) => pieces.flatMap((b) => pieces.flatMap((c) => pieces.map((d) => a + b + c + d))))) {
    const expected = [...text].map((character, i, all) => {
      if (character === '\0' || (character === '\n' && all[i - 1] === '\r')) return ''
      return character === '\r' ? '\n' : character.isWellFormed() ? character : '\ufffd'
    }).join('')
    assert.equal(sanitizeText(text), expected, JSON.stringify(text))
  }
})
