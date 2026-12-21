/**
 * Typed Result helpers (architecture 5.2 rule 2).
 *
 * Every function that can fail returns either `{ ok: true, value }` or
 * `{ ok: false, code, message }`. Codes are stable, lowercase-hyphen strings
 * registered in `codes.js`; messages are fixed plugin text and never carry
 * transcript text or an absolute personal path.
 */

/** Build a success result. */
export function ok(value) {
  return { ok: true, value }
}

/** Build a typed failure. `message` is fixed text, never caller data. */
export function err(code, message) {
  return { ok: false, code, message }
}

/** True for a success result. */
export function isOk(result) {
  return result !== null && typeof result === 'object' && result.ok === true
}

/** True for a failure result. */
export function isErr(result) {
  return result !== null && typeof result === 'object' && result.ok === false
}
