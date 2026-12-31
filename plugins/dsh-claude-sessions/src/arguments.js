/**
 * Checks for the arguments of the tools (C11; ui.md 3). DSH does not check the
 * arguments of a raw tool definition, so nothing here trusts a type.
 */

import { registerCodes } from './codes.js'
import { LOCAL_ID_PATTERN } from './format.js'
import { isValidId } from './paths.js'
import { isReference } from './references.js'
import { err, ok } from './result.js'
import { utf8ByteLength } from './text.js'

registerCodes('ui-arguments', {
  'bad-arguments': 'error',
  'unknown-argument': 'warning',
})

const MAX_TEXT_BYTES = 2048
const MAX_QUERY_CHARS = 200
/** Linked ids in one argument; more cannot be in a preview. */
const MAX_LINKED_IDS = 1000
const NAME_RE = /^[A-Za-z0-9_-]{1,40}$/
const MAX_NAMES = 10
const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isText = (value) => typeof value === 'string' && utf8ByteLength(value) <= MAX_TEXT_BYTES
const isInt = (min, max) => (value) => Number.isSafeInteger(value) && value >= min && value <= max
const isLocalId = (value) => typeof value === 'string' && LOCAL_ID_PATTERN.test(value)
const isLocalIds = (value) => Array.isArray(value) && value.length <= MAX_LINKED_IDS && value.every(isLocalId) && new Set(value).size === value.length
const isPath = (value) => isText(value) && value.startsWith('/') && !value.includes('\0')
const isBoolean = (value) => typeof value === 'boolean'
const byLocalId = (isValue) => (value) => isRecord(value) && Object.keys(value).length <= MAX_LINKED_IDS &&
  Object.entries(value).every(([key, item]) => isLocalId(key) && isValue(item))

/** Each argument: its check and what the message asks for. */
const ARGUMENTS = Object.freeze({
  session: [(value) => isText(value) && isReference(value), 'a reference from the list, such as "L1-ab12#2"'],
  query: [(value) => typeof value === 'string' && value.length <= MAX_QUERY_CHARS, 'text of at most 200 characters'],
  limit: [isInt(1, 50), 'a whole number from 1 to 50'],
  offset: [isInt(0, Number.MAX_SAFE_INTEGER), 'a whole number from 0'],
  cwd: [isPath, 'an absolute path'],
  window: [isInt(1000, 1000000), 'a whole number of tokens from 1000 to 1000000'],
  rules: [(value) => value === 'on' || value === 'off', '"on" or "off"'],
  reimport: [isBoolean, 'true or false'],
  children: [isLocalIds, 'a list of different local ids'],
  cwds: [byLocalId(isPath), 'an object of local id to absolute path'],
  map: [byLocalId(isValidId), 'an object of local id to transcript uuid'],
  linkedIds: [(value) => isLocalIds(value) && value.length > 0, 'a list of different local ids'],
  linkedId: [isLocalId, 'one local id'],
  before: [(value) => isText(value) && value !== '', 'the `nextBefore` of an earlier page'],
  previewToken: [(value) => typeof value === 'string' && TOKEN_RE.test(value), 'the token of a preview'],
})

/** The arguments of `claude_sessions_links_read`. Its `limit` counts lines, and
 * `links.readLines` caps it. */
export const READ_ARGUMENTS = Object.freeze({
  names: ['linkedId', 'before', 'limit', 'query'],
  checks: { limit: [isInt(1, Number.MAX_SAFE_INTEGER), 'a whole number from 1'], query: [(value) => ARGUMENTS.query[0](value) && value.trim() !== '', 'words of at most 200 characters'] },
})

/**
 * Check the arguments of one call.
 * @param {unknown} raw
 * @param {{names: string[], required?: string[], checks?: object}} spec - the arguments the tool
 *   has; `checks` replaces the check of some of them.
 * @returns {object} Result of `{values, warnings}`. An argument that is `null`
 *   counts as missing; one that the tool does not have is ignored and named in a warning.
 */
export function readArguments(raw, { names, required = [], checks = {} }) {
  if (!isRecord(raw ?? {})) return err('bad-arguments', 'The arguments must be an object.')
  const given = Object.entries(raw ?? {}).filter(([, value]) => value !== undefined && value !== null)
  const values = {}
  const unknown = []
  for (const [name, value] of given) {
    if (!names.includes(name)) {
      unknown.push(name)
      continue
    }
    const [isValid, wanted] = checks[name] ?? ARGUMENTS[name]
    if (!isValid(value)) return err('bad-arguments', `\`${name}\` must be ${wanted}.`)
    values[name] = value
  }
  const missing = required.find((name) => !Object.hasOwn(values, name))
  if (missing !== undefined) return err('bad-arguments', `\`${missing}\` is required: ${ARGUMENTS[missing][1]}.`)
  const shownNames = unknown.filter((name) => NAME_RE.test(name)).slice(0, MAX_NAMES)
  return ok({ values, warnings: unknown.length > 0 ? [{ code: 'unknown-argument', count: unknown.length, names: shownNames }] : [] })
}
