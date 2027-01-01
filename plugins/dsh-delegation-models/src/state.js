/**
 * Small JSON state store for profiles, rates and the auto-configure source.
 *
 * The store lives under the active profile directory and falls back to memory when
 * none is known, so tests and the headless host never require a writable home. Writes are atomic (temp file + rename).
 */

import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BUNDLED_RATES, isOldSnapshot } from './rates.js'

/** Current state document version. */
export const STATE_VERSION = 1

/** A detached empty state document. */
export function defaultState() {
  return {
    version: STATE_VERSION,
    profiles: {},
    defaultProfile: undefined,
    allowedModels: [],
    rates: BUNDLED_RATES,
    source: null,
    /** Session id to `{profile, rows}`, the one that changed last at the end. */
    sessions: {},
  }
}

const isPath = (value) => typeof value === 'string' && value.length > 0

/**
 * Resolve the default state directory from the harness environment.
 * @param profileContext - the service of DSH that describes the running profile. A DSH that
 *   has none tells the directory in its environment or arguments.
 */
export function defaultStateDirectory(profileContext) {
  if (isPath(profileContext?.dir)) return profileContext.dir
  const profile = process.env.DSH_PROFILE_DIR
  if (isPath(profile)) return profile
  // The desktop host passes its profile directory as an argv entry rather than
  // exporting DSH_PROFILE_DIR; use it when it is a real directory.
  for (const arg of process.argv) {
    if (typeof arg !== 'string') continue
    if (!arg.includes('/profiles/') && !arg.includes('\\profiles\\')) continue
    try {
      if (statSync(arg).isDirectory()) return arg
    } catch {
      // Not the profile directory.
    }
  }
  return undefined
}

/**
 * Create a state store bound to one directory (or memory when omitted).
 * @param directory - profile directory, or undefined for an in-memory store.
 * @returns read/write functions and the resolved file path.
 */
export function createStateStore(directory) {
  const path = directory === undefined ? undefined : join(directory, 'delegation-models', 'state.json')
  let memory = defaultState()
  let isUnreadable = false

  function read() {
    if (path === undefined) return memory
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError('no state document')
      isUnreadable = false
      return { ...defaultState(), ...parsed, ...isOldSnapshot(parsed.rates) ? { rates: BUNDLED_RATES } : {} }
    } catch (error) {
      isUnreadable = error.code !== 'ENOENT'
      return defaultState()
    }
  }

  function write(patch) {
    const next = { ...read(), ...patch, version: STATE_VERSION }
    if (path === undefined) {
      memory = next
      return next
    }
    mkdirSync(join(path, '..'), { recursive: true })
    if (isUnreadable) copyFileSync(path, `${path}.unreadable`)
    const temporary = `${path}.tmp`
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    renameSync(temporary, path)
    return next
  }

  /** Remove the persisted file (tests and a deliberate reset). */
  function clear() {
    if (path !== undefined) {
      try {
        rmSync(path)
      } catch {
        // Already absent.
      }
    }
    memory = defaultState()
  }

  return { path, read, write, clear }
}
