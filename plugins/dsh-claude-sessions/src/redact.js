/**
 * Secret-shape redaction (context-reconstruction 5a; threat model T-14, AC-13,
 * AC-53, INV-7). Best effort, never a guarantee.
 *
 * `redact(text, mode)` replaces known secret shapes with `[redacted:<class>]`
 * in `mask` mode (the default, OD-2) or leaves the text unchanged and only
 * counts in `warn` mode. It returns `{ text, counts }` where `counts` is a
 * `Map<class, int>`; the matched text is never returned, logged or put in an
 * error, so a diagnostic can carry counts only (INV-7). The caller turns a
 * count into the diagnostic key `secret-masked:<class>` or `secret-found:<class>`.
 *
 * The pattern table is fixed and hand-rolled: every class is one fixed anchor
 * found with `indexOf` (case-insensitive anchors are found on a single ASCII
 * lowercase copy of the same length), then one bounded forward match. No
 * regular expression carries a quantifier, and there is no backtracking or
 * alternation, so the whole pass is linear in the input length (AC-53). A pass
 * ends after 100,000 matches or when its time budget (200 ms default, looked at
 * between anchors) is over; the unprocessed remainder then becomes
 * `[redacted:time-budget]` in `mask` mode (failing closed) or is only counted in
 * `warn` mode. The number is the limit that counts: it is the same on every machine,
 * and ordinary text is far below it.
 *
 * The "256 KiB windows that overlap by 20 KiB" of 5a bound derived memory on
 * very long inputs. This implementation scans in a single forward pass whose
 * per-anchor budget checks are strictly more frequent than a per-window check,
 * and whose bounded forward matches (at most 16 KiB, under the 20 KiB overlap)
 * read the full source string, so no match that spans a window boundary is
 * ever lost. The observable window-overlap property is covered by
 * `redact-limits.test.js`.
 *
 * `redactShown` is what every caller uses for text that a person or a model will
 * see: it also finds the secrets that only show up in the form of the fence.
 *
 * Honest limits (5a): unknown shapes, secrets split across blocks and secrets
 * inside images pass through.
 */

import { foldCompatibility, isHidden, stripHidden } from './fence.js'

const KiB = 1024

/** Keys whose string value is itself a secret (5a `key-name` class). */
const KEY_NAME_KEYS = new Set([
  'password', 'passwd', 'secret', 'token',
  'api_key', 'apikey', 'authorization', 'access_key',
])

const isSecretKey = (name) => typeof name === 'string' && KEY_NAME_KEYS.has(asciiLower(name))

/** Assignment keywords matched case-insensitively (5a `assignment` class). */
const ASSIGNMENT_KEYWORDS = ['api_key', 'apikey', 'api-key', 'secret', 'token', 'password', 'passwd']

const PRIVATE_KEY_BEGIN = '-----BEGIN '
const PRIVATE_KEY_TAIL = 'PRIVATE KEY-----'
const PRIVATE_KEY_BEGIN_LEN = PRIVATE_KEY_BEGIN.length
const PRIVATE_KEY_TAIL_LEN = PRIVATE_KEY_TAIL.length

// Single-character class helpers (stateless; no regex, no quantifiers).
const isDigit = (c) => c >= 0x30 && c <= 0x39
const isUpper = (c) => c >= 0x41 && c <= 0x5a
const isLower = (c) => c >= 0x61 && c <= 0x7a
const isAlpha = (c) => isUpper(c) || isLower(c)
const isAlnum = (c) => isAlpha(c) || isDigit(c)
const isB64url = (c) => isAlnum(c) || c === 0x2d /* - */ || c === 0x5f /* _ */
const isPrintable = (c) => c > 0x20 && c < 0x7f
const isAwsChar = (c) => isDigit(c) || isUpper(c)
const isSlackChar = (c) => isAlnum(c) || c === 0x2d /* - */
const isGithubPatChar = (c) => isAlnum(c) || c === 0x5f /* _ */
/** Neither `/`, `?` and `#`, which end the authority of a URL, nor `@`. */
const isCredentialChar = (c) => c !== 0x2f && c !== 0x3f && c !== 0x23 && c !== 0x40
const isBearerChar = (c) =>
  isAlnum(c) || c === 0x2e /* . */ || c === 0x5f /* _ */ || c === 0x7e /* ~ */ ||
  c === 0x2b /* + */ || c === 0x2f /* / */ || c === 0x2d /* - */

function isSpace(c) {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0b || c === 0x0c || c === 0x0d
}

/**
 * Lowercase of the same length, for a search of ASCII words. Two characters would
 * break this: \u0130 gets longer and the Kelvin sign becomes an ASCII `k`.
 */
const asciiLower = (text) => withoutSign(withoutSign(text, '\u0130'), '\u212A').toLowerCase()
/** Another character in the place of each `sign`. Twice as fast as `replaceAll` for a text that is full of it. */
const withoutSign = (text, sign) => (text.includes(sign) ? text.split(sign).join('\uFFFF') : text)

/** The end of the run of characters accepted by `isChar` that starts at `from`, at most `cap`. */
function runEnd(text, from, cap, isChar) {
  const end = Math.min(text.length, cap)
  let i = from
  while (i < end && isChar(text.charCodeAt(i))) i++
  return i
}

/**
 * A matcher for one fixed, case-sensitive anchor followed by a bounded run of
 * characters accepted by `isChar` (min..max). Returns the first match at or
 * after `from`, or null. On a failed match it advances past the anchor, never
 * back, so the whole class stays linear.
 */
function charRunMatcher(anchor, isChar, minRun, maxRun, cls) {
  return function match(text, lower, from) {
    while (true) {
      const p = text.indexOf(anchor, from)
      if (p === -1) return null
      let i = p + anchor.length
      const cap = Math.min(text.length, i + maxRun)
      while (i < cap && isChar(text.charCodeAt(i))) i++
      if (i - (p + anchor.length) >= minRun) {
        return { start: p, end: i, class: cls }
      }
      from = p + anchor.length
    }
  }
}

/**
 * The same for anchors that differ in one letter: `anchor`, one of `letters`, `mark`. One
 * search for all of them, because a text of `x` only makes each search of `xox` slow.
 */
function familyMatcher(anchor, letters, mark, isChar, minRun, maxRun, cls) {
  return function match(text, lower, from) {
    for (let p = text.indexOf(anchor, from); p !== -1; p = text.indexOf(anchor, p + 1)) {
      const letter = p + anchor.length
      if (text[letter + 1] !== mark || !letters.includes(text[letter])) continue
      const end = runEnd(text, letter + 2, letter + 2 + maxRun, isChar)
      if (end - (letter + 2) >= minRun) return { start: p, end, class: cls }
    }
    return null
  }
}

/**
 * Private key: `-----BEGIN ` + a type of up to 40 `[A-Z0-9 ]` chars +
 * `PRIVATE KEY-----`, then up to 16 KiB of body, then the matching
 * `-----END ... PRIVATE KEY-----`. An unterminated block masks 4 KiB after the
 * header. The search for the END is the expensive part, so it runs for 64 headers in a
 * string; behind a later one the whole 16 KiB are masked without a search.
 *
 * `next`: behind a header without its END any text can stand, also the start of a whole
 * key of another type.
 */
const MAX_KEY_SEARCHES = 64
function privateKeyMatcher(text, lower, from, state) {
  while (true) {
    const p = text.indexOf(PRIVATE_KEY_BEGIN, from)
    if (p === -1) return null
    const a = p + PRIVATE_KEY_BEGIN_LEN
    // Bound the header scan: at most 40 type chars then the fixed tail.
    const headerWindow = text.slice(a, a + 40 + PRIVATE_KEY_TAIL_LEN)
    const rel = headerWindow.indexOf(PRIVATE_KEY_TAIL)
    if (rel === -1 || rel > 40) {
      from = p + PRIVATE_KEY_BEGIN_LEN
      continue
    }
    let typeOk = true
    for (let i = a; i < a + rel; i++) {
      const c = text.charCodeAt(i)
      if (!(isDigit(c) || isUpper(c) || c === 0x20)) { typeOk = false; break }
    }
    if (!typeOk) {
      from = p + PRIVATE_KEY_BEGIN_LEN
      continue
    }
    const type = text.slice(a, a + rel) // includes the separator space, e.g. "OPENSSH "
    const headerEnd = a + rel + PRIVATE_KEY_TAIL_LEN
    if (++state.keySearches > MAX_KEY_SEARCHES) return { start: p, end: Math.min(headerEnd + 16 * KiB, text.length), class: 'private-key', next: headerEnd }
    const endTag = `-----END ${type}${PRIVATE_KEY_TAIL}`
    const bodyWindow = text.slice(headerEnd, headerEnd + 16 * KiB + endTag.length)
    const endRel = bodyWindow.indexOf(endTag)
    if (endRel === -1) {
      // Unterminated: mask 4 KiB after the header.
      return { start: p, end: Math.min(headerEnd + 4 * KiB, text.length), class: 'private-key', next: headerEnd }
    }
    return { start: p, end: headerEnd + endRel + endTag.length, class: 'private-key', next: headerEnd }
  }
}

const JWT_PART_MIN = 10
const JWT_PART_MAX = 4096
const isJwtPart = (length) => length >= JWT_PART_MIN && length <= JWT_PART_MAX

/**
 * JWT: `eyJ` + three base64url parts of 10..4096 chars joined by `.`.
 *
 * Every `eyJ` in one run of base64url characters has the same first part's end and
 * the same second part. So the run is read once, and when it cannot be the first
 * part of a token the search goes on behind it: a text of `eyJ` only stays linear.
 */
function jwtMatcher(text, lower, from) {
  while (true) {
    const p = text.indexOf('eyJ', from)
    if (p === -1) return null
    const end1 = runEnd(text, p + 3, Infinity, isB64url)
    const end2 = text[end1] === '.' ? runEnd(text, end1 + 1, end1 + 2 + JWT_PART_MAX, isB64url) : end1
    const end3 = text[end2] === '.' && isJwtPart(end2 - end1 - 1) ? runEnd(text, end2 + 1, end2 + 1 + JWT_PART_MAX, isB64url) : end2
    if (isJwtPart(end3 - end2 - 1)) {
      // The first `eyJ` from which the first part is short enough.
      const start = text.indexOf('eyJ', Math.max(p, end1 - JWT_PART_MAX))
      if (start !== -1 && start < end1 && isJwtPart(end1 - start)) return { start, end: end3, class: 'jwt', next: end2 + 1 }
    }
    from = end1
  }
}

/** Bearer token: `Bearer` (any case) + space + 20..2048 `[A-Za-z0-9._~+/-]`. */
function bearerMatcher(text, lower, from) {
  while (true) {
    const p = lower.indexOf('bearer', from)
    if (p === -1) return null
    if (text[p + 6] !== ' ') { from = p + 1; continue }
    let i = p + 7
    const cap = Math.min(text.length, p + 7 + 2048)
    while (i < cap && isBearerChar(text.charCodeAt(i))) i++
    if (i - (p + 7) < 20) { from = p + 1; continue }
    return { start: p, end: i, class: 'bearer' }
  }
}

/** URL credentials: `scheme://user:password@` — only the password is masked. */
function urlCredentialsMatcher(text, lower, from) {
  while (true) {
    const p = text.indexOf('://', from)
    if (p === -1) return null
    // The user and the password end at the first `@`; a host without them at the first `/`, `?` or `#`.
    const end = runEnd(text, p + 3, p + 3 + 4096, isCredentialChar)
    const colon = text.slice(p + 3, end).indexOf(':')
    const start = p + 3 + colon + 1
    if (text[end] === '@' && end < p + 3 + 4096 && colon !== -1 && start < end) return { start, end, class: 'url-credentials' }
    from = p + 3
  }
}

const MIN_VALUE = 8
const MAX_VALUE = 256

/** True when the character at `i`, of `length` units, is one that a reader sees. */
function isSeen(text, i, length) {
  const c = text.charCodeAt(i)
  if (isPrintable(c)) return true
  // The ideographs and syllables, which are most of the other text, need no search.
  if (c >= 0x3400 && c <= 0xd7ff) return true
  return !isHidden(text.slice(i, i + length))
}

/**
 * The end of a value: at a space, at the closing quote or behind 256 characters. Only
 * the seen ones count, and one of two units counts once. Otherwise hidden characters,
 * or the two units of a mathematical letter, would use the length up and leave the rest
 * of a short password in view.
 */
function valueRunEnd(text, from, quote) {
  let i = from
  for (let seen = 0; i < text.length && seen < MAX_VALUE;) {
    if (isSpace(text.charCodeAt(i)) || text[i] === quote) break
    const length = text.codePointAt(i) > 0xffff ? 2 : 1
    if (isSeen(text, i, length)) seen++
    i += length
  }
  return i
}

/** True when 8 or more units stand before the end of the value. */
function isLongEnough(text, from, quote) {
  return runEnd(text, from, from + MIN_VALUE, (c) => !isSpace(c) && c !== quote?.charCodeAt(0)) - from === MIN_VALUE
}

/**
 * Assignment: a name containing one of the keywords (any case) followed by `=`
 * or `:`, an optional quote, then 8..256 non-space characters (`valueRunEnd`). Only the
 * value is masked. Each keyword is a separate matcher so the per-keyword `indexOf`
 * cursor stays linear even on "TOKEN without =" inputs.
 *
 * The match has `endOf` in the place of `end`. A value can hold any number of hidden
 * characters, and several keywords can stand before the same ones, so its end is looked
 * for only when the match is taken: then no part of the text is read twice.
 * @param {{isValue: Function, endOf: Function}} value - both of `(text, start, quote)`.
 */
function assignmentMatcher(keyword, cls, { isValue, endOf }) {
  return function match(text, lower, from) {
    while (true) {
      const p = lower.indexOf(keyword, from)
      if (p === -1) return null
      const after = p + keyword.length
      const sep = text[after]
      if (sep !== '=' && sep !== ':') { from = p + 1; continue }
      const opening = text[after + 1]
      const quote = opening === '"' || opening === "'" ? opening : undefined
      const vStart = quote === undefined ? after + 1 : after + 2
      if (!isValue(text, vStart, quote)) { from = p + 1; continue }
      return { start: vStart, endOf: () => endOf(text, vStart, quote), class: cls }
    }
  }
}

const PLACEHOLDER = '[redacted:'

/**
 * The end of a value whose assignment shows only in the folded text. Chinese, Japanese
 * and Korean write a fullwidth colon without a space, so the prose after the word
 * `token` would look like a value. Only the ASCII signs at its start can be one: 8 or
 * more, with a digit unless the value ends with them, because a single word in such
 * prose has none.
 */
function foldedValueEnd(text, start, quote) {
  const own = runEnd(text, start, start + MAX_VALUE, (c) => isPrintable(c) && c !== quote?.charCodeAt(0))
  if (own - start < MIN_VALUE || text.startsWith(PLACEHOLDER, start)) return -1
  const isWhole = own === text.length || own - start === MAX_VALUE || isSpace(text.charCodeAt(own)) || text[own] === quote
  return isWhole || runEnd(text, start, own, (c) => !isDigit(c)) < own ? own : -1
}

const anyApiKey = charRunMatcher('sk-', isB64url, 20, 200, 'api-key')

/**
 * In a name, `sk-` counts only at the start of a word: `mcp__task-master-ai__get_tasks`
 * is no key.
 */
function apiKeyMatcher(text, lower, from, { isName }) {
  while (true) {
    const found = anyApiKey(text, lower, from)
    if (found === null || !isName || found.start === 0 || !isAlnum(text.charCodeAt(found.start - 1))) return found
    from = found.start + 'sk-'.length
  }
}

/**
 * The fixed pattern table: one matcher per anchor (a class may hold several
 * anchors). `maxForward` is the largest forward scan the matcher can make,
 * used by the bounds check and documented for the AC-53 "no unbounded
 * quantifier" test; for `jwt` it is that of one part, and a longer run is read once; for
 * `assignment` it counts the characters that are seen, and hidden ones are read once.
 * The order is the order the classes appear in 5a.
 */
const TOKEN_PATTERNS = [
  { class: 'private-key', maxForward: 16 * KiB, match: privateKeyMatcher },
  { class: 'aws-key-id', maxForward: 16, match: charRunMatcher('AKIA', isAwsChar, 16, 16, 'aws-key-id') },
  { class: 'aws-key-id', maxForward: 16, match: charRunMatcher('ASIA', isAwsChar, 16, 16, 'aws-key-id') },
  { class: 'github-token', maxForward: 255, match: familyMatcher('gh', 'pousr', '_', isAlnum, 36, 255, 'github-token') },
  { class: 'github-token', maxForward: 255, match: charRunMatcher('github_pat_', isGithubPatChar, 22, 255, 'github-token') },
  { class: 'slack-token', maxForward: 200, match: familyMatcher('xox', 'abprs', '-', isSlackChar, 10, 200, 'slack-token') },
  { class: 'api-key', maxForward: 200, match: apiKeyMatcher },
  { class: 'google-key', maxForward: 35, match: charRunMatcher('AIza', isB64url, 35, 35, 'google-key') },
  { class: 'jwt', maxForward: 4096, match: jwtMatcher },
  { class: 'bearer', maxForward: 2048, match: bearerMatcher },
  { class: 'url-credentials', maxForward: 4096, match: urlCredentialsMatcher },
]
const assignments = (value) => ASSIGNMENT_KEYWORDS.map((kw) => ({ class: 'assignment', maxForward: MAX_VALUE, match: assignmentMatcher(kw, 'assignment', value) }))
const PATTERNS = [...TOKEN_PATTERNS, ...assignments({ isValue: isLongEnough, endOf: valueRunEnd })]
const FOLDED_ASSIGNMENTS = assignments({ isValue: (...at) => foldedValueEnd(...at) !== -1, endOf: foldedValueEnd })
/** For a text without an open secret: what only its shown form can have. */
const SPLIT_PATTERNS = [...TOKEN_PATTERNS, ...FOLDED_ASSIGNMENTS]

/**
 * Frozen per-class forward-scan bound, for the AC-53 "no unbounded quantifier"
 * test. `key-name` has no forward scan (it masks the whole value), so its bound
 * is 0.
 */
export const PATTERN_BOUNDS = Object.freeze({
  ...Object.fromEntries(
    [...new Set(PATTERNS.map((p) => p.class))].map((cls) => [
      cls,
      Math.max(...PATTERNS.filter((p) => p.class === cls).map((p) => p.maxForward)),
    ]),
  ),
  'key-name': 0,
})

/** The class of a text that was not searched to its end. */
const TIME_BUDGET = 'time-budget'

const DEFAULTS = {
  timeBudgetMs: 200,
  now: () => Date.now(),
}

/**
 * Matches in one pass. Each costs about half a microsecond in every pass, and its
 * placeholder is often longer than the secret, so their number decides how long hostile
 * text takes. 100,000 in a line of 4 MiB are one in 42 bytes.
 */
const MAX_MATCHES = 100_000
/**
 * Matches between two looks at the clock. A text with fewer never meets it, because the
 * searches without a match take as long as the text and the machine make them.
 */
const MATCHES_PER_LOOK = 1024

/**
 * Redact known secret shapes from one string.
 * @param {string} text - text to scan.
 * @param {'mask' | 'warn'} mode - `mask` replaces matches; `warn` only counts.
 * @param {{keyName?: string, isName?: boolean, timeBudgetMs?: number, now?: () => number}} [options]
 *   `keyName` is the tool-input key under which `text` sits (5a `key-name`);
 *   `isName` says that `text` is the name of a tool or a model; `timeBudgetMs` and `now` are injectable for the deterministic budget test.
 * @returns {{text: string, counts: Map<string, number>}}
 */
export function redact(text, mode, options = {}) {
  return redactWith(PATTERNS, text, mode, options)
}

/** `redact` with a part of the pattern table. */
function redactWith(patterns, text, mode, options) {
  const mask = mode !== 'warn' // anything other than "warn" fails closed to "mask"
  const timeBudgetMs = options.timeBudgetMs === undefined ? DEFAULTS.timeBudgetMs : options.timeBudgetMs
  const now = typeof options.now === 'function' ? options.now : DEFAULTS.now

  if (typeof text !== 'string') text = ''
  const counts = new Map()

  // `key-name`: the whole value is a secret; nothing else in it needs scanning.
  if (isSecretKey(options.keyName)) {
    counts.set('key-name', 1)
    return { text: mask ? '[redacted:key-name]' : text, counts }
  }

  const deadline = Number.isFinite(timeBudgetMs) ? now() + timeBudgetMs : Infinity
  const lower = (options.lowerOf ?? asciiLower)(text)
  const len = text.length
  const state = { keySearches: 0, isName: options.isName === true }

  // Per-matcher cursor: undefined = uncomputed, null = no more matches, else the
  // next candidate. Memoizing each anchor's `indexOf` keeps the pass linear.
  const cursors = new Array(patterns.length)

  let out = ''
  let lastOut = 0
  let scan = 0
  let timedOut = false
  const find = (k, from) => patterns[k].match(text, lower, from, state)
  const count = (cls) => counts.set(cls, (counts.get(cls) ?? 0) + 1)

  for (let matches = 0; scan < len; matches++) {
    if (matches === MAX_MATCHES || (matches % MATCHES_PER_LOOK === 0 && now() > deadline)) { timedOut = true; break }

    let best = null
    for (let k = 0; k < patterns.length; k++) {
      let cand = cursors[k]
      if (cand === undefined || (cand !== null && cand.start < scan)) {
        cand = cursors[k] = find(k, scan)
      }
      if (cand !== null && cand.start >= scan && (best === null || cand.start < best.start)) best = cand
    }
    if (best === null) break
    count(best.class)
    const end = endWithTokens(patterns, cursors, best.end ?? best.endOf(), find, count)

    if (mask) {
      out += text.slice(lastOut, best.start) + `[redacted:${best.class}]`
      lastOut = end
    }
    scan = end
  }

  if (timedOut) counts.set(TIME_BUDGET, 1)
  if (mask) {
    if (timedOut) {
      out += text.slice(lastOut, scan) + `[redacted:${TIME_BUDGET}]`
    } else {
      out += text.slice(lastOut)
    }
    return { text: out, counts }
  }
  return { text, counts }
}

/** No anchor is longer. */
const MAX_ANCHOR = 12
/**
 * Where the next token of the same class can start that ends behind this one. Its anchor
 * is at the end of the match, where the run of this one stopped, as in `ghp_...ghp_...`.
 * A JWT and a private key name the place themselves (`next`). To look from `start` would read long runs again.
 */
const nextStart = ({ start, end, next = end - MAX_ANCHOR }) => Math.max(start + 1, next)

/**
 * The end of a match, moved on by every token that starts inside it and ends behind it.
 * The value of `secret=b"-----BEGIN RSA PRIVATE KEY-----` ends at the first space, and
 * without this the rest of the key would stay in view. An assignment moves nothing: its
 * value is cut at a length in any case. The cursors only go on, so every token is
 * read once or twice.
 * @param {(cls: string) => void} count - called with the class of each such token.
 */
function endWithTokens(patterns, cursors, end, find, count) {
  for (let k = 0; k < patterns.length; k++) {
    if (patterns[k].class === 'assignment') continue
    while (cursors[k] !== null && cursors[k].start < end) {
      if (cursors[k].end > end) {
        end = cursors[k].end
        count(patterns[k].class)
        k = -1 // The new part can hold the start of a token of any class.
        break
      }
      cursors[k] = find(k, nextStart(cursors[k]))
    }
  }
  return end
}

/** Only these characters are the same in every form of a text. */
const NOT_PLAIN = /[^\t\n\r -~]/

/** A text as the fence gives it: look-alikes folded, hidden characters gone. */
const shownForm = (text) => (NOT_PLAIN.test(text) ? stripHidden(foldCompatibility(text)) : text)

/**
 * How long a shown form may be. One character can become 18, and then every pass reads
 * many times the text. Three times the text is as much as a text has that is nothing but
 * ellipses or fractions; a short one may have more.
 */
const maxShownLength = (text) => 3 * text.length + 64 * KiB

/** `asciiLower` that remembers, because several passes read the same text. */
function rememberLower() {
  const known = new Map()
  return (text) => {
    if (!known.has(text)) known.set(text, asciiLower(text))
    return known.get(text)
  }
}

/** The shown form, or null when it is too long to be searched. */
function searchableForm(text) {
  if (!NOT_PLAIN.test(text)) return text
  const folded = foldCompatibility(text)
  return folded.length > maxShownLength(text) ? null : stripHidden(folded)
}

const isCut = ({ counts }) => counts.has(TIME_BUDGET)
const isClean = ({ counts }) => counts.size === 0
const hasAssignment = ({ counts }) => counts.has('assignment')

/**
 * The open secrets masked; in the shown form when masking the text as it stands leaves a
 * token in view. `plainShown` is the shown form of `plain.text`.
 */
function maskOpen(text, shown, plain, plainShown, options) {
  const folded = redactWith(TOKEN_PATTERNS, shown, 'mask', options)
  if (isClean(folded) || isCut(folded)) return isCut(folded) ? folded : plain
  // Without an assignment the first pass found the tokens and nothing else.
  const tokens = hasAssignment(plain) ? redactWith(TOKEN_PATTERNS, text, 'mask', options) : plain
  const isEnough = (tokens === plain ? plainShown : shownForm(tokens.text)) === folded.text
  return isEnough ? plain : redact(shown, 'mask', options)
}

/**
 * `redactShown` in the mode `mask` for a text that has another shown form. The result is
 * cut as soon as one of its passes was: what the later ones would find is not known.
 */
function maskShown(text, shown, options) {
  const plain = redact(text, 'mask', options)
  if (isCut(plain)) return plain
  if (isClean(plain)) {
    const split = redactWith(SPLIT_PATTERNS, shown, 'mask', options)
    return isClean(split) ? plain : split
  }
  const plainShown = shownForm(plain.text)
  const open = maskOpen(text, shown, plain, plainShown, options)
  if (isCut(open)) return open
  // The other result of `maskOpen` is in the shown form.
  const split = redactWith(FOLDED_ASSIGNMENTS, open === plain ? plainShown : open.text, 'mask', options)
  return isClean(split) ? open : { text: split.text, counts: sumOf(open.counts, split.counts) }
}

/**
 * The masked text, in one pass more when a limit was reached. That pass is over the shown
 * form with every pattern, so what stands before its own cut holds no secret of either form.
 */
function maskWithin(text, shown, options) {
  if (shown === null) return { text: `[redacted:${TIME_BUDGET}]`, counts: new Map([[TIME_BUDGET, 1]]) }
  const masked = maskShown(text, shown, options)
  return isCut(masked) ? redact(shown, 'mask', options) : masked
}

const sumOf = (a, b) => new Map([...a, ...b].map(([cls]) => [cls, (a.get(cls) ?? 0) + (b.get(cls) ?? 0)]))

/**
 * `redact` for text that is fenced or shown. A hidden character or a look-alike can
 * split a secret, and then the pass over the text as it stands does not see what
 * the fence, or a reader, puts together again. So the shown form is searched too.
 *
 * A text keeps its own form, also one with secrets that stand in it openly. Only
 * when masking it would leave a secret in its shown form is the masked shown form
 * the result. An assignment that only the shown form has is checked more strictly,
 * because ordinary text can look like one (`foldedValueEnd`).
 *
 * The cost of all passes together is limited by counts and not by one clock: the number
 * of matches and the length of the shown form. A clock would also stop ordinary long text
 * on a slow machine. Each pass keeps its own time budget as a last limit, and the first
 * one that reaches a limit ends the work (`maskWithin`).
 * @param {string} text
 * @param {'mask' | 'warn'} mode
 * @param {{keyName?: string, isName?: boolean, timeBudgetMs?: number, now?: () => number}} [options] - of `redact`.
 * @returns {{text: string, counts: Map<string, number>}}
 */
export function redactShown(text, mode, { keyName, ...options } = {}) {
  const own = { ...options, keyName: typeof keyName === 'string' ? shownForm(keyName) : undefined }
  if (typeof text !== 'string' || isSecretKey(own.keyName)) return redact(text, mode, own)
  const shown = searchableForm(text)
  if (shown === text) return redact(text, mode, own)
  const masked = maskWithin(text, shown, { ...own, lowerOf: rememberLower() })
  return mode === 'warn' ? { text, counts: masked.counts } : masked
}
