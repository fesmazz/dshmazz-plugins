/**
 * Display forms of values that come from a transcript or a path (C11; ui.md 7
 * and 8, AC-16). Everything the tools and the approval text show goes through
 * here, so no value can hide characters, break a line or look like markup.
 *
 * The module is pure: it performs no I/O.
 */

import { hasCode, baseOf } from './codes.js'
import { stripHidden } from './fence.js'
import { redactShown } from './redact.js'
import { cleanTitleText, normalizeTitle } from './text.js'

/** Characters that show nothing: controls, format characters, half characters, and
 * space that could push text out of sight (a run, or any other space than U+0020). */
const HIDDEN = '\\p{Cc}\\p{Cf}\\p{Cs}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}\\u{2800}'
const SPACE = '(?! )\\p{Zs}| (?= )|(?<= ) '
const INVISIBLE_RE = new RegExp(`[${HIDDEN}]|${SPACE}`, 'gu')
/** The same, and every character that could end a quote or build Markdown. */
const UNSAFE_PATH_RE = new RegExp(`[${HIDDEN}"<>[\\]\`*\\\\]|${SPACE}`, 'gu')
const MAX_QUESTION_PATH = 200
const MAX_PATH_CHARS = 1024
const MAX_LABEL_CHARS = 100
/** Different codes shown in one list; the rest is counted. */
export const MAX_SHOWN_CODES = 40
const SUFFIX_RE = /^[A-Za-z0-9_.-]{1,40}$/
const MAX_DATE_MS = 8.64e15

const isCount = (value) => Number.isSafeInteger(value) && value >= 0

/** Everything of a title that can be seen, in one line of any length. */
const seenTitle = (value) => stripHidden(cleanTitleText(value))

/** A title without hidden characters, at most 80 bytes; or null. Secrets stay in it. */
export const plainTitle = (value) => (typeof value === 'string' ? normalizeTitle(seenTitle(value)) : null)

/**
 * A title as data: also with secret shapes masked. They are masked in the text that
 * is seen and before it is cut, because no pattern finds a split or a cut secret.
 */
export const cleanTitle = (value) => (typeof value === 'string' ? normalizeTitle(redactShown(seenTitle(value), 'mask').text) : null)

const asCodePoint = (character) => `\\u{${character.codePointAt(0).toString(16)}}`

/** Write each hidden character as its code point, so a path shows what it holds. */
export const visible = (text) => text.replace(INVISIBLE_RE, asCodePoint)

/** A recorded path as data, or null. Longer ones are cut: they are no real path. */
export function cleanPath(value) {
  if (typeof value !== 'string' || value === '') return null
  return visible(redactShown(value.slice(0, MAX_PATH_CHARS), 'mask').text)
}

/** A short name from the configuration of the Host, such as a model id, or null. */
export function cleanLabel(value) {
  return typeof value === 'string' && value !== '' ? visible(value).slice(0, MAX_LABEL_CHARS) : null
}

/** Quoted text: a quote or a tag in it cannot end or imitate the text around it. */
export const quoted = (text) => `"${text.replaceAll('"', '\u201D').replaceAll('<', '\u2039').replaceAll('>', '\u203A')}"`

const TITLE_MARKUP = Object.freeze({ '[': '\uFF3B', ']': '\uFF3D', '`': '\u02CB', '*': '\u2217', '@': '\uFF20' })

/** A quoted title for the question to the user, which DSH may show as Markdown: it
 * cannot build a link or other markup there. */
export const quotedTitle = (title) => quoted(title).replace(/[[\]`*@]/g, (character) => TITLE_MARKUP[character])
  .replaceAll('://', ':\u2215\u2215').replace(/\bwww\./gi, (match) => `${match.slice(0, -1)}\u2024`)

/**
 * A quoted path for the question to the user. Every character that hides, spreads or
 * formats text is written as its code point, and a long path loses its middle, so
 * a folder name cannot imitate the plugin's text or push it out of sight.
 */
export function quotedPath(path) {
  const text = path.replace(UNSAFE_PATH_RE, asCodePoint)
  if (text.length <= MAX_QUESTION_PATH) return `"${text}"`
  // A code point is never cut. A backslash of the path is written as one too, so each `\u{` starts one.
  const units = text.match(/\\u\{[0-9a-f]+\}|[^]/gu)
  const start = (from) => {
    let count = 0
    for (let length = 0; count < from.length && length + from[count].length <= MAX_QUESTION_PATH / 2; count++) length += from[count].length
    return count
  }
  const [head, tail] = [start(units), start(units.toReversed())]
  return `"${units.slice(0, head).join('')}\u2026(${units.length - head - tail} characters cut)\u2026${units.slice(-tail).join('')}"`
}

/** ISO 8601 with an offset, or null. */
export const isoTime = (ms) => (Number.isFinite(ms) && ms >= 0 && ms <= MAX_DATE_MS ? new Date(ms).toISOString() : null)

/** `2026-12-19 15:39 UTC`, or `unknown`. */
export const showTime = (iso) => (typeof iso === 'string' ? `${iso.slice(0, 16).replace('T', ' ')} UTC` : 'unknown')

/** `12.3 MiB`; a small size in the unit that shows it. */
export function showSize(bytes) {
  if (!isCount(bytes)) return 'unknown'
  if (bytes < 1024) return `${bytes} bytes`
  return bytes < 100 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

const isPlainWord = (text) => SUFFIX_RE.test(text) && redactShown(text, 'mask', { isName: true }).counts.size === 0

/**
 * Warnings with registered codes only. The part after the colon can come from a
 * transcript (an attachment type), so one that is not a plain word, or has the shape
 * of a secret, is left out.
 * @param {{code: string, count: number}[]} warnings
 */
export function cleanWarnings(warnings) {
  const counts = new Map()
  for (const { code, count } of warnings) {
    const base = baseOf(code)
    if (!hasCode(base) || !isCount(count)) continue
    const suffix = code.slice(base.length + 1)
    const key = isPlainWord(suffix) ? `${base}:${suffix}` : base
    // Past the limit only the base is counted, so a transcript cannot grow the list.
    const shown = counts.has(key) || counts.size < MAX_SHOWN_CODES ? key : base
    counts.set(shown, (counts.get(shown) ?? 0) + count)
  }
  return [...counts].map(([code, count]) => ({ code, count }))
}
