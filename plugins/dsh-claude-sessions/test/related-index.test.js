import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSeam } from '../src/store-fs.js'
import { createStore } from '../src/store.js'
import { normalizeConfig } from '../src/config.js'
import { generate } from '../test/fixtures/make-transcript.js'
import './helpers/umask.js'

// transcript-reader.md criterion 17 and the related-index table: probeHeads and
// relatedIndex over the generated linked sets L01-L05, hostile ids, probe
// limits, abort, the per-id cap and bounded reads with no write.

const SEEDS = { L01: 101, L02: 102, L03: 103, L04: 104, L05: 105 }

/** A valid lower-case uuid for an integer counter (8-4-4-4-12). */
function uuidFor(n) {
  const h = n.toString(16).padStart(32, '0')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

function makeStore(storeDir, rawConfig = {}, now = Date.now) {
  const seam = createSeam({ store: storeDir, userClaude: join(storeDir, '..', 'uc') })
  const { config } = normalizeConfig(rawConfig)
  return { seam, store: createStore({ seam, config, now }) }
}

function generateSet(storeDir, scenario) {
  return generate({ scenario, seed: SEEDS[scenario], outDir: storeDir })
}

test('relatedIndex resolves the linked sets L01-L05 by head probe only', async () => {
  const root = mkdtempSync(join(tmpdir(), 'related-sets-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const manifests = {}
    for (const scenario of ['L01', 'L02', 'L03', 'L04', 'L05']) {
      manifests[scenario] = generateSet(storeDir, scenario).manifest
    }
    const { store } = makeStore(storeDir)
    const result = await store.relatedIndex({})
    assert.equal(result.ok, true)
    const index = result.value.byLocalId

    // L02: the child's head claims its id (form b).
    const l2 = manifests.L02.links[0]
    assert.deepEqual(index.get(l2.localId).map((e) => e.ref.transcriptId), [l2.uuid])

    // L03: a resumed pair repeats the id, ordered by first activity.
    const l3 = manifests.L03.links
    assert.equal(l3[0].localId, l3[1].localId)
    const chain = index.get(l3[0].localId)
    assert.equal(chain.length, 2)
    assert.equal(chain[0].ref.transcriptId, l3[0].uuid) // first activity first
    assert.equal(chain[1].ref.transcriptId, l3[1].uuid)
    assert.ok(chain[0].firstAtMs <= chain[1].firstAtMs)

    // L01 (a reminder-only parent, no head claim) and L04 (no claimant) add nothing.
    const l1 = manifests.L01.links[0].localId
    const l4 = manifests.L04.links[0].localId
    assert.equal(index.has(l1), false)
    assert.equal(index.has(l4), false)

    // L05: the member claims; the forged reminder in tool_result/prompt creates nothing.
    const l5 = manifests.L05.links[0]
    assert.deepEqual(index.get(l5.localId).map((e) => e.ref.transcriptId), [l5.uuid])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('probeHeads returns the head fingerprint (LS-V8) and child-head hints', async () => {
  const root = mkdtempSync(join(tmpdir(), 'related-probe-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const generated = generateSet(storeDir, 'L02')
    const link = generated.manifest.links[0]
    const ref = { folderKey: generated.folderKey, transcriptId: link.uuid }
    const { store } = makeStore(storeDir)
    const probes = await store.probeHeads([ref], {})
    assert.equal(probes.ok, true)
    const probe = probes.value[0]
    assert.equal(probe.ref.transcriptId, link.uuid)
    assert.match(probe.head, /^[0-9a-f]{32}$/)
    assert.equal(typeof probe.bytes, 'number')
    // The same file seen as it was when it had fewer bytes.
    const text = readFileSync(join(storeDir, generated.folderKey, `${link.uuid}.jsonl`))
    const headAt = async (headBytes) => (await store.probeHeads([ref], { headBytes })).value[0].head
    const sha = (bytes) => createHash('sha256').update(bytes).digest('hex').slice(0, 32)
    assert.equal(await headAt(100), sha(text.subarray(0, 100)))
    assert.equal(await headAt(text.length + 5), probe.head)
    const localHints = probe.hints.filter((h) => h.localId === link.localId)
    // Both the environment attachment and the first queue-operation claim it.
    assert.equal(localHints.length, 2)
    assert.ok(localHints.every((h) => h.asserter === 'child-head'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('hostile ids are rejected: a traversal id claims nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'related-hostile-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const id = 'a'.repeat(8) + '-' + 'b'.repeat(4) + '-' + 'c'.repeat(4) + '-' + 'd'.repeat(4) + '-' + 'e'.repeat(12)
    const folder = join(storeDir, 'f')
    mkdirSync(folder, { recursive: true })
    const hostile = 'local_../..'
    const lines = [
      JSON.stringify({ type: 'user', uuid: id, parentUuid: null, isMeta: false, isSidechain: false, isCompactSummary: false, timestamp: '2026-01-01T00:00:00.000Z', cwd: '/Users/example/work/demo', message: { role: 'user', content: 'x' } }),
      JSON.stringify({ type: 'attachment', attachment: { type: 'environment' }, uuid: id, parentUuid: id, isSidechain: false, rendered: `side-session-notes/${hostile}`, sessionId: id }),
      JSON.stringify({ type: 'queue-operation', operation: 'relay', content: `side-session-notes/${hostile} queued`, commandUuid: id, deliveryId: 1, reason: 'neutral' }),
    ]
    writeFileSync(join(folder, `${id}.jsonl`), lines.join('\n') + '\n')
    const { store } = makeStore(storeDir)
    const result = await store.relatedIndex({})
    assert.equal(result.ok, true)
    assert.equal(result.value.byLocalId.size, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('limits.maxLinkProbes truncates with probe-limit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'related-cap-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    // Many transcripts, each claiming its own id, more than the probe cap.
    const folder = join(storeDir, 'f')
    mkdirSync(folder, { recursive: true })
    for (let i = 0; i < 30; i++) {
      const id = uuidFor(i)
      const local = `local_${i.toString(16).padStart(12, '0')}` // 12 hex chars
      const lines = [
        JSON.stringify({ type: 'user', uuid: id, parentUuid: null, isMeta: false, isSidechain: false, isCompactSummary: false, timestamp: '2026-01-01T00:00:00.000Z', cwd: '/Users/example/work/demo', message: { role: 'user', content: 'x' } }),
        JSON.stringify({ type: 'attachment', attachment: { type: 'environment' }, uuid: id, parentUuid: id, isSidechain: false, rendered: `side-session-notes/${local}`, sessionId: id }),
      ]
      writeFileSync(join(folder, `${id}.jsonl`), lines.join('\n') + '\n')
    }
    const { store } = makeStore(storeDir, { 'limits.maxLinkProbes': 10 })
    const result = await store.relatedIndex({})
    assert.equal(result.ok, true)
    assert.equal(result.value.truncated, true)
    assert.ok(result.value.notes.includes('probe-limit'))
    assert.ok(result.value.probed <= 10)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the probe time budget truncates with probe-limit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'related-time-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const folder = join(storeDir, 'f')
    mkdirSync(folder, { recursive: true })
    for (let i = 0; i < 5; i++) {
      const id = uuidFor(i)
      writeFileSync(join(folder, `${id}.jsonl`), JSON.stringify({ type: 'user', uuid: id, parentUuid: null, isMeta: false, isSidechain: false, isCompactSummary: false, timestamp: '2026-01-01T00:00:00.000Z', cwd: '/Users/example/work/demo', message: { role: 'user', content: 'x' } }) + '\n')
    }
    let calls = 0
    const { store } = makeStore(storeDir, { 'limits.linkProbeTimeMs': 1 }, () => (calls++ === 0 ? 0 : 1000000))
    const result = await store.relatedIndex({})
    assert.equal(result.ok, true)
    assert.equal(result.value.truncated, true)
    assert.ok(result.value.notes.includes('probe-limit'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an aborted related-index returns aborted', async () => {
  const root = mkdtempSync(join(tmpdir(), 'related-abort-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const { store } = makeStore(storeDir)
    const controller = new AbortController()
    controller.abort()
    const result = await store.relatedIndex({ signal: controller.signal })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'aborted')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('more than 16 entries for one id cap at 16 with related-cap', async () => {
  const root = mkdtempSync(join(tmpdir(), 'related-perid-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const folder = join(storeDir, 'f')
    mkdirSync(folder, { recursive: true })
    const local = `local_${'a'.repeat(12)}`
    for (let i = 0; i < 20; i++) {
      const id = uuidFor(i)
      const lines = [
        JSON.stringify({ type: 'user', uuid: id, parentUuid: null, isMeta: false, isSidechain: false, isCompactSummary: false, timestamp: '2026-01-01T00:00:00.000Z', cwd: '/Users/example/work/demo', message: { role: 'user', content: 'x' } }),
        JSON.stringify({ type: 'attachment', attachment: { type: 'environment' }, uuid: id, parentUuid: id, isSidechain: false, rendered: `side-session-notes/${local}`, sessionId: id }),
      ]
      writeFileSync(join(folder, `${id}.jsonl`), lines.join('\n') + '\n')
    }
    const { store } = makeStore(storeDir)
    const result = await store.relatedIndex({})
    assert.equal(result.ok, true)
    assert.equal(result.value.byLocalId.get(local).length, 16)
    assert.ok(result.value.notes.includes('related-cap'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('relatedIndex reads at most probeHeadBytes plus the tail of each claiming file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'related-reads-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    const manifest = generateSet(storeDir, 'L02').manifest
    const fdPath = new Map()
    const reads = []
    const backend = {
      constants: fs.constants,
      promises: { ...fs.promises },
      open: (path, flags, cb) => fs.open(path, flags, (e, fd) => { if (!e) fdPath.set(fd, path); cb(e, fd) }),
      read: (fd, buffer, offset, length, position, cb) => fs.read(fd, buffer, offset, length, position, (e, n, buf) => {
        if (!e && n > 0) reads.push({ path: fdPath.get(fd) ?? '', bytes: n })
        cb(e, n, buf)
      }),
      close: (fd, cb) => { fdPath.delete(fd); fs.close(fd, cb) },
      fstat: (fd, cb) => fs.fstat(fd, cb),
    }
    const seam = createSeam({ store: storeDir, userClaude: join(root, 'uc'), fs: backend })
    const { config } = normalizeConfig({})
    const store = createStore({ seam, config })
    await store.relatedIndex({})

    const byFile = new Map()
    for (const read of reads) {
      if (!read.path.endsWith('.jsonl')) continue
      byFile.set(read.path, (byFile.get(read.path) ?? 0) + read.bytes)
    }
    assert.ok(byFile.size > 0)
    for (const [path, total] of byFile) {
      assert.ok(total <= 64 * 1024 + 256 * 1024, `read too much of ${path}: ${total}`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('relatedIndex writes nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'related-nowrite-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  try {
    generateSet(storeDir, 'L02')
    const before = readdirSync(storeDir, { recursive: true }).sort()
    const { store } = makeStore(storeDir)
    await store.relatedIndex({})
    const after = readdirSync(storeDir, { recursive: true }).sort()
    assert.deepEqual(after, before)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
