/**
 * The authority fence (context-reconstruction section 8; threat model TB2,
 * AC-08, AC-09, AC-56).
 *
 * `fence` wraps a non-user string (a notice, the compaction summary, a tool
 * note, link or peer text) in a labelled block so the model sees it as quoted
 * data from another system, never as an instruction with authority:
 *
 *     <imported-quote kind="<kind>" id="<h12>">
 *     <neutralized, escaped text>
 *     </imported-quote-<h12>>
 *
 * The closing tag embeds `h12`, the first 12 hex characters of SHA-256 of the
 * unescaped text, so text cannot carry the closing tag of its own fence. On
 * top of that the text is neutralized before escaping: NFKC normalization
 * turns fullwidth and compatibility forms into their ASCII equivalents;
 * format and default-ignorable characters (zero-width, bidi, variation
 * selectors, tags, fillers), NUL and the ANSI escape introducer are removed,
 * except where they shape an emoji or a word; then every fence tag name, provider
 * chat-template marker and a leading fake role header is escaped by inserting `\`. This is a model-side
 * convention: it fixes structure, it cannot force the model to ignore quoted
 * instructions (threat model R-2).
 */

import { createHash } from 'node:crypto'
import { normalizeUnicode } from './text.js'

/** Format characters that are shown: number, verse and abbreviation signs. */
const VISIBLE_SIGNS = '\\u{600}-\\u{605}\\u{6DD}\\u{70F}\\u{890}\\u{891}\\u{8E2}\\u{110BD}\\u{110CD}'

/** Scripts in which a joiner between two letters changes how a word is written. */
const JOINING_SCRIPTS = [
  'Arabic', 'Syriac', 'Nko', 'Mongolian', 'Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati', 'Oriya', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Sinhala', 'Khmer', 'Myanmar',
]
/** A character of those scripts that is shown itself. */
const JOINED = `(?!\\p{Default_Ignorable_Code_Point})[${JOINING_SCRIPTS.map((script) => `\\p{Script_Extensions=${script}}`).join('')}]`
const EMOJI = '\\p{Extended_Pictographic}'

const asTags = (name) => [...name].map((letter) => String.fromCodePoint(0xE0000 + letter.charCodeAt(0))).join('')

/**
 * Hidden characters that do visible work where they stand. Each needs a visible
 * neighbour that is not ASCII, or stands in a keycap, and every escaped pattern is
 * ASCII, so none of them can split a tag name, marker or role header.
 */
const KEPT = [
  // The presentation of an emoji, and keycaps.
  `(?<=${EMOJI})[\\uFE0E\\uFE0F]`, '(?<=[0-9#*])\\uFE0F(?=\\u20E3)',
  // The joiner of an emoji sequence.
  `(?<=${EMOJI}[\\uFE0F\\p{Emoji_Modifier}]?)\\u200D(?=${EMOJI})`,
  // The joiners inside a word.
  `(?<=${JOINED})[\\u200C\\u200D](?=${JOINED})`,
  // The three flags written with tags. Any other tag text would be a hidden message.
  `(?<=\\u{1F3F4})(?:${['gbeng', 'gbsct', 'gbwls'].map(asTags).join('|')})\\u{E007F}`,
].join('|')

// Every character that is not shown: the Unicode format characters (zero-width
// and bidi controls, context-reconstruction 8) and the default-ignorable ones, by
// property and not by list, so that none can hide a tag name. Plus NUL (section
// 8) and ESC, the ANSI escape introducer (threat model AC-09/T-10: C0 controls
// that would otherwise reach a terminal are neutralized here).
const HIDDEN = `(?![${VISIBLE_SIGNS}])[\\p{Cf}\\p{Default_Ignorable_Code_Point}\\u{0}\\u{1B}]`
// A kept one is such a character too. The check of it comes first, because the patterns
// of `KEPT` are slow and nearly every character of a text is visible.
const HIDDEN_RE = new RegExp(`(?=${HIDDEN})(?:(${KEPT})|[^])`, 'gu')

/** The text without the characters that a reader cannot see. A function in place of `$1`
 * would be called for each of them, which takes three times as long. */
export const stripHidden = (text) => text.replace(HIDDEN_RE, '$1')

const HIDDEN_CHARACTER = new RegExp(`^${HIDDEN}$`, 'u')
/** True for one character that is not shown, also where `stripHidden` would keep it. */
export const isHidden = (character) => HIDDEN_CHARACTER.test(character)

const KIND_RE = /^[a-z-]{1,24}$/

/** The form in which the fence gives a text: a look-alike of an ASCII sign becomes that sign. */
export const foldCompatibility = (text) => normalizeUnicode(text, 'NFKC')

/** Fence tag names whose leading `<` is escaped (case-insensitive, any
 * whitespace or `/` after `<` covers closing and spaced forms). */
const FENCE_TAG_RE = /<(?=[\s/]*(?:imported-quote|system-reminder|compacted-summary))/gi

/**
 * Neutralize look-alike delimiters in one pass over the NFKC-normalized,
 * control-stripped text. Each escape inserts `\` right after the opening
 * delimiter (or before the colon of a role header), breaking the adjacency a
 * naive scanner would match; the raw tag, marker or header can no longer be
 * read back out of the fenced text.
 * @param {string} text - already normalized and control-stripped.
 * @returns {string} the escaped text.
 */
function escapeTags(text) {
  let out = text
  // Fence tag names: break "<" + name by inserting "\" after "<" (opening,
  // closing, spaced and fullwidth forms).
  out = out.replace(FENCE_TAG_RE, '<\\')
  // Provider chat-template control tokens: break "<|", "|>", "[INST]" and the
  // bracket forms the same way (insert "\" after the opening character).
  out = out.replace(/<\|/g, '<\\|')
  out = out.replace(/\|>/g, '|\\>')
  out = out.replace(/\[INST\]/g, '[\\INST]')
  out = out.replace(/\[\/INST\]/g, '[\\/INST]')
  out = out.replace(/<<SYS>>/g, '<\\<SYS>>')
  // Fake role headers at the start of a line, in any case and with or without
  // a space before the colon: break "word:" and "word :" so a later reader
  // cannot parse a fake role from inside quoted text.
  out = out.replace(/(^|\n)(system|assistant|user|human|developer|tool)\s*:/gi, (m, nl, word) => `${nl}${word}\\:`)
  return out
}

/**
 * Produce a labelled, non-authoritative quote for text that came from another
 * system. Pure and total: it never throws.
 * @param {string} kind - fence kind; must match `^[a-z-]{1,24}$`, else `other`.
 * @param {string} text - text to fence.
 * @param {{source?: string}} [meta] - reserved for a future source label; the
 *   fence output does not carry it today.
 * @returns {string} the fenced block.
 */
/**
 * The closing-tag id for a text, recomputable so the reader (a later work
 * package) can verify that the fence was not forged from inside the content.
 * @param {string} text - the unescaped text the fence wraps.
 * @returns {string} the first 12 hex characters of SHA-256 of the text.
 */
export function fenceHash(text) {
  const raw = typeof text === 'string' ? text : ''
  return createHash('sha256').update(raw).digest('hex').slice(0, 12)
}

export function fence(kind, text, meta) {
  void meta
  const raw = typeof text === 'string' ? text : ''
  const hash = fenceHash(raw)
  const kindName = typeof kind === 'string' && KIND_RE.test(kind) ? kind : 'other'
  const neutralized = stripHidden(foldCompatibility(raw))
  const escaped = escapeTags(neutralized)
  return `<imported-quote kind="${kindName}" id="${hash}">\n${escaped}\n</imported-quote-${hash}>`
}
