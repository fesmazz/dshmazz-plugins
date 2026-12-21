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

const TITLE_MAX_BYTES = 80

/** Byte length of a string in UTF-8. */
export function utf8ByteLength(text) {
  return encoder.encode(text).length
}

/**
 * Truncate `text` to at most `maxBytes` UTF-8 bytes, always landing on a
 * code-point boundary (never splitting a multi-byte character).
 */
export function truncateUtf8(text, maxBytes) {
  if (typeof text !== 'string' || maxBytes <= 0) return ''
  if (utf8ByteLength(text) <= maxBytes) return text
  let used = 0
  let output = ''
  for (const character of text) {
    const bytes = encoder.encode(character).length
    if (used + bytes > maxBytes) break
    output += character
    used += bytes
  }
  return output
}

/** Remove controls and produce one trimmed, whitespace-normalized line (D-S 6). */
function cleanTitleText(input) {
  return input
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
