import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSeam } from '../src/store-fs.js'
import { createStore } from '../src/store.js'
import { normalizeConfig } from '../src/config.js'
import './helpers/umask.js'

// transcript-reader.md criterion 5, 10, 12 and the store-list table: head and
// tail probe, partial windows, title order, the candidate cap, a symlinked
// file skipped, bounded reads, `ambiguous-id` and the sync-window note.

// Built at run time (AC-34: no uuid-shaped literal in source).
const id = (hex) => `${hex.repeat(8)}-${hex.repeat(4)}-${hex.repeat(4)}-${hex.repeat(4)}-${hex.repeat(12)}`
const ID = id('a')
const ID2 = id('b')

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'store-list-'))
  const storeDir = join(root, 'store')
  mkdirSync(storeDir, { recursive: true })
  const seam = createSeam({ store: storeDir, userClaude: join(root, 'userClaude') })
  const { config } = normalizeConfig({})
  return { root, storeDir, seam, store: createStore({ seam, config }) }
}

function writeJsonl(storeDir, folderKey, transcriptId, lines) {
  const folder = join(storeDir, folderKey)
  mkdirSync(folder, { recursive: true })
  const text = lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n'
  writeFileSync(join(folder, `${transcriptId}.jsonl`), text, 'utf8')
}

function userLine(parent, text, over = {}) {
  return { type: 'user', uuid: ID, parentUuid: parent ?? null, isMeta: false, isSidechain: false, isCompactSummary: false, timestamp: '2026-01-01T00:00:00.000Z', cwd: '/Users/example/work/demo', message: { role: 'user', content: text }, ...over }
}

test('head and tail probe fill createdAtMs, lastAtMs, cwdRecorded and title', async () => {
  const { root, storeDir, store } = makeRoot()
  try {
    writeJsonl(storeDir, 'f', ID, [
      userLine(null, 'hello', { timestamp: '2026-01-01T00:00:00.000Z', cwd: '/Users/example/work/a' }),
      { type: 'assistant', uuid: ID2, parentUuid: ID, isSidechain: false, timestamp: '2026-01-01T00:00:01.000Z', cwd: '/Users/example/work/a', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } },
      { type: 'custom-title', customTitle: 'A custom title', sessionId: ID },
      { type: 'user', uuid: id('c'), parentUuid: ID2, isMeta: false, isSidechain: false, isCompactSummary: false, timestamp: '2026-01-01T00:00:02.000Z', cwd: '/Users/example/work/b', message: { role: 'user', content: 'bye' } },
    ])
    const result = await store.list({})
    assert.equal(result.ok, true)
    assert.equal(result.value.items.length, 1)
    const item = result.value.items[0]
    assert.equal(item.id, ID)
    assert.equal(item.folderKey, 'f')
    assert.equal(item.title, 'A custom title')
    assert.equal(item.titleSource, 'custom-title')
    assert.equal(item.createdAtMs, Date.parse('2026-01-01T00:00:00.000Z'))
    assert.equal(item.lastAtMs, Date.parse('2026-01-01T00:00:02.000Z'))
    assert.equal(item.cwdRecorded, '/Users/example/work/b') // last cwd wins
    assert.equal(item.partial, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('title order: sidecar, then custom-title line, agent-name, none; the last prompt is never a title', async () => {
  const { root, storeDir, seam, store } = makeRoot()
  try {
    // A transcript whose tail carries every source and a prompt, but no sidecar.
    const lines = [
      userLine(null, 'x'),
      { type: 'custom-title', customTitle: 'line title' },
      { type: 'agent-name', agentName: 'agent name' },
      { type: 'last-prompt', lastPrompt: '  last prompt text  ' },
    ]
    writeJsonl(storeDir, 'f', ID, lines)
    // No sidecar -> the line title wins.
    let item = (await store.list({})).value.items[0]
    assert.equal(item.title, 'line title')
    assert.equal(item.titleSource, 'custom-title')

    // Sidecar wins over the line when present.
    mkdirSync(join(storeDir, 'f', ID), { recursive: true })
    writeFileSync(join(storeDir, 'f', ID, 'custom-title.json'), JSON.stringify({ customTitle: 'sidecar title' }))
    item = (await store.list({})).value.items[0]
    assert.equal(item.title, 'sidecar title')
    assert.equal(item.titleSource, 'custom-title')

    // Only agent-name -> agent-name.
    writeJsonl(storeDir, 'f', ID2, [
      userLine(null, 'x'),
      { type: 'agent-name', agentName: 'agent only' },
    ])
    item = (await store.list({ folderKeys: ['f'] })).value.items.find((c) => c.id === ID2)
    assert.equal(item.title, 'agent only')
    assert.equal(item.titleSource, 'agent-name')

    // The text of a prompt is no title (AC-16).
    writeJsonl(storeDir, 'f', id('c'), [
      userLine(null, 'x'),
      { type: 'last-prompt', lastPrompt: '  prompt only  ' },
    ])
    item = (await store.list({ folderKeys: ['f'] })).value.items.find((c) => c.id === id('c'))
    assert.equal(item.title, null)
    assert.equal(item.titleSource, 'none')

    // No title source at all.
    writeJsonl(storeDir, 'f', id('d'), [userLine(null, 'x')])
    item = (await store.list({ folderKeys: ['f'] })).value.items.find((c) => c.id === id('d'))
    assert.equal(item.title, null)
    assert.equal(item.titleSource, 'none')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a window with no complete line marks partial', async () => {
  const { root, storeDir, seam } = makeRoot()
  try {
    // A huge single line, so a small head window has no complete line.
    const big = 'x'.repeat(2000)
    writeJsonl(storeDir, 'f', ID, [userLine(null, big)])
    const { config } = normalizeConfig({ 'limits.probeHeadBytes': 8, 'limits.probeTailBytes': 8 })
    const store = createStore({ seam, config })
    const item = (await store.list({})).value.items[0]
    assert.equal(item.partial, true)
    assert.equal(item.createdAtMs, null)
    assert.equal(item.title, null)
    // lastAtMs still falls back to mtimeMs.
    assert.equal(typeof item.lastAtMs, 'number')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('limits.maxCandidates truncates the listing', async () => {
  const { root, storeDir, seam } = makeRoot()
  try {
    for (let i = 0; i < 5; i++) {
      writeJsonl(storeDir, 'f', id(String(i)), [userLine(null, `m${i}`)])
    }
    const { config } = normalizeConfig({ 'limits.maxCandidates': 2 })
    const store = createStore({ seam, config })
    const result = await store.list({})
    assert.equal(result.value.items.length, 2)
    assert.equal(result.value.truncated, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a symlinked transcript is skipped', async () => {
  const { root, storeDir, store } = makeRoot()
  try {
    writeJsonl(storeDir, 'f', ID, [userLine(null, 'real')])
    const outside = join(root, 'outside.jsonl')
    writeFileSync(outside, '{"type":"summary"}\n')
    symlinkSync(outside, join(storeDir, 'f', `${ID2}.jsonl`))
    const result = await store.list({})
    assert.equal(result.ok, true)
    assert.deepEqual(result.value.items.map((c) => c.id), [ID])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('list reads at most probeHeadBytes + probeTailBytes per transcript', async () => {
  const root = mkdtempSync(join(tmpdir(), 'store-list-ro-'))
  const storeDir = join(root, 'store')
  mkdirSync(join(storeDir, 'f'), { recursive: true })
  try {
    // A 2 MiB transcript: only the head and tail windows may be read.
    const big = 'z'.repeat(2 * 1024 * 1024)
    writeJsonl(storeDir, 'f', ID, [userLine(null, big)])

    const fdPath = new Map()
    const readCalls = []
    const backend = {
      constants: fs.constants,
      promises: { ...fs.promises },
      open: (path, flags, cb) => fs.open(path, flags, (e, fd) => { if (!e) fdPath.set(fd, path); cb(e, fd) }),
      read: (fd, buffer, offset, length, position, cb) => fs.read(fd, buffer, offset, length, position, (e, n, buf) => {
        if (!e && n > 0) readCalls.push({ path: fdPath.get(fd) ?? '', bytes: n })
        cb(e, n, buf)
      }),
      close: (fd, cb) => { fdPath.delete(fd); fs.close(fd, cb) },
      fstat: (fd, cb) => fs.fstat(fd, cb),
    }
    const seam = createSeam({ store: storeDir, userClaude: join(root, 'userClaude'), fs: backend })
    const { config } = normalizeConfig({})
    const store = createStore({ seam, config })
    await store.list({})

    const transcriptReads = readCalls.filter((c) => c.path.endsWith('.jsonl'))
    const total = transcriptReads.reduce((sum, c) => sum + c.bytes, 0)
    assert.ok(total > 0, 'expected transcript reads')
    assert.ok(total <= 64 * 1024 + 256 * 1024, `read too much of the transcript: ${total} bytes`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('resolve: a uuid in two folders gives ambiguous-id with folder keys', async () => {
  const { root, storeDir, store } = makeRoot()
  try {
    writeJsonl(storeDir, 'alpha', ID, [userLine(null, 'a')])
    writeJsonl(storeDir, 'beta', ID, [userLine(null, 'b')])
    const result = await store.resolve({ transcriptId: ID })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'ambiguous-id')
    assert.ok(result.message.includes('2 folders'), 'message reports the count')
    assert.ok(!result.message.includes('alpha') && !result.message.includes('beta'), 'message must not list folder keys')
    assert.ok(!result.message.includes('/'), 'message must not contain a path')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('resolve: a missing uuid carries the outside-sync-window note', async () => {
  const { root, storeDir, store } = makeRoot()
  try {
    writeJsonl(storeDir, 'alpha', ID, [userLine(null, 'a')])
    const result = await store.resolve({ transcriptId: ID2 })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'not-found')
    assert.ok(result.message.includes('outside-sync-window-possible'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('resolve: with a folderKey it resolves without ambiguity', async () => {
  const { root, storeDir, store } = makeRoot()
  try {
    writeJsonl(storeDir, 'alpha', ID, [userLine(null, 'a')])
    writeJsonl(storeDir, 'beta', ID, [userLine(null, 'b')])
    const result = await store.resolve({ transcriptId: ID, folderKey: 'alpha' })
    assert.equal(result.ok, true)
    assert.deepEqual(result.value, { folderKey: 'alpha', transcriptId: ID })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a missing store root is store-missing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'store-list-missing-'))
  try {
    const seam = createSeam({ store: join(root, 'nope'), userClaude: join(root, 'uc') })
    const { config } = normalizeConfig({})
    const store = createStore({ seam, config })
    const result = await store.list({})
    assert.equal(result.ok, false)
    assert.equal(result.code, 'store-missing')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('custom-title.json is read; readSidecar is gated by reader.readSidecars', async () => {
  const root = mkdtempSync(join(tmpdir(), 'store-list-sidecar-'))
  const storeDir = join(root, 'store')
  mkdirSync(join(storeDir, 'f', ID, 'tool-results'), { recursive: true })
  try {
    writeJsonl(storeDir, 'f', ID, [userLine(null, 'x')])
    writeFileSync(join(storeDir, 'f', ID, 'custom-title.json'), JSON.stringify({ customTitle: 't' }))
    writeFileSync(join(storeDir, 'f', ID, 'tool-results', 'out.txt'), 'hello sidecar')

    const offSeam = createSeam({ store: storeDir, userClaude: join(root, 'uc'), toolResults: false })
    const offConfig = normalizeConfig({ 'reader.readSidecars': false }).config
    const off = createStore({ seam: offSeam, config: offConfig })
    assert.equal((await off.readCustomTitle({ folderKey: 'f', transcriptId: ID })).value, 't')
    assert.equal((await off.readSidecar({ folderKey: 'f', transcriptId: ID }, 'out.txt')).code, 'sidecars-off')
    assert.equal((await off.statSidecar({ folderKey: 'f', transcriptId: ID }, 'custom-title.json')).value.size, 19)
    assert.equal((await off.statSidecar({ folderKey: 'f', transcriptId: ID }, 'out.txt')).code, 'sidecars-off')

    const onSeam = createSeam({ store: storeDir, userClaude: join(root, 'uc'), toolResults: true })
    const onConfig = normalizeConfig({ 'reader.readSidecars': true }).config
    const on = createStore({ seam: onSeam, config: onConfig })
    const sidecar = await on.readSidecar({ folderKey: 'f', transcriptId: ID }, 'out.txt')
    assert.equal(sidecar.ok, true)
    assert.equal(sidecar.value.text, 'hello sidecar')
    assert.equal(sidecar.value.truncated, false)
    const ref = { folderKey: 'f', transcriptId: ID }
    assert.deepEqual(Object.keys((await on.statSidecar(ref, 'out.txt')).value), ['size', 'mtimeMs', 'ctimeMs', 'dev', 'ino'])
    assert.equal((await on.statSidecar(ref, 'gone.txt')).code, 'not-found')
    for (const name of ['../out.txt', 'out.json', '', undefined]) assert.equal((await on.statSidecar(ref, name)).code, 'bad-ref', String(name))
    assert.equal((await on.statSidecar({ folderKey: '..', transcriptId: ID }, 'custom-title.json')).code, 'bad-ref')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
