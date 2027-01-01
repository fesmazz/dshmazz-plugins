/**
 * The shape of an answer: `{ok: true, ...fields}` or `{ok: false, code, message}`.
 * The codes and their messages are in `codes.js`.
 */

/** A success with its fields. */
export function ok(fields = {}) {
  return { ...fields, ok: true }
}

/** A failure. Use `failure` of `codes.js`, which also gives the message. */
export function err(code, message) {
  return { ok: false, code, message }
}

/** True for a success. */
export function isOk(result) {
  return result !== null && typeof result === 'object' && result.ok === true
}
