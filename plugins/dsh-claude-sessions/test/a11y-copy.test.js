import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { baseOf, listCodes } from '../src/codes.js'
import { COMMAND_TEXT, COPIED_CODES, GUIDE, copyOf } from '../src/copy.js'
import { makeCommand } from './helpers/command.js'
import { localOf } from './helpers/restore.js'
import { family } from './helpers/service.js'

// ui.md criterion 7: every code has a text and a recovery line, and the output is
// plain text that says everything in words.

const MAX_LINE = 200
const SRC = new URL('../src/', import.meta.url)
const PATH_RE = /(?:\/[\w .-]+){2,}/g

/** A code is registered when its module is loaded, so every module has to be. */
const loadAll = () => Promise.all(readdirSync(SRC).filter((name) => name.endsWith('.js')).map((name) => import(new URL(name, SRC))))

test('every registered code has copy, and no copy is left over', async () => {
  await loadAll()
  const codes = listCodes().map(({ code }) => code)
  assert.ok(codes.length > 100, 'the modules are loaded')
  assert.deepEqual(codes.filter((code) => !COPIED_CODES.includes(code)), [])
  assert.deepEqual(COPIED_CODES.filter((code) => !codes.includes(code)), [])
})

test('the key of a copy says its kind; a meaning and a recovery are one sentence each', async () => {
  await loadAll()
  const prefix = { error: 'error', warning: 'warn', info: 'info' }
  for (const { code, kind } of listCodes()) {
    const { key, text, recovery } = copyOf(code)
    assert.equal(key, `${prefix[kind]}.${code}`)
    for (const sentence of [text, recovery]) {
      assert.match(sentence, /^[A-Z`][^\n]*\.$/, code)
      assert.equal(sentence.split(/\. [A-Z]/).length, 1, `one sentence: ${code}`)
      assert.ok(sentence.length <= 160, code)
      assert.doesNotMatch(sentence, PATH_RE, code)
      assert.match(sentence, /^[\x20-\x7e]*$/, code)
    }
  }
  assert.deepEqual(copyOf('secret-masked:api-key'), copyOf('secret-masked'))
  assert.equal(copyOf('no-such-code'), undefined)
  assert.equal(copyOf('constructor'), undefined)
})

test('the advice for a Session outside its Workspace does not promise that another import adds it', () => {
  const { recovery } = copyOf('attach-failed')
  assert.match(recovery, /`reimport`.*another import does not add/)
})

test('the texts of the command and the guide are plain ASCII lines of a bounded length', () => {
  const samples = {
    'command.help': ['claude-sessions'], 'command.confirm-hint': ['/x'], 'command.confirm-restore': ['/x'], 'command.valid-until': ['x'], 'command.more': [1],
    'rebuild.done': [{ entries: 1, skipped: 1, dropped: 1, discarded: 1, truncated: true }], 'refresh.done': [{ deny: 1, ask: 1, isEnforced: false }],
    'reset.gate': [{ lines: 1 }], 'reset.messages': [{ messages: 1 }],
  }
  for (const [key, value] of Object.entries(COMMAND_TEXT)) {
    const text = typeof value === 'function' ? value(...samples[key]) : value
    assert.doesNotMatch(text, /undefined|NaN|\[object/, key)
    for (const line of text.split('\n')) assert.ok(line.length <= MAX_LINE && /^[\x20-\x7e]*$/.test(line), `${key}: ${line}`)
  }
  assert.match(GUIDE, /^[\x20-\x7e\n]*$/)
})

test('what the command prints has no long line besides paths, and states are words', async (t) => {
  const { type, allow } = makeCommand(t, { transcripts: (tree) => family(tree.project, 3).all })
  const lines = ['list', 'preview #4', `import #4 --children ${localOf(1)}`, 'links #4', 'help', 'nothing', 'preview #9', 'import', 'rebuild']
  const shown = []
  for (const line of lines) shown.push([line, (await type(line)).text])
  allow()
  shown.push(['import', (await type(`import #4 --children ${localOf(1)} --yes`)).text], ['again', (await type('import #4 --yes')).text], ['again', (await type('import #4 --yes')).text])
  for (const [line, text] of shown) {
    assert.doesNotMatch(text, /undefined|NaN|\[object|\u001b/, line)
    // The continuation record is one line, because the user pastes it into a note (session-import 8.1).
    for (const one of text.split('\n').filter((each) => !each.startsWith('Continued Claude Code session'))) assert.ok(one.replaceAll(PATH_RE, '').length <= MAX_LINE, `${line}: ${one}`)
  }
  assert.match(shown[1][1], /: resolved/)
})

test('an error of the command has its code, its reason and its recovery line', async (t) => {
  const { type } = makeCommand(t)
  const { kind, text } = await type('preview #1')
  const [first, recovery] = text.split('\n')
  const [, code] = /^Failed \(([a-z-]+)\): ./.exec(first)
  assert.deepEqual([kind, code, recovery], ['error', 'stale-list', copyOf(baseOf(code)).recovery])
})
