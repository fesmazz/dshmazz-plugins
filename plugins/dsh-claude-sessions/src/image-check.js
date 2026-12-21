/**
 * Image admission check (context-reconstruction 5b; threat model T-19, AC-17).
 *
 * `checkImage(image, limits, state)` decides whether one image block is kept.
 * When `import.keepImages` is on (the caller's choice; the default is off and
 * omits the image without calling this), an image is kept only if all of the
 * 5b rules hold, in order: the declared media type is in the allowlist, the
 * decoded start matches the magic bytes of the same type, the header gives a
 * pixel size within 65,535 per side and 64 megapixels, and the decoded size,
 * the kept count and the total bytes stay within the caps. A refusal returns a
 * typed warning code; nothing here returns the image bytes or any transcript
 * text, so a diagnostic can carry the code only.
 *
 * The module is pure: it decodes at most the first 48 base64 characters for
 * the magic check and at most 64 KiB for the header, so it never decodes a
 * whole image and imports no `node:fs`.
 */

import { Buffer } from 'node:buffer'
import { err } from './result.js'
import { registerCodes } from './codes.js'

// Image-check warning codes (context-reconstruction 5b).
registerCodes('image', {
  'image-type-refused': 'warning',
  'image-type-mismatch': 'warning',
  'image-dims-refused': 'warning',
  'image-dims-unknown': 'warning',
  'image-cap': 'warning',
})

export const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

const MAX_DIMENSION = 65535
const MAX_PIXELS = 64_000_000

/** Sniff the image type from magic bytes, or null. */
function sniffType(bytes) {
  if (bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && (bytes.toString('latin1', 0, 6) === 'GIF87a' || bytes.toString('latin1', 0, 6) === 'GIF89a')) return 'image/gif'
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

/** Analytic base64 decoded byte length (valid, unpadded input). */
function base64ByteLength(s) {
  const len = s.length
  let padding = 0
  if (len > 0 && s[len - 1] === '=') padding++
  if (len > 1 && s[len - 2] === '=') padding++
  return Math.floor((len - padding) * 3 / 4)
}

function parsePng(b) {
  if (b.length < 24) return null
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
}

function parseGif(b) {
  if (b.length < 10) return null
  return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) }
}

function parseWebp(b) {
  if (b.length < 16) return null
  const fourcc = b.toString('latin1', 12, 16)
  if (fourcc === 'VP8 ') {
    if (b.length < 30 || b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null
    return {
      width: (b[26] | (b[27] << 8)) & 0x3fff,
      height: (b[28] | (b[29] << 8)) & 0x3fff,
    }
  }
  if (fourcc === 'VP8L') {
    if (b.length < 25 || b[20] !== 0x2f) return null
    const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
  }
  if (fourcc === 'VP8X') {
    if (b.length < 30) return null
    return {
      width: (b[24] | (b[25] << 8) | (b[26] << 16)) + 1,
      height: (b[27] | (b[28] << 8) | (b[29] << 16)) + 1,
    }
  }
  return null
}

const JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])

function parseJpeg(b) {
  for (let i = 2; i + 9 < b.length; i++) {
    if (b[i] === 0xff && JPEG_SOF.has(b[i + 1])) {
      return { height: (b[i + 5] << 8) | b[i + 6], width: (b[i + 7] << 8) | b[i + 8] }
    }
  }
  return null
}

function parseDimensions(type, bytes) {
  switch (type) {
    case 'image/png': return parsePng(bytes)
    case 'image/gif': return parseGif(bytes)
    case 'image/webp': return parseWebp(bytes)
    case 'image/jpeg': return parseJpeg(bytes)
    default: return null
  }
}

/**
 * Check one image block against the 5b rules.
 * @param {{mediaType?: unknown, bytesBase64?: unknown}} image - the block.
 * @param {{imageMaxBytes?: number, maxImages?: number, imageTotalBytes?: number}} limits
 *   - the `context.imageMaxBytes` / `context.maxImages` / `context.imageTotalBytes` caps.
 * @param {{kept?: number, totalBytes?: number}} state - running counters before
 *   this image; not mutated.
 * @returns {{ok: true, value: {mediaType: string, bytesBase64: string, bytes: number}, state: {kept: number, totalBytes: number}}
 *        |  {ok: false, code: string, message: string}}
 *   On success `state` is the counters after keeping this image.
 */
export function checkImage(image, limits = {}, state = {}) {
  const mediaType = typeof image?.mediaType === 'string' ? image.mediaType : ''
  const bytesBase64 = typeof image?.bytesBase64 === 'string' ? image.bytesBase64 : ''

  if (!ALLOWED_IMAGE_TYPES.has(mediaType)) {
    return err('image-type-refused', 'image type is not in the allowlist (png, jpeg, webp, gif)')
  }

  // Magic bytes: decode only the first 48 base64 characters (36 bytes).
  const magic = Buffer.from(bytesBase64.slice(0, 48), 'base64')
  const sniffed = sniffType(magic)
  if (sniffed !== mediaType) {
    return err('image-type-mismatch', 'image bytes do not match the declared media type')
  }

  // Dimensions: decode at most 64 KiB, without decoding the whole image.
  const headerBytes = Buffer.from(bytesBase64.slice(0, Math.ceil(64 * 1024 / 3) * 4 + 4), 'base64')
  const dims = parseDimensions(sniffed, headerBytes)
  if (dims === null) return err('image-dims-unknown', 'image dimensions could not be read')
  if (dims.width > MAX_DIMENSION || dims.height > MAX_DIMENSION || dims.width * dims.height > MAX_PIXELS) {
    return err('image-dims-refused', 'image dimensions exceed the allowed size')
  }

  // Caps: decoded byte size, kept count and total bytes.
  const bytes = base64ByteLength(bytesBase64)
  const kept = Number.isSafeInteger(state.kept) && state.kept >= 0 ? state.kept : 0
  const totalBytes = Number.isSafeInteger(state.totalBytes) && state.totalBytes >= 0 ? state.totalBytes : 0
  const maxBytes = Number.isSafeInteger(limits.imageMaxBytes) ? limits.imageMaxBytes : Infinity
  const maxImages = Number.isSafeInteger(limits.maxImages) ? limits.maxImages : Infinity
  const maxTotal = Number.isSafeInteger(limits.imageTotalBytes) ? limits.imageTotalBytes : Infinity
  if (bytes > maxBytes || kept >= maxImages || totalBytes + bytes > maxTotal) {
    return err('image-cap', 'image exceeds the byte, count or total limit')
  }

  return {
    ok: true,
    value: { mediaType: sniffed, bytesBase64, bytes },
    state: { kept: kept + 1, totalBytes: totalBytes + bytes },
  }
}
