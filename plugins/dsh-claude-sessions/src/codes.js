/**
 * The single registry of error, warning and info codes (ui.md section 8).
 *
 * Owner: C11. Every component registers its codes here and nowhere else.
 * Codes are stable, unique, lowercase-hyphen strings. A later package appends
 * its codes by calling `registerCodes` at module top level; the registry
 * enforces the shape and refuses a duplicate, so two components can never
 * reuse a code with a different meaning.
 *
 * To append a code, a later package adds a module-top-level call:
 *
 *     import { registerCodes } from './codes.js'
 *     registerCodes('toolmap', { 'some-code': 'error' })
 *
 * A duplicate code, a code that is not lowercase-hyphen, or an unknown kind
 * throws at load time, so a mistake is caught by `node --test` immediately.
 *
 * Derived diagnostic keys: a component may report a per-instance key by
 * appending `:<value>` to a registered base code (for example
 * `secret-masked:api-key` derives from the `secret-masked` base, and
 * `notice-dropped:peer-message` from `notice-dropped`). Such keys are not
 * registered individually; `hasCode` matches a base only, and `baseOf(code)`
 * strips the suffix so tests can check the base is registered.
 */

const CODE_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/
const KIND_VALUES = ['error', 'warning', 'info']

/** @type {Map<string, {code: string, kind: string, owner: string}>} */
const registry = new Map()

/**
 * Append codes for one component.
 * @param {string} owner - owning component id (lowercase-hyphen).
 * @param {Record<string, 'error'|'warning'|'info'>} entries - code -> kind.
 * @returns {Map<string, object>} the live registry (for chaining and tests).
 */
export function registerCodes(owner, entries) {
  if (typeof owner !== 'string' || !/^[a-z][a-z0-9-]*$/.test(owner)) {
    throw new Error(`registerCodes: owner must be a lowercase-hyphen component id, got ${JSON.stringify(owner)}`)
  }
  if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) {
    throw new Error('registerCodes: entries must be an object of code -> kind')
  }
  for (const [code, kind] of Object.entries(entries)) {
    if (!CODE_RE.test(code)) throw new Error(`registerCodes: invalid code ${JSON.stringify(code)}`)
    if (!KIND_VALUES.includes(kind)) throw new Error(`registerCodes: invalid kind for ${code}: ${JSON.stringify(kind)}`)
    if (registry.has(code)) throw new Error(`registerCodes: duplicate code ${JSON.stringify(code)}`)
    registry.set(code, Object.freeze({ code, kind, owner }))
  }
  return registry
}

/** Seed the model-contract codes (WP-02). */
registerCodes('model', {
  'model-version': 'error',
  'model-invalid': 'error',
})

/** Frozen read-only snapshot of every registered code, in registration order. */
export function listCodes() {
  return Object.freeze([...registry.values()])
}

/** Look up a code entry, or undefined. */
export function getCode(code) {
  return registry.get(code)
}

/** True when the code is registered. */
export function hasCode(code) {
  return registry.has(code)
}

/** The base of a possibly colon-suffixed derived key. */
export function baseOf(code) {
  return typeof code === 'string' ? code.split(':')[0] : code
}

/** True when the code is registered, or derives from a registered base. */
export function hasCodeOrDerived(code) {
  return registry.has(baseOf(code))
}
