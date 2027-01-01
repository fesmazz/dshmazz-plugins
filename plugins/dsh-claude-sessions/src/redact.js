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
const isBearerChar = (c) =>
  isAlnum(c) || c === 0x2e /* . */ || c === 0x5f /* _ */ || c === 0x7e /* ~ */ ||
  c === 0x2b /* + */ || c === 0x2f /* / */ || c === 0x2d /* - */

function isSpace(c) {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0b || c === 0x0c || c === 0x0d
}

/** ASCII-only lowercase, length-preserving (A-Z -> a-z, everything else kept). */
function asciiLower(text) {
  return text.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x20))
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

/**
 * JWT: `eyJ` + three base64url parts of 10..4096 chars joined by `.`. Each
 * part scan is bounded, so a long `eyJ` run stays linear.
 */
function jwtMatcher(text, lower, from) {
  while (true) {
    const p = text.indexOf('eyJ', from)
    if (p === -1) return null
    let i = p + 3
    const p1cap = Math.min(text.length, p + 4096)
    while (i < p1cap && isB64url(text.charCodeAt(i))) i++
    if (i - p < 10 || text[i] !== '.') { from = p + 3; continue }
    let j = i + 1
    const p2cap = Math.min(text.length, j + 4096)
    while (j < p2cap && isB64url(text.charCodeAt(j))) j++
    if (j - (i + 1) < 10 || text[j] !== '.') { from = p + 3; continue }
    let k = j + 1
    const p3cap = Math.min(text.length, k + 4096)
    while (k < p3cap && isB64url(text.charCodeAt(k))) k++
    if (k - (j + 1) < 10) { from = p + 3; continue }
    return { start: p, end: k, class: 'jwt' }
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
    const a = p + 3
    const cap = Math.min(text.length, a + 4096)
    const authority = text.slice(a, cap)
    let authorityEnd = authority.length
    for (let i = 0; i < authority.length; i++) {
      const c = authority[i]
      if (c === '/' || c === '?' || c === '#') { authorityEnd = i; break }
    }
    const atRel = authority.indexOf('@')
    if (atRel === -1 || atRel >= authorityEnd) { from = p + 3; continue }
    const colonRel = authority.indexOf(':')
    if (colonRel === -1 || colonRel >= atRel) { from = p + 3; continue }
    const passStart = a + colonRel + 1
    if (passStart >= a + atRel) { from = p + 3; continue } // empty password
    return { start: passStart, end: a + atRel, class: 'url-credentials' }
  }
}

/**
 * Assignment: a name containing one of the keywords (any case) followed by `=`
 * or `:`, an optional quote, then 8..256 non-space characters. Only the value
 * is masked. Each keyword is a separate matcher so the per-keyword `indexOf`
 * cursor stays linear even on "TOKEN without =" inputs.
 */
function assignmentMatcher(keyword, cls) {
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
      return { start: vStart, end: i, class: cls }
    }
  }
}

/**
 * The fixed pattern table: one matcher per anchor (a class may hold several
 * anchors). `maxForward` is the largest forward scan the matcher can make,
 * used by the bounds check and documented for the AC-53 "no unbounded
 * quantifier" test. The order is the order the classes appear in 5a.
 */
const PATTERNS = [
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
  { class: 'api-key', maxForward: 200, match: charRunMatcher('sk-', isB64url, 20, 200, 'api-key') },
  { class: 'google-key', maxForward: 35, match: charRunMatcher('AIza', isB64url, 35, 35, 'google-key') },
  { class: 'jwt', maxForward: 4096, match: jwtMatcher },
  { class: 'bearer', maxForward: 2048, match: bearerMatcher },
  { class: 'url-credentials', maxForward: 4096, match: urlCredentialsMatcher },
  ...ASSIGNMENT_KEYWORDS.map((kw) => ({ class: 'assignment', maxForward: 256, match: assignmentMatcher(kw, 'assignment') })),
]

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
 * @param {{keyName?: string, timeBudgetMs?: number, now?: () => number}} [options]
 *   `keyName` is the tool-input key under which `text` sits (5a `key-name`);
 *   `timeBudgetMs` and `now` are injectable for the deterministic budget test.
 * @returns {{text: string, counts: Map<string, number>}}
 */
export function redact(text, mode, options = {}) {
  const mask = mode !== 'warn' // anything other than "warn" fails closed to "mask"
  const timeBudgetMs = options.timeBudgetMs === undefined ? DEFAULTS.timeBudgetMs : options.timeBudgetMs
  const now = typeof options.now === 'function' ? options.now : DEFAULTS.now

  if (typeof text !== 'string') text = ''
  const counts = new Map()

  // `key-name`: the whole value is a secret; nothing else in it needs scanning.
  if (typeof options.keyName === 'string' && KEY_NAME_KEYS.has(asciiLower(options.keyName))) {
    counts.set('key-name', 1)
    return { text: mask ? '[redacted:key-name]' : text, counts }
  }

  const deadline = Number.isFinite(timeBudgetMs) ? now() + timeBudgetMs : Infinity
  const lower = asciiLower(text)
  const len = text.length
  const state = { privateKeyAttempts: 0 }

  // Per-matcher cursor: undefined = uncomputed, null = no more matches, else the
  // next candidate. Memoizing each anchor's `indexOf` keeps the pass linear.
  const cursors = new Array(PATTERNS.length)

  let out = ''
  let lastOut = 0
  let scan = 0
  let timedOut = false

  while (scan < len) {
    if (now() > deadline) { timedOut = true; break }

    let best = null
    for (let k = 0; k < PATTERNS.length; k++) {
      let cand = cursors[k]
      if (cand === undefined || (cand !== null && cand.start < scan)) {
        cand = cursors[k] = PATTERNS[k].match(text, lower, scan, state)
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

const totalOf = (counts) => [...counts.values()].reduce((sum, count) => sum + count, 0)

/**
 * `redact` for text that is fenced or shown. A hidden character or a look-alike can
 * split a secret, and then the pass over the text as it stands does not see what
 * the fence, or a reader, puts together again. So the shown form is searched too.
 *
 * A text keeps its own form, also one with secrets that stand in it openly. Only
 * when masking it would leave a secret in its shown form is the masked shown form
 * the result.
 * @param {string} text
 * @param {'mask' | 'warn'} mode
 * @param {{keyName?: string, timeBudgetMs?: number, now?: () => number}} [options] - of `redact`.
 * @returns {{text: string, counts: Map<string, number>}}
 */
export function redactShown(text, mode, { keyName, ...options } = {}) {
  const own = { ...options, keyName: typeof keyName === 'string' ? shownForm(keyName) : undefined }
  const plain = redact(text, mode, own)
  const shown = typeof text === 'string' ? shownForm(text) : text
  if (shown === text) return plain
  const folded = redact(shown, mode, own)
  if (mode === 'warn') return { text, counts: totalOf(folded.counts) > totalOf(plain.counts) ? folded.counts : plain.counts }
  // Equal texts mean that the first pass found everything that the second one did.
  return folded.counts.size === 0 || shownForm(plain.text) === folded.text ? plain : folded
}
