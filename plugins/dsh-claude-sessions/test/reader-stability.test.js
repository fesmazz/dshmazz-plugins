import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSeam } from '../src/store-fs.js'
import { createStore } from '../src/store.js'
import { normalizeConfig } from '../src/config.js'
import './helpers/umask.js'

// AC-03 and the reader-stability table: a file that grows, shrinks or is
// replaced during the scan yields `stable: false` and at most the initial size
// is read; a resumed scan equals a full scan of the grown file; a shrunk,
// replaced head or misaligned resume forces a full scan with a `rescan:*` note.

const id = (hex) => `${hex.repeat(8)}-${hex.repeat(4)}-${hex.repeat(4)}-${hex.repeat(4)}-${hex.repeat(12)}`
const ID = id('a')

function line(hex, parent, text) {
  return { type: 'user', uuid: id(hex), parentUuid: parent ?? null, isMeta: false, isSidechain: false, isCompactSummary: false, timestamp: '2026-01-01T00:00:00.000Z', cwd: '/Users/example/work/demo', message: { role: 'user', content: text } }
}

function makeRealStore(storeDir) {
  const seam = createSeam({ store: storeDir, userClaude: join(storeDir, '..', 'uc') })
  const { config } = normalizeConfig({})
  return createStore({ seam, config })
}

function writeFile(storeDir, transcriptId, text) {
  const folder = join(storeDir, 'f')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, `${transcriptId}.jsonl`), text, 'utf8')
  return { folderKey: 'f', transcriptId }
}

function jsonlText(lines) {
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
}

// ---------------------------------------------------------------------------
// Mid-scan mutation via a stream stub (a seam over a mutable Buffer).
// ---------------------------------------------------------------------------

function makeMutableSeam(content) {
  let buffer = Buffer.from(content)
  let mtimeMs = 1000
  let dev = 1
  let ino = 1
  let fdCounter = 1
  let bytesRead = 0
  let hook = null

  const statLike = () => ({ size: buffer.length, mtimeMs, dev, ino, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false })

  const seam = {
    setContent(next, { replace = false } = {}) {
      buffer = Buffer.from(next)
      mtimeMs += 1
      if (replace) ino += 1
    },
    setHook(fn) { hook = fn },
    get bytesRead() { return bytesRead },
    open: async () => {
      const fd = fdCounter++
      return { ok: true, value: { fd, stat: statLike(), warnings: [] } }
    },
    read: async (fd, target, offset, length, position) => {
      const src = buffer
      const start = position ?? offset
      const n = Math.min(length, Math.max(0, src.length - start))
      src.copy(target, offset, start, start + n)
      bytesRead += n
      if (hook) await hook(n)
      return { ok: true, value: { bytesRead: n, buffer: target } }
    },
    close: async () => ({ ok: true, value: null }),
    fstat: async () => ({ ok: true, value: statLike() }),
    stat: async () => ({ ok: true, value: statLike() }),
    lstat: async () => ({ ok: true, value: statLike() }),
    readdir: async () => ({ ok: true, value: [] }),
    realpath: async () => ({ ok: true, value: '/fake' }),
    registerProject: async () => ({ ok: true, value: {} }),
    candidate: { stat: async () => ({ ok: true, value: {} }), lstat: async () => ({ ok: true, value: {} }), realpath: async () => ({ ok: true, value: '/fake' }) },
  }
  return seam
}

const ref = { folderKey: 'f', transcriptId: ID }

test('a file that grows during the scan yields stable: false and reads at most size0', async () => {
  const initial = jsonlText([line('a', null, 'one'), line('b', ID, 'two')])
  const size0 = Buffer.byteLength(initial)
  const seam = makeMutableSeam(initial)
  const { config } = normalizeConfig({})
  const store = createStore({ seam, config })
  // Grow once the first read has happened.
  seam.setHook(() => {
    seam.setContent(jsonlText([line('a', null, 'one'), line('b', ID, 'two'), line('c', id('b'), 'three')]))
    seam.setHook(null)
  })
  const result = await store.scan(ref, {})
  assert.equal(result.ok, true)
  assert.equal(result.value.stable, false)
  assert.ok(seam.bytesRead <= size0, `read ${seam.bytesRead} bytes, expected at most ${size0}`)
})

test('a file that shrinks during the scan yields stable: false', async () => {
  const seam = makeMutableSeam(jsonlText([line('a', null, 'one'), line('b', ID, 'two')]))
  const { config } = normalizeConfig({})
  const store = createStore({ seam, config })
  seam.setHook(() => {
    seam.setContent(jsonlText([line('a', null, 'one')]))
    seam.setHook(null)
  })
  const result = await store.scan(ref, {})
  assert.equal(result.ok, true)
  assert.equal(result.value.stable, false)
})

test('a file that is replaced during the scan yields stable: false', async () => {
  const seam = makeMutableSeam(jsonlText([line('a', null, 'one'), line('b', ID, 'two')]))
  const { config } = normalizeConfig({})
  const store = createStore({ seam, config })
  seam.setHook(() => {
    seam.setContent(jsonlText([line('a', null, 'one'), line('b', ID, 'two')]), { replace: true })
    seam.setHook(null)
  })
  const result = await store.scan(ref, {})
  assert.equal(result.ok, true)
  assert.equal(result.value.stable, false)
})

// ---------------------------------------------------------------------------
// Resume behaviour against a real store.
// ---------------------------------------------------------------------------

test('a resumed scan equals a full scan of the grown file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stab-resume-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    writeFile(storeDir, ID, jsonlText([line('a', null, 'one'), line('b', id('a'), 'two')]))
    const store = makeRealStore(storeDir)
    const first = await store.scan(ref, {})
    assert.equal(first.ok, true)
    assert.equal(first.value.nodes.length, 2)

    // Grow the file (append two lines; the head is unchanged).
    writeFile(storeDir, ID, jsonlText([line('a', null, 'one'), line('b', id('a'), 'two'), line('c', id('b'), 'three'), line('d', id('c'), 'four')]))
    const resumed = await store.scan(ref, { resume: first.value })
    const full = await store.scan(ref, {})
    assert.equal(resumed.ok, true)
    assert.equal(full.ok, true)
    assert.equal(resumed.value.nodes.length, full.value.nodes.length)
    assert.deepEqual(resumed.value.nodes.map((n) => [n.uuid, n.offset, n.length]), full.value.nodes.map((n) => [n.uuid, n.offset, n.length]))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a shrunk file forces a full scan with rescan:shrunk', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stab-shrunk-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    writeFile(storeDir, ID, jsonlText([line('a', null, 'one'), line('b', id('a'), 'two'), line('c', id('b'), 'three')]))
    const store = makeRealStore(storeDir)
    const first = await store.scan(ref, {})
    writeFile(storeDir, ID, jsonlText([line('a', null, 'one')]))
    const result = await store.scan(ref, { resume: first.value })
    assert.equal(result.ok, true)
    assert.ok(result.value.notes.includes('rescan:shrunk'))
    assert.equal(result.value.nodes.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a replaced head forces a full scan with rescan:head-changed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stab-head-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    writeFile(storeDir, ID, jsonlText([line('a', null, 'one'), line('b', id('a'), 'two')]))
    const store = makeRealStore(storeDir)
    const first = await store.scan(ref, {})
    // Rewrite the first line (different uuid): the head fingerprint changes.
    writeFile(storeDir, ID, jsonlText([line('z', null, 'one'), line('b', id('a'), 'two')]))
    const result = await store.scan(ref, { resume: first.value })
    assert.equal(result.ok, true)
    assert.ok(result.value.notes.includes('rescan:head-changed'))
    assert.equal(result.value.nodes.length, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a misaligned resume offset forces a full scan with rescan:misaligned', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stab-misalign-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    writeFile(storeDir, ID, jsonlText([line('a', null, 'one'), line('b', id('a'), 'two')]))
    const store = makeRealStore(storeDir)
    const first = await store.scan(ref, {})
    // Point the resume at a mid-line offset (byte at offset-1 is not a newline).
    const bogus = { ...first.value, resume: { offset: 3, size: first.value.size, mtimeMs: first.value.mtimeMs } }
    const result = await store.scan(ref, { resume: bogus })
    assert.equal(result.ok, true)
    assert.ok(result.value.notes.includes('rescan:misaligned'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a torn last line is a counted skip', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stab-torn-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    writeFile(storeDir, ID, jsonlText([line('a', null, 'one')]).slice(0, -1)) // drop the trailing newline
    const store = makeRealStore(storeDir)
    const result = await store.scan(ref, {})
    assert.equal(result.ok, true)
    assert.equal(result.value.counts.skipped.get('torn-tail'), 1)
    assert.equal(result.value.nodes.length, 0) // the torn line was never parsed
    assert.ok(result.value.resume.offset < result.value.size)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
