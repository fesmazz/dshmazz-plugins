import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkImage, ALLOWED_IMAGE_TYPES } from '../src/image-check.js'
import { runLines } from './fixtures/golden-harness.js'
import './helpers/umask.js'

// AC-17: the 5b rules — type allowlist, magic bytes, dimensions and caps. All
// image fixtures are synthetic byte arrays built at run time.

const limits = { imageMaxBytes: 1024 * 1024, maxImages: 20, imageTotalBytes: 8 * 1024 * 1024 }

function png(w, h) {
  const b = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0)
  b.writeUInt32BE(13, 8)
  b.write('IHDR', 12, 'latin1')
  b.writeUInt32BE(w, 16)
  b.writeUInt32BE(h, 20)
  return b.toString('base64')
}

function gif(w, h) {
  const b = Buffer.alloc(10)
  b.write('GIF89a', 0, 'latin1')
  b.writeUInt16LE(w, 6)
  b.writeUInt16LE(h, 8)
  return b.toString('base64')
}

function webp(w, h) {
  const b = Buffer.alloc(25)
  b.write('RIFF', 0, 'latin1')
  b.write('WEBP', 8, 'latin1')
  b.write('VP8L', 12, 'latin1')
  b[20] = 0x2f
  const bits = ((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14)
  b.writeUInt32LE(bits, 21)
  return b.toString('base64')
}

function jpeg(w, h) {
  const b = Buffer.alloc(12)
  b[0] = 0xff; b[1] = 0xd8 // SOI
  b[2] = 0xff; b[3] = 0xc0 // SOF0
  b.writeUInt16BE(8, 4)
  b[6] = 8 // precision
  b.writeUInt16BE(h, 7)
  b.writeUInt16BE(w, 9)
  return b.toString('base64')
}

test('the allowlist is exactly png, jpeg, webp and gif', () => {
  assert.deepEqual([...ALLOWED_IMAGE_TYPES].sort(), ['image/gif', 'image/jpeg', 'image/png', 'image/webp'])
})

test('a valid image of each allowed type is kept with the sniffed type', () => {
  const cases = [
    ['image/png', png(2, 3)],
    ['image/jpeg', jpeg(4, 5)],
    ['image/gif', gif(6, 7)],
    ['image/webp', webp(8, 9)],
  ]
  for (const [type, b64] of cases) {
    const res = checkImage({ mediaType: type, bytesBase64: b64 }, limits, { kept: 0, totalBytes: 0 })
    assert.equal(res.ok, true, `${type}: ${res.message}`)
    assert.equal(res.value.mediaType, type)
    assert.equal(res.value.bytesBase64, b64)
  }
})

test('a non-allowlisted type (SVG) is refused', () => {
  const res = checkImage({ mediaType: 'image/svg+xml', bytesBase64: 'PHN2Zz4=' }, limits, { kept: 0, totalBytes: 0 })
  assert.equal(res.ok, false)
  assert.equal(res.code, 'image-type-refused')
})

test('wrong magic bytes are refused as a type mismatch', () => {
  // Declared PNG, bytes are base64 of plain text (no image magic).
  const res = checkImage({ mediaType: 'image/png', bytesBase64: Buffer.from('hello world').toString('base64') }, limits, { kept: 0, totalBytes: 0 })
  assert.equal(res.code, 'image-type-mismatch')
})

test('a declared type that differs from the sniffed bytes is a mismatch', () => {
  const res = checkImage({ mediaType: 'image/png', bytesBase64: gif(1, 1) }, limits, { kept: 0, totalBytes: 0 })
  assert.equal(res.code, 'image-type-mismatch')
})

test('oversized dimensions are refused (per side and total pixels)', () => {
  assert.equal(checkImage({ mediaType: 'image/png', bytesBase64: png(70000, 2) }, limits, { kept: 0, totalBytes: 0 }).code, 'image-dims-refused')
  assert.equal(checkImage({ mediaType: 'image/png', bytesBase64: png(2, 70000) }, limits, { kept: 0, totalBytes: 0 }).code, 'image-dims-refused')
  assert.equal(checkImage({ mediaType: 'image/png', bytesBase64: png(8000, 8001) }, limits, { kept: 0, totalBytes: 0 }).code, 'image-dims-refused')
  // The 65535-per-side and 64-megapixel boundaries pass.
  assert.equal(checkImage({ mediaType: 'image/png', bytesBase64: png(65535, 976) }, limits, { kept: 0, totalBytes: 0 }).ok, true)
})

test('an unreadable header is refused with image-dims-unknown', () => {
  const b = Buffer.alloc(16)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0) // PNG magic only
  b.write('IHDR', 12, 'latin1') // no width/height follows
  const res = checkImage({ mediaType: 'image/png', bytesBase64: b.toString('base64') }, limits, { kept: 0, totalBytes: 0 })
  assert.equal(res.code, 'image-dims-unknown')
})

test('the per-image byte cap refuses an oversize image', () => {
  const res = checkImage({ mediaType: 'image/png', bytesBase64: png(10, 10) }, { imageMaxBytes: 10, maxImages: 20, imageTotalBytes: 1000 }, { kept: 0, totalBytes: 0 })
  assert.equal(res.code, 'image-cap')
})

test('too many images are refused at the count cap', () => {
  const tight = { imageMaxBytes: 1024 * 1024, maxImages: 2, imageTotalBytes: 8 * 1024 * 1024 }
  let state = { kept: 0, totalBytes: 0 }
  state = checkImage({ mediaType: 'image/png', bytesBase64: png(1, 1) }, tight, state).state
  state = checkImage({ mediaType: 'image/png', bytesBase64: png(1, 1) }, tight, state).state
  const third = checkImage({ mediaType: 'image/png', bytesBase64: png(1, 1) }, tight, state)
  assert.equal(third.code, 'image-cap')
  assert.equal(state.kept, 2)
})

test('the total-byte cap refuses an image that would exceed it', () => {
  const tight = { imageMaxBytes: 1024 * 1024, maxImages: 20, imageTotalBytes: 30 }
  let state = { kept: 0, totalBytes: 0 }
  state = checkImage({ mediaType: 'image/png', bytesBase64: png(1, 1) }, tight, state).state // 24 bytes
  const second = checkImage({ mediaType: 'image/png', bytesBase64: png(1, 1) }, tight, state) // would be 48 > 30
  assert.equal(second.code, 'image-cap')
  assert.equal(state.totalBytes, 24)
})

test('the running state accumulates kept count and total bytes', () => {
  const res = checkImage({ mediaType: 'image/png', bytesBase64: png(1, 1) }, limits, { kept: 0, totalBytes: 0 })
  assert.equal(res.state.kept, 1)
  assert.equal(res.state.totalBytes, 24)
})

// ---- integration: buildModel wires the image rules (G13, 5b) ----

const CWD = '/Users/example/work/demo-image'
const VERSION = '2.1.353'

let iseq = 0
const iid = () => `n${iseq++}`

const ibase = (type, uuid, parent) => ({
  type, uuid, parentUuid: parent ?? null, isSidechain: false, isMeta: false,
  isCompactSummary: false, timestamp: '2026-01-01T00:00:00.000Z', cwd: CWD, version: VERSION,
})

const imageBlock = (mediaType, data) => ({ type: 'image', source: { type: 'base64', media_type: mediaType, data } })

async function promptWithImage(mediaType, data, opts = {}) {
  const lines = [
    { ...ibase('user', iid(), null), origin: { kind: 'human' }, turnOrigin: 'human', promptSource: 'sdk', message: { role: 'user', content: [{ type: 'text', text: 'see the image' }, imageBlock(mediaType, data)] } },
  ]
  const result = await runLines(lines, { opts })
  assert.equal(result.ok, true, result.message)
  return result.value.entries[0].blocks.find((b) => b.type === 'image')
}

test('images are omitted by default (keepImages false)', async () => {
  const block = await promptWithImage('image/png', png(2, 3))
  assert.equal(block.omitted, true)
  assert.equal(block.bytesBase64, null)
})

test('with keepImages on, a valid PNG is kept with the sniffed type', async () => {
  const block = await promptWithImage('image/png', png(2, 3), { keepImages: true })
  assert.equal(block.omitted, false)
  assert.equal(block.mediaType, 'image/png')
  assert.ok(block.bytesBase64, 'bytes not stored')
})

test('with keepImages on, wrong magic bytes are refused and counted', async () => {
  const block = await promptWithImage('image/png', Buffer.from('not an image').toString('base64'), { keepImages: true })
  assert.equal(block.omitted, true)
  const result = await runLines([
    { ...ibase('user', iid(), null), origin: { kind: 'human' }, turnOrigin: 'human', promptSource: 'sdk', message: { role: 'user', content: [imageBlock('image/png', Buffer.from('not an image').toString('base64'))] } },
  ], { opts: { keepImages: true } })
  assert.ok(result.value.diagnostics.warnings.some((w) => w.code === 'image-type-mismatch'))
})

test('with keepImages on, a non-allowlisted SVG type is refused and counted', async () => {
  const block = await promptWithImage('image/svg+xml', 'PHN2Zz4=', { keepImages: true })
  assert.equal(block.omitted, true)
  const result = await runLines([
    { ...ibase('user', iid(), null), origin: { kind: 'human' }, turnOrigin: 'human', promptSource: 'sdk', message: { role: 'user', content: [imageBlock('image/svg+xml', 'PHN2Zz4=')] } },
  ], { opts: { keepImages: true } })
  assert.ok(result.value.diagnostics.warnings.some((w) => w.code === 'image-type-refused'))
})
