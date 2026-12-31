import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSeam } from '../src/store-fs.js'
import { createStore } from '../src/store.js'
import { normalizeConfig } from '../src/config.js'
import { FLAGS } from '../src/reader.js'
import './helpers/umask.js'

// transcript-reader.md criterion 3, 7 and the reader-scan table: counts, the
// oversize path, bad JSON, blank lines, CRLF, BOM, a torn tail, duplicate
// uuids, deep arrays, abort/time budget and `readLine` staleness.

const id = (hex) => `${hex.repeat(8)}-${hex.repeat(4)}-${hex.repeat(4)}-${hex.repeat(4)}-${hex.repeat(12)}`
const ID = id('a')

function makeStore(storeDir, rawConfig = {}) {
  const seam = createSeam({ store: storeDir, userClaude: join(storeDir, '..', 'uc') })
  const { config } = normalizeConfig(rawConfig)
  return { seam, store: createStore({ seam, config }) }
}

function writeFile(storeDir, folderKey, transcriptId, text) {
  const folder = join(storeDir, folderKey)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, `${transcriptId}.jsonl`), text, 'utf8')
  return { folderKey, transcriptId }
}

function jsonl(storeDir, folderKey, transcriptId, lines) {
  writeFile(storeDir, folderKey, transcriptId, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
}

function user(parent, text, over = {}) {
  return { type: 'user', uuid: ID, parentUuid: parent ?? null, isMeta: false, isSidechain: false, isCompactSummary: false, timestamp: '2026-01-01T00:00:00.000Z', cwd: '/Users/example/work/demo', message: { role: 'user', content: text }, ...over }
}

test('counts: blank, bad, oversize, torn-tail and linesRead', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scan-counts-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const ref = { folderKey: 'f', transcriptId: ID }
    // A good line, a blank line, a bad JSON line, a non-object, then a torn tail.
    writeFile(storeDir, 'f', ID,
      `${JSON.stringify(user(null, 'hi'))}\n` +
      '\n' +
      '{not json}\n' +
      '[1,2,3]\n' +
      `${JSON.stringify(user(null, 'torn'))}`)
    const { store } = makeStore(storeDir)
    const result = await store.scan(ref, {})
    assert.equal(result.ok, true)
    const t = result.value
    assert.equal(t.counts.linesRead, 4) // the four complete lines (the torn line is a skip)
    assert.equal(t.counts.skipped.get('blank'), 1)
    assert.equal(t.counts.skipped.get('bad'), 2)
    assert.equal(t.counts.skipped.get('torn-tail'), 1)
    assert.equal(t.nodes.length, 1) // the one good user line; the torn line is not parsed
    assert.equal(t.resume.offset < t.size, true) // torn tail starts before the end
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an oversize line is skipped without retaining its body', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scan-oversize-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const ref = { folderKey: 'f', transcriptId: ID }
    const line = 'x'.repeat(20 * 1024 * 1024)
    writeFile(storeDir, 'f', ID, `${line}\n${JSON.stringify(user(null, 'ok'))}\n`)
    const { store } = makeStore(storeDir, { 'limits.lineCapBytes': 1024 * 1024, 'limits.readChunkBytes': 256 * 1024 })

    globalThis.gc?.()
    const before = process.memoryUsage().heapUsed
    const result = await store.scan(ref, {})
    const after = process.memoryUsage().heapUsed
    assert.equal(result.ok, true)
    const t = result.value
    const oversize = t.nodes.find((n) => n.type === 'oversize')
    assert.ok(oversize, 'expected an oversize node')
    assert.equal(oversize.uuid, null)
    assert.equal(oversize.length, 20 * 1024 * 1024)
    assert.equal(oversize.flags, FLAGS.OVERSIZE)
    assert.equal(t.counts.skipped.get('oversize'), 1)
    assert.equal(t.nodes.length, 2) // oversize node + the good line
    // The 20 MiB line body is discarded: heap growth stays far below the line size.
    assert.ok(after - before < 8 * 1024 * 1024, `heap grew ${after - before} bytes, expected bounded`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CRLF line endings are stripped', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scan-crlf-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const ref = { folderKey: 'f', transcriptId: ID }
    writeFile(storeDir, 'f', ID, JSON.stringify(user(null, 'crlf')) + '\r\n')
    const { store } = makeStore(storeDir)
    const result = await store.scan(ref, {})
    assert.equal(result.ok, true)
    assert.equal(result.value.nodes.length, 1)
    assert.equal(result.value.nodes[0].type, 'user')
    const read = await store.readLine(ref, result.value.nodes[0])
    assert.equal(read.ok, true)
    assert.equal(read.value.message.content, 'crlf')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a leading UTF-8 BOM is stripped from the first line', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scan-bom-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const ref = { folderKey: 'f', transcriptId: ID }
    writeFile(storeDir, 'f', ID, '\uFEFF' + JSON.stringify(user(null, 'bom')) + '\n')
    const { store } = makeStore(storeDir)
    const result = await store.scan(ref, {})
    assert.equal(result.ok, true)
    assert.equal(result.value.nodes.length, 1)
    const read = await store.readLine(ref, result.value.nodes[0])
    assert.equal(read.ok, true)
    assert.equal(read.value.message.content, 'bom')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a duplicate uuid keeps the later index', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scan-dup-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const ref = { folderKey: 'f', transcriptId: ID }
    const a = user(null, 'first')
    const b = user(null, 'second')
    jsonl(storeDir, 'f', ID, [a, b])
    const { store } = makeStore(storeDir)
    const result = await store.scan(ref, {})
    assert.equal(result.ok, true)
    assert.equal(result.value.counts.skipped.get('dup-uuid'), 1)
    assert.equal(result.value.byUuid.get(ID), 1) // later node wins
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a 100k-deep array line is handled without a crash', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scan-deep-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const ref = { folderKey: 'f', transcriptId: ID }
    // A flat 100k-element array (valid JSON, unknown value -> bad) and a
    // 100k-deep nesting that overflows JSON.parse (caught as bad).
    const flat = `[${Array.from({ length: 100000 }, () => '0').join(',')}]`
    const deep = '['.repeat(100000) + ']'.repeat(100000)
    writeFile(storeDir, 'f', ID, `${flat}\n${deep}\n${JSON.stringify(user(null, 'ok'))}\n`)
    const { store } = makeStore(storeDir)
    const result = await store.scan(ref, {})
    assert.equal(result.ok, true)
    assert.equal(result.value.counts.skipped.get('bad'), 2)
    assert.equal(result.value.nodes.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an aborted scan returns aborted', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scan-abort-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const ref = { folderKey: 'f', transcriptId: ID }
    jsonl(storeDir, 'f', ID, [user(null, 'x')])
    const { store } = makeStore(storeDir)
    const controller = new AbortController()
    controller.abort()
    const result = await store.scan(ref, { signal: controller.signal })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'aborted')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a scan over the time budget returns scan-timeout with no partial index', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scan-timeout-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const ref = { folderKey: 'f', transcriptId: ID }
    jsonl(storeDir, 'f', ID, [user(null, 'x')])
    const seam = createSeam({ store: storeDir, userClaude: join(root, 'uc') })
    const { config } = normalizeConfig({ 'limits.scanTimeMs': 1 })
    let calls = 0
    const store = createStore({ seam, config, now: () => (calls++ === 0 ? 0 : 1000000) })
    const result = await store.scan(ref, {})
    assert.equal(result.ok, false)
    assert.equal(result.code, 'scan-timeout')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('readLine returns stale-index when the file changed under the index', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scan-stale-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const ref = { folderKey: 'f', transcriptId: ID }
    jsonl(storeDir, 'f', ID, [user(null, 'before')])
    const { store } = makeStore(storeDir)
    const scan = await store.scan(ref, {})
    const node = scan.value.nodes[0]
    assert.equal(node.uuid, ID)
    // Rewrite the same offset with a different uuid: the check must fail.
    jsonl(storeDir, 'f', ID, [{ ...user(null, 'after'), uuid: id('b') }])
    const read = await store.readLine(ref, node)
    assert.equal(read.ok, false)
    assert.equal(read.code, 'stale-index')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('readLine returns stale-index for an out-of-range or over-cap node', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scan-stale2-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const ref = { folderKey: 'f', transcriptId: ID }
    jsonl(storeDir, 'f', ID, [user(null, 'x')])
    const { store } = makeStore(storeDir, { 'limits.lineCapBytes': 1024 })
    assert.equal((await store.readLine(ref, { offset: 999999, length: 5, uuid: null })).code, 'stale-index')
    assert.equal((await store.readLine(ref, { offset: 0, length: 9999, uuid: null })).code, 'stale-index')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
