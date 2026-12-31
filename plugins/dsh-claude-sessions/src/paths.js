/**
 * Shared path rules for the read seam and the instruction loader (C1 L0 leaf;
 * transcript-reader.md "Shared leaf modules", instructions-and-settings.md 2).
 *
 * One module owns these rules; no other module defines credential patterns or
 * the folder-name mapping. Pure: it imports only `format.js` and performs no
 * I/O.
 */

import { UUID_PATTERN } from './format.js'

/**
 * Credential-like segment names, matched case-insensitively as a substring on
 * a single segment (transcript-reader.md 1). The store root applies this to
 * the names below the folder key only; the `userClaude` and project roots to
 * every segment. The exact names `settings.json` and `settings.local.json`
 * are exempt because they hold permissions, not credentials.
 */
export const CREDENTIAL_NAMES = Object.freeze([
  'credentials', '.credentials', 'apikey', 'token', 'secret',
  '.key', '.pem', '.env', '.netrc', 'id_rsa', 'id_ed25519',
])

const FOLDER_KEY_RE = /^[A-Za-z0-9._-]{1,255}$/
const NAME_RE = /^[A-Za-z0-9._-]{1,128}$/
const MD_FILE_RE = /^[A-Za-z0-9._-]{1,128}\.md$/

/**
 * The Claude store folder name (transcript-format 1.1): every non-alphanumeric
 * character replaced by `-`. Lossy and never inverted. One output character per
 * UTF-16 code unit (a non-ASCII or astral character becomes one `-` per unit;
 * `Verify`).
 */
export function mapFolderName(path) {
  return typeof path === 'string' ? path.replace(/[^A-Za-z0-9]/g, '-') : ''
}

/** True when a segment matches a credential pattern (case-insensitive substring). */
export function isCredentialName(segment) {
  if (typeof segment !== 'string') return false
  const lower = segment.toLowerCase()
  return CREDENTIAL_NAMES.some((name) => lower.includes(name))
}

/** True for a store folder key: `^[A-Za-z0-9._-]{1,255}$`, not `.` or `..`. */
export function isValidFolderKey(segment) {
  return typeof segment === 'string' && segment !== '.' && segment !== '..' && FOLDER_KEY_RE.test(segment)
}

/** True for a transcript file id: a lower-case 8-4-4-4-12 uuid. */
export function isValidId(id) {
  return typeof id === 'string' && UUID_PATTERN.test(id)
}

/** True for a store segment name: `^[A-Za-z0-9._-]{1,128}$`. */
export function isValidName(segment) {
  return typeof segment === 'string' && NAME_RE.test(segment)
}

/**
 * The user Claude folder read by exact relative name, never by denylist
 * (instructions-and-settings.md 2, transcript-reader.md 1): `CLAUDE.md`,
 * `settings.json`, `rules/<name>.md`, `agents/<name>.md`,
 * `skills/<name>/SKILL.md`, and — only when a project file imports it — a
 * top-level `<name>.md`. Everything else is refused, including any
 * credential-named segment and any other directory or extension.
 *
 * @param {string[]} segments - relative segment array (no `.` or `..`).
 * @param {{topLevelMd?: boolean}} [opts]
 * @returns {boolean}
 */
export function isUserClaudeAllowed(segments, { topLevelMd = false } = {}) {
  if (!Array.isArray(segments) || segments.length === 0 || segments.length > 3) return false
  for (const segment of segments) {
    if (isCredentialName(segment)) return false
  }
  if (segments.length === 1) {
    const name = segments[0]
    if (name === 'CLAUDE.md') return true
    if (name === 'settings.json') return true
    return topLevelMd && MD_FILE_RE.test(name)
  }
  if (segments.length === 2) {
    const [dir, name] = segments
    return (dir === 'rules' || dir === 'agents') && MD_FILE_RE.test(name)
  }
  const [dir, name, file] = segments
  return dir === 'skills' && isValidName(name) && file === 'SKILL.md'
}

/** The directories of the user Claude folder whose entry names may be listed. */
export function isUserClaudeListable(segments) {
  return Array.isArray(segments) && segments.length === 1 && ['rules', 'agents', 'skills'].includes(segments[0])
}
