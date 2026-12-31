import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSeam } from '../src/store-fs.js'
import { createStore } from '../src/store.js'
import { normalizeConfig } from '../src/config.js'
import './helpers/umask.js'

// AC-04: every cap holds with a typed code and bounded memory on hostile input
// (line, file, node count, distinct type keys, scan time) and hostile shapes
// (`__proto__`, giant uuids, deep JSON, binary garbage) never throw or leak.

const id = (hex) => `${hex.repeat(8)}-${hex.repeat(4)}-${hex.repeat(4)}-${hex.repeat(4)}-${hex.repeat(12)}`
const ID = id('a')

function makeStore(storeDir, rawConfig = {}) {
  const seam = createSeam({ store: storeDir, userClaude: join(storeDir, '..', 'uc') })
  const { config } = normalizeConfig(rawConfig)
  return createStore({ seam, config })
}

function writeFile(storeDir, transcriptId, text) {
  const folder = join(storeDir, 'f')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, `${transcriptId}.jsonl`), text, 'utf8')
  return { folderKey: 'f', transcriptId }
}

const ref = { folderKey: 'f', transcriptId: ID }

test('a line of cap+1 bytes is an oversize node and a typed count', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hostile-line-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    writeFile(storeDir, ID, 'x'.repeat(257) + '\n')
    const store = makeStore(storeDir, { 'limits.lineCapBytes': 256 })
    const result = await store.scan(ref, {})
    assert.equal(result.ok, true)
    assert.equal(result.value.counts.skipped.get('oversize'), 1)
    assert.equal(result.value.nodes[0].type, 'oversize')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a line without newline over the cap is oversize and torn', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hostile-torn-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    writeFile(storeDir, ID, 'x'.repeat(1000)) // no newline
    const store = makeStore(storeDir, { 'limits.lineCapBytes': 256 })
    const result = await store.scan(ref, {})
    assert.equal(result.ok, true)
    // The single line is oversize but never completed (no newline), so it is
    // counted only as a torn tail.
    assert.equal(result.value.counts.skipped.has('oversize'), false)
    assert.equal(result.value.counts.skipped.get('torn-tail'), 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a file over the cap gives file-too-large', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hostile-file-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    writeFile(storeDir, ID, 'x'.repeat(200) + '\n')
    const store = makeStore(storeDir, { 'limits.fileCapBytes': 100 })
    const result = await store.scan(ref, {})
    assert.equal(result.ok, false)
    assert.equal(result.code, 'file-too-large')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('too many nodes gives too-many-nodes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hostile-nodes-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const lines = []
    for (let i = 0; i < 5; i++) lines.push(JSON.stringify({ type: 'user', uuid: id(String(i)), parentUuid: null, isMeta: false, isSidechain: false, isCompactSummary: false, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'x' } }))
    writeFile(storeDir, ID, lines.join('\n') + '\n')
    const store = makeStore(storeDir, { 'limits.maxNodes': 2 })
    const result = await store.scan(ref, {})
    assert.equal(result.ok, false)
    assert.equal(result.code, 'too-many-nodes')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('100k distinct type values never grow the skip map past the cap', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hostile-types-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const lines = []
    for (let i = 0; i < 100000; i++) lines.push(JSON.stringify({ type: `future-${i}`, payload: i }))
    writeFile(storeDir, ID, lines.join('\n') + '\n')
    const store = makeStore(storeDir)
    const result = await store.scan(ref, {})
    assert.equal(result.ok, true)
    assert.equal(result.value.nodes.length, 0)
    assert.ok(result.value.counts.skipped.size <= 65, `skip map grew to ${result.value.counts.skipped.size}`)
    assert.equal(result.value.counts.skipped.get('other'), 100000 - 64)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('type "__proto__" cannot pollute an object', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hostile-proto-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    writeFile(storeDir, ID, JSON.stringify({ type: '__proto__', polluted: 'yes' }) + '\n')
    const store = makeStore(storeDir)
    const result = await store.scan(ref, {})
    assert.equal(result.ok, true)
    assert.equal(result.value.nodes.length, 0)
    assert.equal(({}).polluted, undefined, 'Object.prototype must stay clean')
    assert.equal(result.value.counts.skipped.get('other'), 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a giant uuid is treated as absent and counted bad-id', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hostile-uuid-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const giant = 'a'.repeat(1024 * 1024)
    writeFile(storeDir, ID, JSON.stringify({ type: 'user', uuid: giant, parentUuid: giant, isMeta: false, isSidechain: false, isCompactSummary: false, message: { role: 'user', content: 'x' } }) + '\n')
    const store = makeStore(storeDir)
    const result = await store.scan(ref, {})
    assert.equal(result.ok, true)
    assert.equal(result.value.nodes[0].uuid, null)
    assert.equal(result.value.counts.skipped.get('bad-id'), 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('deep JSON, an empty file, only newlines and binary garbage never throw', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hostile-misc-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const store = makeStore(storeDir)
    const cases = [
      ['deep', '['.repeat(20000) + ']'.repeat(20000) + '\n'],
      ['empty', ''],
      ['newlines', '\n\n\n'],
      ['binary', Buffer.from([0x00, 0xff, 0xfe, 0x0a, 0x01, 0x02, 0x0a, 0x80, 0xc0])],
    ]
    for (const [label, content] of cases) {
      const transcriptId = id(label === 'deep' ? 'a' : label === 'empty' ? 'b' : label === 'newlines' ? 'c' : 'd')
      writeFile(storeDir, transcriptId, content)
      const result = await store.scan({ folderKey: 'f', transcriptId }, {})
      assert.equal(result.ok, true, `${label} should scan cleanly`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('abort mid-scan returns aborted', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hostile-abort-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const lines = []
    for (let i = 0; i < 500; i++) lines.push(JSON.stringify({ type: 'user', uuid: id('a'), parentUuid: null, isMeta: false, isSidechain: false, isCompactSummary: false, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: `x${i}` } }))
    writeFile(storeDir, ID, lines.join('\n') + '\n')

    const controller = new AbortController()
    const baseSeam = createSeam({ store: storeDir, userClaude: join(root, 'uc') })
    const seam = {
      ...baseSeam,
      read: async (fd, buffer, offset, length, position) => {
        controller.abort()
        return baseSeam.read(fd, buffer, offset, length, position)
      },
    }
    const { config } = normalizeConfig({ 'limits.readChunkBytes': 64 })
    const store = createStore({ seam, config })
    const result = await store.scan(ref, { signal: controller.signal })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'aborted')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
