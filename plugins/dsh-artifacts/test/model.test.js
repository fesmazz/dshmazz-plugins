import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { CODES, failure } from '../src/codes.js'
import {
  artifactBytes, formatMeta, isArtifactId, isImageName, isLibraryList, isNewTitle, isPageError, isReport, isSameContent, isSessionId, isStorableText, isTitle, isWorkspace,
  PAGE_ERROR_KINDS, parseMeta, versionBytes, visible,
} from '../src/model.js'
import { isOk, ok } from '../src/result.js'

const ID = 'abcdefgh234567ab'
const HASH = 'a'.repeat(64)
const TIME = '2027-01-01T10:00:00.000Z'
const version = (extra = {}) => ({ n: 1, bytes: 10, sha256: HASH, createdAt: TIME, by: 'agent', libraries: [], assets: [], ...extra })
const meta = (extra = {}) => ({ format: 1, id: ID, title: 'A page', kind: 'page', workspace: '/work', sessionId: 's-1', createdAt: TIME, updatedAt: TIME, versions: [version()], ...extra })
const stateOf = (value, id = ID) => parseMeta(typeof value === 'string' ? value : JSON.stringify(value), id).state
const image = (extra = {}) => ({ name: 'logo', type: 'png', bytes: 5, sha256: HASH, ...extra })

test('a whole meta.json is read back as it was written', () => {
  const full = meta({ kind: 'report', versions: [version({ assets: [image()], libraries: [{ name: 'chart.js', version: '4.5.0' }] }), version({ n: 2, by: 'user', restoredFrom: 1 })] })
  assert.deepEqual(parseMeta(formatMeta(full), ID), { state: 'ok', meta: full })
  assert.equal(versionBytes(full.versions[0]), 15)
  assert.equal(artifactBytes(full), 25)
})

test('a higher format is newer and not damaged, whatever else it holds', () => {
  for (const value of [{ ...meta(), format: 2 }, { format: 2 }, { format: 99, id: 7, versions: 'x' }]) assert.equal(stateOf(value), 'newer')
})

test('every wrong shape is damaged', () => {
  const without = (key) => Object.fromEntries(Object.entries(meta()).filter(([name]) => name !== key))
  const wrong = [
    '', 'null', '[]', '"x"', '{', '1', { format: 0 }, { format: '2' }, { format: 1.5 }, { format: -1 }, { format: null },
    ...Object.keys(meta()).map(without),
    meta({ extra: 1 }), meta({ title: '' }), meta({ title: 'a\nb' }), meta({ kind: 'deck' }), meta({ workspace: 'work' }), meta({ sessionId: '' }),
    meta({ createdAt: 'today' }), meta({ updatedAt: '2027-13-01T10:00:00.000Z' }), meta({ versions: [] }), meta({ versions: {} }),
    meta({ versions: [version({ n: 2 })] }), meta({ versions: [version(), version()] }), meta({ versions: Array.from({ length: 201 }, (_, i) => version({ n: i + 1 })) }),
    ...[{ bytes: -1 }, { bytes: 1.5 }, { bytes: '9' }, { sha256: 'x' }, { by: 'root' }, { createdAt: 1 }, { extra: 1 }, { restoredFrom: 1 }, { restoredFrom: 0 }, { restoredFrom: null }, { libraries: null }, { assets: [image({ name: '../x' })] },
      { assets: [image({ type: 'svg' })] }, { assets: [image(), image()] }, { assets: Array.from({ length: 21 }, (_, i) => image({ name: `i${i}` })) }, { libraries: [{ name: 'a' }] },
    ].map((extra) => meta({ versions: [version(extra)] })),
    JSON.stringify(meta()).replace('{', '{"__proto__": {},'),
  ]
  for (const value of wrong) {
    assert.equal(stateOf(value), 'damaged', JSON.stringify(value).slice(0, 200))
    if (typeof value === 'object') assert.throws(() => formatMeta(value), TypeError)
  }
  assert.equal(stateOf(meta(), 'zzzzzzzzzzzzzzzz'), 'damaged')
  assert.equal(stateOf(meta({ versions: Array.from({ length: 200 }, (_, i) => version({ n: i + 1 })) })), 'ok')
})

test('ids are 16 characters of one small alphabet', () => {
  assert.ok(isArtifactId(ID))
  for (const value of ['', '.', '..', '../x', 'abcdefgh234567a', `${ID}a`, `${ID}\n`, 'ABCDEFGH234567AB', 'abcdefgh234567a1', '__proto__', 'constructor', 'a/cdefgh234567ab', 1, null, undefined, [ID], { toString: () => ID }]) assert.equal(isArtifactId(value), false, String(value))
})

test('a title has 1 to 120 characters in one line and none that is hidden', () => {
  for (const value of ['a', 'x'.repeat(120), '😀'.repeat(120), 'Relatório de ações', '<b>&"']) assert.ok(isTitle(value), value)
  for (const value of ['', 'x'.repeat(121), '😀'.repeat(121), 'a\nb', 'a\rb', 'a\tb', 'a\0', 'a\x7f', 'a\x85b', 'a\u2028b', 'a\u202eb', 'a\u2066b', 'a\u200fb', '\ud800', 5, null, undefined, ['a']]) assert.equal(isTitle(value), false, JSON.stringify(value))
})

test('SA-3: a title that comes in has no format character, but a stored one is still read', () => {
  for (const value of ['a', 'x'.repeat(120), '😀'.repeat(120), 'Relatório', '<b>&"']) assert.ok(isNewTitle(value), value)
  for (const value of ['a\u200bb', '\u200b', 'a\u00adb', '\ufeffa', 'a\u{e0041}', 'a\u2060b', '👩\u200d💻', 'a\u202eb', 'a\nb', '', 5]) assert.equal(isNewTitle(value), false, JSON.stringify(value))
  for (const title of ['a\u200bb', '👩\u200d💻']) assert.equal(parseMeta(formatMeta(meta({ title })), ID).meta.title, title)
})

test('text with a NUL character or half a surrogate pair is not stored', () => {
  for (const value of ['', 'a\r\nb\t\u202e\ufeff', '😀']) assert.ok(isStorableText(value))
  for (const value of ['a\0b', '\ud83d', '\ude00\ud83d', 1, null, undefined]) assert.equal(isStorableText(value), false)
})

test('workspaces, Session ids, image names and libraries', () => {
  for (const value of ['/', '/work/a b']) assert.ok(isWorkspace(value))
  for (const value of ['', 'work', './x', '/a\0', `/${'x'.repeat(5000)}`, null]) assert.equal(isWorkspace(value), false)
  for (const value of ['', 'a\nb', 'x'.repeat(201), 3]) assert.equal(isSessionId(value), false)
  for (const value of ['a', '0-a', 'x'.repeat(40)]) assert.ok(isImageName(value))
  for (const value of ['', '-a', 'A', 'a.png', '../a', 'a/b', 'x'.repeat(41), null]) assert.equal(isImageName(value), false)
  assert.ok(isLibraryList([{ name: 'chart.js', version: '4.5.0' }]))
  for (const value of [null, {}, ['x'], [{ name: 'a', version: 1 }], [{ name: 'a\nb', version: '1' }], [{ name: 'a', version: '1' }, { name: 'a', version: '2' }]]) assert.equal(isLibraryList(value), false)
})

test('two versions are the same when page, images and libraries are', () => {
  const images = [image(), image({ name: 'b' })]
  assert.ok(isSameContent(version({ assets: images }), version({ n: 2, by: 'user', createdAt: 'later', assets: images.toReversed() })))
  for (const other of [{ bytes: 11 }, { sha256: 'b'.repeat(64) }, { assets: [image()] }, { libraries: [{ name: 'a', version: '1' }] }]) assert.equal(isSameContent(version(), version(other)), false)
})

test('page errors and reports have a closed shape', () => {
  assert.ok(isPageError({ kind: 'error', text: 'x', count: 1 }))
  assert.deepEqual(PAGE_ERROR_KINDS, ['error', 'rejection', 'console', 'blocked'])
  for (const value of [{ kind: 'other', text: 'x', count: 1 }, { kind: 'error', text: 'é'.repeat(1025), count: 1 }, { kind: 'error', text: 'x', count: 1000 }, { kind: 'error', text: 'x', count: 1, more: 1 }, null]) assert.equal(isPageError(value), false)
  const report = { title: 'T', target: 'app', steps: [{ text: 'open', result: 'not-run' }] }
  assert.ok(isReport(report) && isReport({ ...report, consoleErrors: ['x'], pictures: [{ name: 'start', path: 'a.png' }], model: 'm' }))
  for (const extra of [{ steps: [{ text: 'open', result: 'ok' }] }, { pictures: [{ name: '../x', path: 'a' }] }, { pictures: ['start'] }, { versions: {} }, { more: 1 }]) assert.equal(isReport({ ...report, ...extra }), false)
})

test('foreign text in a message is short and has nothing hidden', () => {
  assert.equal(visible('a\nb\u202e\ud800c', 10), 'a?b??c')
  assert.equal(visible('😀'.repeat(20), 10), `${'😀'.repeat(10)}…`)
  assert.equal(visible(undefined, 10), 'undefined')
})

test('every code of the specification exists and has a message', () => {
  const named = [['store-and-tool.md', '## 6. Error codes'], ['browser-testing.md', '## 11. Error codes']].flatMap(([file, heading]) => {
    const table = readFileSync(new URL(`../../../docs/artifacts/specs/${file}`, import.meta.url), 'utf8').split(heading)[1].split('\n## ')[0]
    return [...table.matchAll(/^\| ([^|]+) \|/gm)].flatMap(([, cell]) => [...cell.matchAll(/`([a-z-]+)`/g)].map(([, code]) => code))
  })
  assert.deepEqual([...CODES].sort(), named.sort())
  for (const code of CODES) {
    const result = failure(code, { field: 'html', latest: 3, index: 1, count: 2, first: 1, second: 2, size: 9, limit: 8, fix: 'x', name: 'a', why: 'b' })
    assert.deepEqual(Object.keys(result), ['ok', 'code', 'message'])
    assert.equal(result.code, code)
    assert.ok(!/undefined/.test(result.message), result.message)
    assert.equal(isOk(result), false)
  }
  assert.throws(() => failure('no-such-code'), TypeError)
  assert.deepEqual(ok({ id: 'x', ok: false }), { id: 'x', ok: true })
  assert.ok(isOk(ok()))
})
