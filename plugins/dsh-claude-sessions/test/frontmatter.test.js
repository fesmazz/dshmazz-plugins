import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cleanLine, parseFrontmatter } from '../src/agents-skills.js'

// instructions-and-settings.md section 6: a restricted parser, not YAML.

const KEYS = ['name', 'description', 'tools', 'hooks', 'model']
const parse = (...lines) => parseFrontmatter(['---', ...lines, '---', 'body'].join('\n'), KEYS)
const valueOf = (value, ...more) => parse(`description: ${value}`, ...more).data.description

test('plain, single-quoted and double-quoted values', () => {
  for (const [raw, expected] of [
    ['plain text: with a colon', 'plain text: with a colon'], ['text # a comment', 'text'], ['a#b', 'a#b'], ["'it''s'", "it's"], ["'a' # c", 'a'],
    ['"a \\"b\\" \\u00e9"', 'a "b" \u00e9'], ['true', 'true'], ['', ''], ['"open', null], ["'open", null], ['{a: b}', null], ['"a" b', null],
  ]) assert.equal(valueOf(raw), expected, raw)
  assert.equal(valueOf('first', '  second', '  third'), 'first second third')
})

test('inline lists and block lists', () => {
  const tools = (...lines) => parse(...lines).data.tools
  assert.deepEqual(tools('tools: [Read, "a, b", \'c\']'), ['Read', 'a, b', 'c'])
  assert.deepEqual(tools('tools: []'), [])
  assert.deepEqual(tools('tools:', '  - Read', '  - "Bash(x)"'), ['Read', 'Bash(x)'])
  assert.deepEqual(tools('tools:', '- Read', '- Edit', 'name: x'), ['Read', 'Edit'])
  assert.equal(tools('tools: [Read'), null)
  assert.equal(tools('tools: ["Read]'), null)
})

test('literal and folded blocks are read for the description only', () => {
  assert.equal(valueOf('|', '  one', '    two', '', '  three'), 'one\n  two\n\nthree')
  assert.equal(valueOf('>-', '  one', '  two'), 'one two')
  assert.equal(parse('model: |', '  x').data.model, null)
})

test('a nested map marks its key as present and is not read', () => {
  const parsed = parse('hooks:', '  PreToolUse:', '    - command: run', 'name: a')
  assert.deepEqual([parsed.data, parsed.refused], [{ hooks: null, name: 'a' }, 0])
})

test('aliases, anchors, tags, merge keys, directives and tabs drop the key and are counted', () => {
  for (const lines of [
    ['name: &a x'], ['name: *a'], ['name: !!js/function x'], ['name: !tag x'], ['name: %x'], ['name: << x'], ['tools: [Read, *a]'],
    ['tools:', '  - &a Read'], ['tools:', '\t- Read'], ['description: |', '  a', '\tb'], ['<<: *a'], ['"name": x'], ['not a key line'],
  ]) {
    const parsed = parse(...lines, 'model: kept')
    assert.deepEqual([parsed.data, parsed.refused, parsed.unknown], [{ model: 'kept' }, 1, 0], lines.join('|'))
  }
})

test('prototype keys and repeated keys are refused, unknown keys are counted', () => {
  const parsed = parse('__proto__: x', 'constructor: x', 'prototype: x', 'name: first', 'name: second', 'color: blue', 'other:', '  a: b')
  assert.deepEqual([parsed.data, parsed.refused, parsed.unknown], [{ name: 'first' }, 4, 2])
  assert.equal(Object.getPrototypeOf(parsed.data), Object.prototype)
  assert.equal(parseFrontmatter('---\n__proto__: x\n---\n', ['__proto__']).refused, 1)
})

test('the header must open the file, be closed and stay within its limits', () => {
  for (const text of ['', 'name: x', '\n---\nname: x\n---', '---', '---\nname: x', '----\nname: x\n----', ' ---\nname: x\n---']) {
    assert.equal(parseFrontmatter(text, KEYS), null, JSON.stringify(text))
  }
  const withLines = (n) => parse('name: x', ...Array.from({ length: n - 1 }, () => '# c'))
  assert.equal(withLines(200).data.name, 'x')
  assert.equal(withLines(201), null)
  const withBytes = (n) => parse(`name: ${'x'.repeat(n - 6)}`)
  assert.equal(withBytes(16 * 1024).data.name.length, 16 * 1024 - 6)
  assert.equal(withBytes(16 * 1024 + 1), null)
})

test('the body is what follows the header, also with CRLF and a byte-order mark', () => {
  assert.equal(parseFrontmatter('---\nname: x\n---\nline\n---\nend\n', KEYS).body, 'line\n---\nend\n')
  const windows = parseFrontmatter('\uFEFF---\r\nname: x\r\n---\r\nline\r\n', KEYS)
  assert.deepEqual([windows.data.name, windows.body], ['x', 'line\r\n'])
  assert.equal(parseFrontmatter('---\n---', KEYS).body, '')
})

test('hostile headers neither throw nor take long', () => {
  const started = process.hrtime.bigint()
  const size = 16 * 1024 - 20
  for (const value of ['"'.repeat(size), "'".repeat(size), '\\"'.repeat(size / 2), `[${'"a",'.repeat(size / 4 - 1)}`, `[${','.repeat(size - 2)}]`, `[${"'".repeat(size - 2)}]`, ' '.repeat(size), `a${' #'.repeat(size / 2 - 1)}`, '['.repeat(size)]) {
    assert.notEqual(parse(`description: ${value}`), undefined)
  }
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 2000)
})

test('display text is one line without control or bidi characters, cut on a code point', () => {
  assert.equal(cleanLine('a\n\u001b[31mb\u202e\u200bc\u2028d', 100), 'a [31mb c d')
  assert.equal(cleanLine('\u{1F600}'.repeat(5), 3), '\u{1F600}'.repeat(3))
  assert.equal(cleanLine(['a'], 3), '')
})
