/**
 * Display forms of values that come from a transcript or a path (C11; ui.md 7
 * and 8, AC-16). Everything the tools and the approval text show goes through
 * here, so no value can hide characters, break a line or look like markup.
 *
 * The module is pure: it performs no I/O.
 */

import { hasCode, baseOf } from './codes.js'
import { redact } from './redact.js'
import { normalizeTitle } from './text.js'

const INVISIBLE_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu
const MAX_PATH_CHARS = 1024
const MAX_LABEL_CHARS = 100
/** Different codes shown in one list; the rest is counted. */
export const MAX_SHOWN_CODES = 40
const SUFFIX_RE = /^[A-Za-z0-9_.-]{1,40}$/
const MAX_DATE_MS = 8.64e15

const isCount = (value) => Number.isSafeInteger(value) && value >= 0

/** A title as data: secret shapes masked, controls removed, at most 80 bytes; or null. */
export const cleanTitle = (value) => (typeof value === 'string' ? normalizeTitle(redact(value, 'mask').text) : null)

/** Write each hidden character as its code point, so a path shows what it holds. */
export const visible = (text) => text.replace(INVISIBLE_RE, (character) => `\\u{${character.codePointAt(0).toString(16)}}`)

/** A recorded path as data, or null. Longer ones are cut: they are no real path. */
export function cleanPath(value) {
  if (typeof value !== 'string' || value === '') return null
  return visible(redact(value.slice(0, MAX_PATH_CHARS), 'mask').text)
}

/** A short name from the configuration of the Host, such as a model id, or null. */
export function cleanLabel(value) {
  return typeof value === 'string' && value !== '' ? visible(value).slice(0, MAX_LABEL_CHARS) : null
}

/** Quoted text: a quote or a tag in it cannot end or imitate the text around it. */
export const quoted = (text) => `"${text.replaceAll('"', '\u201D').replaceAll('<', '\u2039').replaceAll('>', '\u203A')}"`

/** ISO 8601 with an offset, or null. */
export const isoTime = (ms) => (Number.isFinite(ms) && ms >= 0 && ms <= MAX_DATE_MS ? new Date(ms).toISOString() : null)

/** `2026-12-19 15:39 UTC`, or `unknown`. */
export const showTime = (iso) => (typeof iso === 'string' ? `${iso.slice(0, 16).replace('T', ' ')} UTC` : 'unknown')

export const showSize = (bytes) => (isCount(bytes) ? `${(bytes / (1024 * 1024)).toFixed(1)} MiB` : 'unknown')

/**
 * Warnings with registered codes only. The part after the colon can come from a
 * transcript (an attachment type), so one that is not a plain word is left out.
 * @param {{code: string, count: number}[]} warnings
 */
export function cleanWarnings(warnings) {
  const counts = new Map()
  for (const { code, count } of warnings) {
    const base = baseOf(code)
    if (!hasCode(base) || !isCount(count)) continue
    const suffix = code.slice(base.length + 1)
    const key = SUFFIX_RE.test(suffix) ? `${base}:${suffix}` : base
    // Past the limit only the base is counted, so a transcript cannot grow the list.
    const shown = counts.has(key) || counts.size < MAX_SHOWN_CODES ? key : base
    counts.set(shown, (counts.get(shown) ?? 0) + count)
  }
  return [...counts].map(([code, count]) => ({ code, count }))
}
