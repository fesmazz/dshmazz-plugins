import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeTitle, truncateUtf8, utf8ByteLength } from '../src/text.js'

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
