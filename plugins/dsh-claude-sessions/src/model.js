/**
 * The normalized session model contract (architecture section 6).
 *
 * `validateModel` checks the schema version and the seven invariants of
 * architecture 6.2 and returns a typed Result (`result.js`). It never throws:
 * malformed input is a `model-invalid` failure carrying the invariant number,
 * and a model with a different major (or an older minor) is a `model-version`
 * failure. A model with the same major and a newer minor is accepted and its
 * unknown fields ignored.
 */

import { ok, err } from './result.js'

/** Current schema version (major.minor). */
export const SCHEMA_VERSION = '1.1'
const MAJOR = 1
const MINOR = 1

const ENTRY_KINDS = new Set(['summary', 'user', 'assistant', 'tool_result', 'notice'])
const NOTICE_KINDS = new Set(['peer-message', 'user-unclassified', 'system-reminder', 'other'])
const BLOCK_TYPES = new Set(['text', 'image', 'reasoning', 'tool_use'])

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isInt = (v) => Number.isSafeInteger(v)
const isStr = (v) => typeof v === 'string'
const bad = (invariant, detail) =>
  err('model-invalid', `model invalid (invariant ${invariant})${detail ? ': ' + detail : ''}`)

/** True when a string holds a lone surrogate (invalid UTF-16). */
function hasLoneSurrogate(text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i++ // consume the valid pair
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true // lone low surrogate
    }
  }
  return false
}

/** A store-relative name: non-empty, not an absolute POSIX or Windows path. */
function isStoreRelative(name) {
  if (!isStr(name) || name.length === 0) return false
  if (name.startsWith('/') || /^[A-Za-z]:[\\/]/.test(name) || name.startsWith('\\\\')) return false
  // No `.` or `..` segment and no empty segment, so the name cannot escape the store.
  return name.split('/').every((s) => s.length > 0 && s !== '.' && s !== '..')
}

/**
 * Invariant 6 walk: every number in the model is a safe integer and every
 * string is valid UTF-16 (no NUL, no lone surrogates). Depth-capped (well
 * above the 64-level tool-input cap plus model nesting) so a hostile, deeply
 * nested or cyclic object cannot overflow the stack.
 */
function walkClean(value, depth, problems) {
  if (depth > 128) {
    problems.push('value nested too deeply')
    return
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) problems.push('non-integer number')
  } else if (typeof value === 'string') {
    if (value.includes('\u0000')) problems.push('NUL in text')
    if (hasLoneSurrogate(value)) problems.push('lone surrogate in text')
  } else if (Array.isArray(value)) {
    for (const item of value) walkClean(item, depth + 1, problems)
  } else if (isPlainObject(value)) {
    for (const v of Object.values(value)) walkClean(v, depth + 1, problems)
  }
}

function checkVersion(schemaVersion) {
  if (!isStr(schemaVersion)) return null
  const parts = schemaVersion.split('.')
  if (parts.length !== 2 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) return null
  return { major: Number(parts[0]), minor: Number(parts[1]) }
}

/**
 * Validate a `NormalizedSession` against the current contract.
 * @param {object} model - the model to validate.
 * @returns {{ok: true, value: true} | {ok: false, code: string, message: string}}
 */
export function validateModel(model) {
  if (!isPlainObject(model)) return err('model-invalid', 'model is not an object')

  const version = checkVersion(model.schemaVersion)
  if (version === null) return err('model-version', 'unsupported or missing schemaVersion')
  if (version.major !== MAJOR) return err('model-version', `unsupported schemaVersion major ${version.major}`)
  if (version.minor < MINOR) return err('model-version', `unsupported schemaVersion ${model.schemaVersion}`)

  // Invariant 1: entries is ordered; ids are unique; summary, if present, is
  // the first entry and appears once.
  const entries = model.entries
  if (!Array.isArray(entries)) return bad(1, 'entries must be an array')
  const seenIds = new Set()
  let summaryCount = 0
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (!isPlainObject(e)) return bad(1, `entry ${i} is not an object`)
    if (!isStr(e.id)) return bad(1, `entry ${i} lacks an id`)
    if (seenIds.has(e.id)) return bad(1, `duplicate entry id ${JSON.stringify(e.id)}`)
    seenIds.add(e.id)
    if (!ENTRY_KINDS.has(e.kind)) return bad(1, `unknown entry kind ${JSON.stringify(e.kind)}`)
    if (e.kind === 'summary') {
      summaryCount++
      if (i !== 0) return bad(1, 'summary is not the first entry')
    }
  }
  if (summaryCount > 1) return bad(1, 'more than one summary entry')

  // Invariant 2: every ToolUse.callId has exactly one later tool_result with
  // the same callId; a result without a call is an orphan. History is balanced
  // (DSH rejects unbalanced history downstream, D-S 2).
  const calls = new Map() // callId -> entry index (counted; >1 is a duplicate)
  const results = new Map() // callId -> entry index (counted; >1 is a duplicate)
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (e.kind === 'assistant') {
      const blocks = Array.isArray(e.blocks) ? e.blocks : []
      for (const b of blocks) {
        if (!isPlainObject(b)) return bad(2, `entry ${i} has a non-object block`)
        if (b.type === 'tool_use') {
          if (!isStr(b.callId)) return bad(2, `entry ${i} has a tool_use without a callId`)
          const seen = calls.get(b.callId)
          if (seen !== undefined) return bad(2, `duplicate call id ${JSON.stringify(b.callId)}`)
          calls.set(b.callId, i)
        }
      }
    } else if (e.kind === 'tool_result') {
      if (!isStr(e.callId)) return bad(2, `entry ${i} is a tool_result without a callId`)
      const seen = results.get(e.callId)
      if (seen !== undefined) return bad(2, `duplicate result for call id ${JSON.stringify(e.callId)}`)
      results.set(e.callId, i)
    }
  }
  for (const [callId, callIndex] of calls) {
    const resultIndex = results.get(callId)
    if (resultIndex === undefined) return bad(2, `call ${JSON.stringify(callId)} has no result`)
    if (resultIndex <= callIndex) return bad(2, `result for ${JSON.stringify(callId)} precedes its call`)
    results.delete(callId)
  }
  for (const callId of results.keys()) return bad(2, `orphan result ${JSON.stringify(callId)}`)

  // Invariant 3: authority "user" appears only on human prompts; everything
  // else is "none" or a non-user entry. Notice kinds are limited to those a
  // line class produces.
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (e.authority !== undefined && e.authority !== 'user' && e.authority !== 'none') {
      return bad(3, `entry ${i} has unknown authority ${JSON.stringify(e.authority)}`)
    }
    if (e.kind === 'user') {
      if (e.authority !== 'user') return bad(3, `user entry ${i} lacks authority "user"`)
    } else if (e.authority === 'user') {
      return bad(3, `entry ${i} carries authority "user" without being a prompt`)
    }
    if (e.kind === 'notice') {
      if (e.authority !== 'none') return bad(3, `notice entry ${i} lacks authority "none"`)
      if (!NOTICE_KINDS.has(e.noticeKind)) return bad(3, `notice entry ${i} has unknown noticeKind ${JSON.stringify(e.noticeKind)}`)
    }
  }

  // Invariant 4: file-naming fields are store-relative, never absolute.
  if (!isPlainObject(model.source) || !isStoreRelative(model.source.storeKey)) {
    return bad(4, 'source.storeKey must be a store-relative name')
  }
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (e.kind === 'tool_result' && e.sidecar !== null && e.sidecar !== undefined && !isStoreRelative(e.sidecar)) {
      return bad(4, `tool_result ${i} has a non-relative sidecar name`)
    }
  }

  // Invariant 5: sizes respect the config limits and cuts are recorded in
  // context.truncation. validateModel has no config, so it checks the
  // truncation accounting is present and well-formed; the actual limits are
  // enforced by the budget tests (WP-14).
  if (!isPlainObject(model.context) || !isPlainObject(model.context.truncation)) {
    return bad(5, 'context.truncation must be an object')
  }
  const truncation = model.context.truncation
  if (!isInt(truncation.entriesDropped) || truncation.entriesDropped < 0) return bad(5, 'truncation.entriesDropped must be a non-negative integer')
  if (!isInt(truncation.bytesCut) || truncation.bytesCut < 0) return bad(5, 'truncation.bytesCut must be a non-negative integer')
  if (!Array.isArray(truncation.reasons) || truncation.reasons.some((r) => !isStr(r))) {
    return bad(5, 'truncation.reasons must be an array of strings')
  }

  // Invariant 6: all numbers are safe integers; all text is valid UTF-16
  // without lone surrogates and without NUL.
  const problems = []
  walkClean(model, 0, problems)
  if (problems.length > 0) return bad(6, problems[0])

  // Invariant 7: tool_result blocks hold only Text and Image; every LinkRef
  // has a non-null localId or claudeId; an assistant entry id is the API
  // message id, unique among entries (uniqueness is invariant 1).
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (e.kind === 'tool_result') {
      const blocks = Array.isArray(e.blocks) ? e.blocks : []
      for (const b of blocks) {
        if (!isPlainObject(b) || !BLOCK_TYPES.has(b.type)) return bad(7, `tool_result ${i} has an invalid block`)
        if (b.type !== 'text' && b.type !== 'image') return bad(7, `tool_result ${i} holds a ${b.type} block`)
      }
    }
  }
  const links = model.links
  if (links !== undefined && links !== null && !Array.isArray(links)) return bad(7, 'links must be an array')
  for (const link of links ?? []) {
    if (!isPlainObject(link)) return bad(7, 'a LinkRef is not an object')
    const hasLocal = link.localId !== null && link.localId !== undefined
    const hasClaude = link.claudeId !== null && link.claudeId !== undefined
    if (!hasLocal && !hasClaude) return bad(7, 'a LinkRef has neither localId nor claudeId')
  }

  return ok(true)
}
