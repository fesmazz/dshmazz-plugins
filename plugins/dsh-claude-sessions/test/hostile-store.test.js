import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSeam } from '../src/store-fs.js'

// AC-01 and AC-02 (threat model): a world-writable transcript is refused, a
// foreign owner and a group-writable file warn, and a symlink, FIFO, directory,
// device-like and hard-linked entry named as a transcript or sidecar is refused
// without a blocking open.

const id = `${'a'.repeat(8)}-${'b'.repeat(4)}-${'c'.repeat(4)}-${'d'.repeat(4)}-${'e'.repeat(12)}`
// A different uuid, also built at run time (AC-34: no uuid-shaped literal).
const aliasId = `${'b'.repeat(8)}-${'c'.repeat(4)}-${'d'.repeat(4)}-${'e'.repeat(4)}-${'f'.repeat(12)}`

function makeStore() {
  const root = mkdtempSync(join(tmpdir(), 'seam-hostile-'))
  const store = join(root, 'store')
  const folder = join(store, 'f')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, `${id}.jsonl`), '{"type":"summary"}\n')
  return { root, store, folder, seam: createSeam({ store, userClaude: join(root, 'userClaude') }) }
}

/** A Stats-like object whose shape the seam reads; every isX() defaults false. */
function statLike(overrides = {}) {
  return {
    dev: 1, ino: 1, mode: 0o644, nlink: 1, uid: process.getuid(), gid: process.getgid(), size: 0, mtimeMs: 0,
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
    isFIFO: () => false,
    isSocket: () => false,
    isCharacterDevice: () => false,
    isBlockDevice: () => false,
    ...overrides,
  }
}

/** Delegate every call to the real fs except the stat functions we stub. */
function stubbedBackend({ lstat, fstat } = {}) {
  return {
    constants: fs.constants,
    promises: { ...fs.promises, ...(lstat ? { lstat } : {}) },
    open: (path, flags, cb) => fs.open(path, flags, cb),
    read: (fd, buffer, offset, length, position, cb) => fs.read(fd, buffer, offset, length, position, cb),
    close: (fd, cb) => fs.close(fd, cb),
    fstat: fstat ?? ((fd, cb) => fs.fstat(fd, cb)),
  }
}

async function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), ms) })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

test('a world-writable transcript is refused with denied', async () => {
  const { root, folder, seam } = makeStore()
  try {
    chmodSync(join(folder, `${id}.jsonl`), 0o666)
    const result = await seam.open('store', ['f', `${id}.jsonl`])
    assert.equal(result.ok, false)
    assert.equal(result.code, 'denied')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a group-writable file warns and a regular owned file is accepted', async () => {
  const { root, folder, seam } = makeStore()
  try {
    const groupWritable = join(folder, `${id}.jsonl`)
    chmodSync(groupWritable, 0o620)
    const warned = await seam.open('store', ['f', `${id}.jsonl`])
    assert.equal(warned.ok, true)
    assert.deepEqual(warned.value.warnings, ['group-writable'])

    chmodSync(groupWritable, 0o600)
    const accepted = await seam.open('store', ['f', `${id}.jsonl`])
    assert.equal(accepted.ok, true)
    assert.deepEqual(accepted.value.warnings, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a foreign owner is read with the foreign-owner warning (stat stub)', async () => {
  const { root, folder, store, seam } = makeStore()
  try {
    const uid = process.getuid() + 1000
    const stubbed = createSeam({
      store, userClaude: join(root, 'userClaude'),
      fs: stubbedBackend({
        lstat: async () => statLike({}),
        fstat: (fd, cb) => cb(null, statLike({ uid })),
      }),
    })
    const result = await stubbed.open('store', ['f', `${id}.jsonl`])
    assert.equal(result.ok, true)
    assert.deepEqual(result.value.warnings, ['foreign-owner'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a symlink to a synthetic credential file is refused', async () => {
  const { root, folder, seam } = makeStore()
  try {
    const outside = join(root, '.credentials.json')
    writeFileSync(outside, '{"secret":true}')
    rmSync(join(folder, `${id}.jsonl`))
    symlinkSync(outside, join(folder, `${id}.jsonl`))
    const result = await seam.open('store', ['f', `${id}.jsonl`])
    assert.equal(result.ok, false)
    assert.equal(result.code, 'denied')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a symlink loop is refused without hanging', async () => {
  const { root, folder, seam } = makeStore()
  try {
    const loop = join(folder, `${id}.jsonl`)
    rmSync(loop)
    symlinkSync(loop, loop) // self-loop: realpath raises ELOOP
    const result = await withTimeout(seam.open('store', ['f', `${id}.jsonl`]), 1000)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'denied')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a FIFO named as a transcript is refused without a blocking open', async (t) => {
  const { root, folder, seam } = makeStore()
  try {
    const fifo = join(folder, `${id}.jsonl`)
    rmSync(fifo)
    try {
      execFileSync('mkfifo', [fifo])
    } catch {
      t.skip('mkfifo unavailable')
      return
    }
    const result = await withTimeout(seam.open('store', ['f', `${id}.jsonl`]), 1000)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'denied')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a directory and a device-like entry named as a transcript are refused', async () => {
  const { root, folder, store, seam } = makeStore()
  try {
    const asDir = join(folder, `${id}.jsonl`)
    rmSync(asDir)
    mkdirSync(asDir)
    assert.equal((await seam.open('store', ['f', `${id}.jsonl`])).code, 'denied')

    const deviceSeam = createSeam({
      store, userClaude: join(root, 'userClaude'),
      fs: stubbedBackend({ lstat: async () => statLike({ isBlockDevice: () => true, isFile: () => false }) }),
    })
    assert.equal((await deviceSeam.open('store', ['f', `${id}.jsonl`])).code, 'denied')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a hard-linked transcript is refused', async () => {
  const { root, folder, seam } = makeStore()
  try {
    const original = join(folder, `${id}.jsonl`)
    const alias = join(folder, `${aliasId}.jsonl`)
    linkSync(original, alias)
    const result = await seam.open('store', ['f', `${id}.jsonl`])
    assert.equal(result.ok, false)
    assert.equal(result.code, 'denied')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a symlinked store folder refuses reads that resolve outside the store', async () => {
  const { root, store, seam } = makeStore()
  try {
    const outside = join(root, 'outside')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, `${id}.jsonl`), '{"type":"summary"}\n')
    symlinkSync(outside, join(store, 'fakelink'))
    const result = await seam.open('store', ['fakelink', `${id}.jsonl`])
    assert.equal(result.ok, false)
    assert.equal(result.code, 'denied')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
