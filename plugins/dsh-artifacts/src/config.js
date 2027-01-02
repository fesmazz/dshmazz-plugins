/**
 * Settings of the plugin row (store-and-tool.md, section 3). Keys are dotted, as in
 * the other plugins of this repository. The module is pure and never throws.
 */

import { MAX_IMAGES, MAX_VERSIONS, visible } from './model.js'

const MIB = 1024 * 1024

/** A switch is on or off; a number is a whole number in its range. */
const SETTINGS = Object.freeze({
  'artifacts.enabled': { default: true },
  'artifacts.maxVersionMiB': { default: 5, min: 1, max: 20 },
  'artifacts.maxVersions': { default: 50, min: 5, max: MAX_VERSIONS },
  'artifacts.maxStoreMiB': { default: 500, min: 50, max: 5000 },
  'browser.enabled': { default: false },
  'computer.enabled': { default: false },
})

/** Limits that no setting changes. */
export const FIXED_LIMITS = Object.freeze({
  artifacts: 1000,
  imagesPerVersion: MAX_IMAGES,
  imageBytes: 5 * MIB,
  replacementsPerUpdate: 50,
  readCharacters: 20_000,
  maxReadCharacters: 50_000,
  listRows: 50,
  maxListRows: 100,
})

/** What a warning may say about unknown keys; more are only counted. */
const MAX_UNKNOWN_NAMED = 10

function isValid({ default: fallback, min, max }, value) {
  if (typeof fallback === 'boolean') return typeof value === 'boolean'
  return Number.isSafeInteger(value) && value >= min && value <= max
}

/**
 * Check the settings of the plugin row.
 * @param {unknown} raw - untrusted; anything but an object counts as empty.
 * @returns {{config: Readonly<Record<string, boolean|number>>, warnings: string[]}}
 *   every setting has a value; each warning is one line for the status view.
 */
export function readConfig(raw) {
  const isMissing = raw === undefined || raw === null
  const isObject = !isMissing && typeof raw === 'object' && !Array.isArray(raw)
  const given = isObject ? raw : {}
  const warnings = isMissing || isObject ? [] : ['The settings are not an object. The defaults are used.']
  const config = {}
  for (const [key, setting] of Object.entries(SETTINGS)) {
    const value = Object.hasOwn(given, key) ? given[key] : undefined
    const isUsable = isValid(setting, value)
    config[key] = isUsable ? value : setting.default
    if (value === undefined || isUsable) continue
    const expected = typeof setting.default === 'boolean' ? 'true or false' : `a whole number from ${setting.min} to ${setting.max}`
    warnings.push(`${key} must be ${expected}. The default ${setting.default} is used.`)
  }
  const unknown = Object.keys(given).filter((key) => !Object.hasOwn(SETTINGS, key))
  for (const key of unknown.slice(0, MAX_UNKNOWN_NAMED)) warnings.push(`Unknown setting ${visible(key, 60)}. It is ignored.`)
  if (unknown.length > MAX_UNKNOWN_NAMED) warnings.push(`${unknown.length - MAX_UNKNOWN_NAMED} more unknown settings are ignored.`)
  return { config: Object.freeze(config), warnings }
}

/**
 * The limits of the store, in bytes and counts.
 * @param {Record<string, boolean|number>} config - of `readConfig`.
 */
export function storeLimits(config) {
  return Object.freeze({
    versionBytes: config['artifacts.maxVersionMiB'] * MIB,
    versions: config['artifacts.maxVersions'],
    storeBytes: config['artifacts.maxStoreMiB'] * MIB,
    artifacts: FIXED_LIMITS.artifacts,
    images: FIXED_LIMITS.imagesPerVersion,
  })
}
