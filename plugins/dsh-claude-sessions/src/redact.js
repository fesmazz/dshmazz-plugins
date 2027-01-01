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
 * alternation, so the whole pass is linear in the input length (AC-53). Each
 * string has a time budget (200 ms default) checked between anchors; when it
 * is exceeded the unprocessed remainder becomes `[redacted:time-budget]` in
 * `mask` mode (failing closed) or is only counted in `warn` mode.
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

import { foldCompatibility, stripHidden } from './fence.js'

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
const asciiLower = (text) => text.replace(/[\u0130\u212A]/g, '\uFFFF').toLowerCase()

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
 * Private key: `-----BEGIN ` + a type of up to 40 `[A-Z0-9 ]` chars +
 * `PRIVATE KEY-----`, then up to 16 KiB of body, then the matching
 * `-----END ... PRIVATE KEY-----`. An unterminated block masks 4 KiB after the
 * header. At most 8 block scans run per string (the END scan is the expensive
 * part; the cap bounds it).
 */
function privateKeyMatcher(text, lower, from, state) {
  while (true) {
    if (state.privateKeyAttempts >= 8) return null
    const p = text.indexOf(PRIVATE_KEY_BEGIN, from)
    if (p === -1) return null
    state.privateKeyAttempts++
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
    const endTag = `-----END ${type}${PRIVATE_KEY_TAIL}`
    const bodyWindow = text.slice(headerEnd, headerEnd + 16 * KiB + endTag.length)
    const endRel = bodyWindow.indexOf(endTag)
    if (endRel === -1) {
      // Unterminated: mask 4 KiB after the header.
      return { start: p, end: Math.min(headerEnd + 4 * KiB, text.length), class: 'private-key' }
    }
    return { start: p, end: headerEnd + endRel + endTag.length, class: 'private-key' }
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
      if (start !== -1 && start < end1 && isJwtPart(end1 - start)) return { start, end: end3, class: 'jwt' }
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

/**
 * Assignment: a name containing one of the keywords (any case) followed by `=`
 * or `:`, an optional quote, then 8..256 non-space characters. Only the value
 * is masked. Each keyword is a separate matcher so the per-keyword `indexOf`
 * cursor stays linear even on "TOKEN without =" inputs.
 * @param {(text: string, start: number, end: number) => number} [valueEnd] - gives
 *   another end to a value, or -1 for one that is no secret.
 */
function assignmentMatcher(keyword, cls, valueEnd = (text, start, end) => end) {
  return function match(text, lower, from) {
    while (true) {
      const p = lower.indexOf(keyword, from)
      if (p === -1) return null
      const after = p + keyword.length
      const sep = text[after]
      if (sep !== '=' && sep !== ':') { from = p + 1; continue }
      const opening = text[after + 1]
      let vStart = after + 1
      if (opening === '"' || opening === "'") vStart = after + 2
      let i = vStart
      const cap = Math.min(text.length, vStart + 256)
      while (i < cap && !isSpace(text.charCodeAt(i))) {
        if ((opening === '"' || opening === "'") && text[i] === opening) break
        i++
      }
      if (i - vStart < 8) { from = p + 1; continue }
      const end = valueEnd(text, vStart, i)
      if (end === -1) { from = p + 1; continue }
      return { start: vStart, end, class: cls }
    }
  }
}

const PLACEHOLDER = '[redacted:'
const isPrintable = (c) => c > 0x20 && c < 0x7f

/**
 * The end of a value whose assignment shows only in the folded text. Chinese, Japanese
 * and Korean write a fullwidth colon without a space, so the prose after the word
 * `token` would look like a value. Only the ASCII signs at its start can be one: 8 or
 * more, with a digit unless the value ends with them, because a single word in such
 * prose has none.
 */
function foldedValueEnd(text, start, end) {
  const own = runEnd(text, start, end, isPrintable)
  if (own - start < 8 || text.startsWith(PLACEHOLDER, start)) return -1
  return own === end || runEnd(text, start, own, (c) => !isDigit(c)) < own ? own : -1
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
 * quantifier" test; for `jwt` it is that of one part, and a longer run is read once.
 * The order is the order the classes appear in 5a.
 */
const TOKEN_PATTERNS = [
  { class: 'private-key', maxForward: 16 * KiB, match: privateKeyMatcher },
  { class: 'aws-key-id', maxForward: 16, match: charRunMatcher('AKIA', isAwsChar, 16, 16, 'aws-key-id') },
  { class: 'aws-key-id', maxForward: 16, match: charRunMatcher('ASIA', isAwsChar, 16, 16, 'aws-key-id') },
  { class: 'github-token', maxForward: 255, match: charRunMatcher('ghp_', isAlnum, 36, 255, 'github-token') },
  { class: 'github-token', maxForward: 255, match: charRunMatcher('gho_', isAlnum, 36, 255, 'github-token') },
  { class: 'github-token', maxForward: 255, match: charRunMatcher('ghu_', isAlnum, 36, 255, 'github-token') },
  { class: 'github-token', maxForward: 255, match: charRunMatcher('ghs_', isAlnum, 36, 255, 'github-token') },
  { class: 'github-token', maxForward: 255, match: charRunMatcher('ghr_', isAlnum, 36, 255, 'github-token') },
  { class: 'github-token', maxForward: 255, match: charRunMatcher('github_pat_', isGithubPatChar, 22, 255, 'github-token') },
  { class: 'slack-token', maxForward: 200, match: charRunMatcher('xoxa-', isSlackChar, 10, 200, 'slack-token') },
  { class: 'slack-token', maxForward: 200, match: charRunMatcher('xoxb-', isSlackChar, 10, 200, 'slack-token') },
  { class: 'slack-token', maxForward: 200, match: charRunMatcher('xoxp-', isSlackChar, 10, 200, 'slack-token') },
  { class: 'slack-token', maxForward: 200, match: charRunMatcher('xoxr-', isSlackChar, 10, 200, 'slack-token') },
  { class: 'slack-token', maxForward: 200, match: charRunMatcher('xoxs-', isSlackChar, 10, 200, 'slack-token') },
  { class: 'api-key', maxForward: 200, match: apiKeyMatcher },
  { class: 'google-key', maxForward: 35, match: charRunMatcher('AIza', isB64url, 35, 35, 'google-key') },
  { class: 'jwt', maxForward: 4096, match: jwtMatcher },
  { class: 'bearer', maxForward: 2048, match: bearerMatcher },
  { class: 'url-credentials', maxForward: 4096, match: urlCredentialsMatcher },
]
const assignments = (valueEnd) => ASSIGNMENT_KEYWORDS.map((kw) => ({ class: 'assignment', maxForward: 256, match: assignmentMatcher(kw, 'assignment', valueEnd) }))
const PATTERNS = [...TOKEN_PATTERNS, ...assignments()]
const FOLDED_ASSIGNMENTS = assignments(foldedValueEnd)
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

const DEFAULTS = {
  timeBudgetMs: 200,
  now: () => Date.now(),
}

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
  const lower = asciiLower(text)
  const len = text.length
  const state = { privateKeyAttempts: 0, isName: options.isName === true }

  // Per-matcher cursor: undefined = uncomputed, null = no more matches, else the
  // next candidate. Memoizing each anchor's `indexOf` keeps the pass linear.
  const cursors = new Array(patterns.length)

  let out = ''
  let lastOut = 0
  let scan = 0
  let timedOut = false

  while (scan < len) {
    if (now() > deadline) { timedOut = true; break }

    let best = null
    for (let k = 0; k < patterns.length; k++) {
      let cand = cursors[k]
      if (cand === undefined || (cand !== null && cand.start < scan)) {
        cand = cursors[k] = patterns[k].match(text, lower, scan, state)
      }
      if (cand !== null && cand.start >= scan && (best === null || cand.start < best.start)) best = cand
    }
    if (best === null) break

    if (mask) {
      out += text.slice(lastOut, best.start) + `[redacted:${best.class}]`
      lastOut = best.end
    }
    counts.set(best.class, (counts.get(best.class) ?? 0) + 1)
    scan = best.end
  }

  if (timedOut) counts.set('time-budget', (counts.get('time-budget') ?? 0) + 1)
  if (mask) {
    if (timedOut) {
      out += text.slice(lastOut, scan) + '[redacted:time-budget]'
    } else {
      out += text.slice(lastOut)
    }
    return { text: out, counts }
  }
  return { text, counts }
}

/** Only these characters are the same in every form of a text. */
const NOT_PLAIN = /[^\t\n\r -~]/

/** A text as the fence gives it: look-alikes folded, hidden characters gone. */
const shownForm = (text) => (NOT_PLAIN.test(text) ? stripHidden(foldCompatibility(text)) : text)

/** The open secrets masked; in the shown form when masking the text as it stands leaves a token in view. */
function maskOpen(text, shown, plain, options) {
  const folded = redactWith(TOKEN_PATTERNS, shown, 'mask', options)
  if (folded.counts.size === 0) return plain
  const tokens = redactWith(TOKEN_PATTERNS, text, 'mask', options)
  return shownForm(tokens.text) === folded.text ? plain : redact(shown, 'mask', options)
}

/** `redactShown` in the mode `mask` for a text that has another shown form. */
function maskShown(text, shown, options) {
  const plain = redact(text, 'mask', options)
  if (plain.counts.size === 0) {
    const split = redactWith(SPLIT_PATTERNS, shown, 'mask', options)
    return split.counts.size === 0 ? plain : split
  }
  const open = maskOpen(text, shown, plain, options)
  const split = redactWith(FOLDED_ASSIGNMENTS, shownForm(open.text), 'mask', options)
  return split.counts.size === 0 ? open : { text: split.text, counts: sumOf(open.counts, split.counts) }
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
 * @param {string} text
 * @param {'mask' | 'warn'} mode
 * @param {{keyName?: string, isName?: boolean, timeBudgetMs?: number, now?: () => number}} [options] - of `redact`.
 * @returns {{text: string, counts: Map<string, number>}}
 */
export function redactShown(text, mode, { keyName, ...options } = {}) {
  const own = { ...options, keyName: typeof keyName === 'string' ? shownForm(keyName) : undefined }
  const shown = typeof text === 'string' ? shownForm(text) : text
  if (shown === text || isSecretKey(own.keyName)) return redact(text, mode, own)
  const masked = maskShown(text, shown, own)
  return mode === 'warn' ? { text, counts: masked.counts } : masked
}
