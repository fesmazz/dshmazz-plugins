/**
 * Text helpers for titles and other short display strings (C1 L0 leaf;
 * context-reconstruction.md 6, transcript-reader.md "Shared leaf modules").
 *
 * `normalizeTitle` is the one definition used by the reader, C5, C6 and the
 * ui. It follows the DSH session-title rules (digest D-S 6,
 * `dsh-session-title/src/normalize.ts`): strip OS-command and control-sequence
 * escapes (OSC, CSI, remaining two-byte ESC), non-whitespace C0/C1 controls and
 * directional/invisible controls, then collapse whitespace and trim, then cut
 * to 80 UTF-8 bytes on a code-point boundary (threat model AC-16). The module
 * is pure: it performs no I/O.
 */

const encoder = new TextEncoder()

/** Operating-system-command escapes, including unterminated tails. */
const OSC_SEQUENCE = /(?:\u001B\]|\u009D)(?:(?!\u0007|\u001B\\)[\s\S])*(?:\u0007|\u001B\\|$)/gu
/** Control-sequence-introducer escapes such as SGR colour codes. */
const CSI_SEQUENCE = /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/gu
/** Remaining two-byte ESC control sequences. */
const ESC_SEQUENCE = /\u001B[@-_]/gu
/** Non-whitespace C0/C1 control characters (tabs, newlines and CR stay: they are whitespace, collapsed below). */
const CONTROL_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu
/** Directional and invisible controls that can make a displayed title deceptive. */
const DIRECTIONAL_CONTROL = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu

/** A surrogate without its other half. It is no valid text, so nothing could store it. */
const HALF_CHARACTER = /\p{Cs}/gu

const TITLE_MAX_BYTES = 80

/**
 * A run of combining marks that goes on after 32, about the limit of the Unicode
 * Stream-Safe Text Format. The halfwidth sound marks are no `\p{M}`, but NFKC
 * makes them one.
 */
const MARK_RUN = /[\p{M}\uFF9E\uFF9F]{32}(?=[\p{M}\uFF9E\uFF9F])/gu

/** The same from the start of a run only, so that a search never reads a run twice. The
 * first check is cheap and passes over the other characters, which are nearly all. */
const LONG_RUN = /(?=[\p{M}\uFF9E\uFF9F])(?<![\p{M}\uFF9E\uFF9F])[\p{M}\uFF9E\uFF9F]{33}/u

/** True when a text holds a longer run of combining marks than any language writes. */
export function hasLongMarkRun(text) {
  return text.length > 32 && LONG_RUN.test(text)
}

/**
 * `text.normalize(form)` in linear time. The engine sorts a run of combining
 * marks in quadratic time, so a longer run is normalized in pieces: no character
 * is lost, only the order of marks beyond the limit can differ.
 * @param {string} text
 * @param {'NFC'|'NFD'|'NFKC'|'NFKD'} form
 */
export function normalizeUnicode(text, form) {
  if (!hasLongMarkRun(text)) return text.normalize(form)
  let output = ''
  let from = 0
  for (const { 0: run, index } of text.matchAll(MARK_RUN)) {
    const end = index + run.length
    output += text.slice(from, end).normalize(form)
    from = end
  }
  return output + text.slice(from).normalize(form)
}

/** Byte length of a string in UTF-8, without a copy of it. */
export function utf8ByteLength(text) {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * Truncate `text` to at most `maxBytes` UTF-8 bytes, always landing on a
 * code-point boundary (never splitting a multi-byte character).
 */
export function truncateUtf8(text, maxBytes) {
  if (typeof text !== 'string' || !(maxBytes > 0)) return ''
  // No UTF-16 unit takes more than three bytes. One call for the whole text: to encode
  // each character alone costs about a hundred times as much.
  const { read } = encoder.encodeInto(text, new Uint8Array(Math.min(Math.floor(maxBytes), 3 * text.length)))
  return read === text.length ? text : text.slice(0, read)
}

const isHighHalf = (unit) => unit >= 0xD800 && unit <= 0xDBFF
const isLowHalf = (unit) => unit >= 0xDC00 && unit <= 0xDFFF

/** The same for the end of `text`: its last `maxBytes` UTF-8 bytes at most. */
export function tailUtf8(text, maxBytes) {
  if (typeof text !== 'string') return ''
  let from = text.length
  let room = maxBytes
  while (from > 0) {
    const unit = text.charCodeAt(from - 1)
    const isPair = isLowHalf(unit) && from > 1 && isHighHalf(text.charCodeAt(from - 2))
    // Half a character alone is written as U+FFFD, which takes three bytes too.
    room -= isPair ? 4 : unit < 0x80 ? 1 : unit < 0x800 ? 2 : 3
    if (!(room >= 0)) break
    from -= isPair ? 2 : 1
  }
  return text.slice(from)
}

/** Remove controls and produce one trimmed, whitespace-normalized line (D-S 6). */
export function cleanTitleText(input) {
  return input
    .replace(HALF_CHARACTER, '\uFFFD')
    .replace(OSC_SEQUENCE, '')
    .replace(CSI_SEQUENCE, '')
    .replace(ESC_SEQUENCE, '')
    .replace(CONTROL_CHARACTER, '')
    .replace(DIRECTIONAL_CONTROL, '')
    .replace(/\s+/gu, ' ')
    .trim()
}

/**
 * Normalize a title (or agent name): strip ANSI escapes, control and bidi
 * characters, collapse and trim whitespace, and cut to 80 UTF-8 bytes. Returns
 * null for a non-string or an empty result (`none`).
 */
export function normalizeTitle(text) {
  if (typeof text !== 'string') return null
  const cleaned = truncateUtf8(cleanTitleText(text), TITLE_MAX_BYTES).trimEnd()
  return cleaned === '' ? null : cleaned
}
