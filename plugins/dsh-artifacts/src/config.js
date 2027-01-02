/**
 * Settings of the plugin row (store-and-tool.md, section 3). Keys are dotted, as in
 * the other plugins of this repository. The module is pure and never throws.
 */

import { MAX_IMAGES, MAX_VERSIONS, visible } from './model.js'

const MIB = 1024 * 1024

/** Entries of `browser.allowedPorts` and of `browser.allowedHosts` (BT-34). */
const MAX_LIST = 20
const MAX_PATH = 4096

const isPort = (value) => Number.isSafeInteger(value) && value >= 1 && value <= 65535
const LABEL_RE = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/

/**
 * One entry of `browser.allowedHosts` (BT-35).
 * @param {unknown} text - `name` or `name:port`; without a port it is 443.
 * @returns {{host: string, port: number}|undefined} undefined for anything else. Nothing is repaired.
 */
export function parseHostEntry(text) {
  // Checked before the change to small letters, which turns some other signs into ASCII.
  const [, name, digits] = typeof text === 'string' ? /^([A-Za-z0-9.-]{1,253})(?::([1-9]\d{0,4}))?$/.exec(text) ?? [] : []
  if (name === undefined) return undefined
  const host = name.toLowerCase()
  const port = digits === undefined ? 443 : Number(digits)
  const labels = host.split('.')
  const isName = labels.length >= 2 && labels.every((label) => LABEL_RE.test(label)) && !/^\d+$/.test(labels.at(-1))
  return isName && isPort(port) ? Object.freeze({ host, port }) : undefined
}

const isPathSetting = (value) => value === '' || (value.startsWith('/') && value.length <= MAX_PATH && value.isWellFormed() && !/\p{Cc}/u.test(value))

/** A switch is on or off, a number is a whole number in its range, a list has `read` for its entries, and a text is a path. */
const SETTINGS = Object.freeze({
  'artifacts.enabled': { default: true },
  'artifacts.maxVersionMiB': { default: 5, min: 1, max: 20 },
  'artifacts.maxVersions': { default: 50, min: 5, max: MAX_VERSIONS },
  'artifacts.maxStoreMiB': { default: 500, min: 50, max: 5000 },
  'browser.enabled': { default: false },
  'browser.allowedPorts': { default: Object.freeze([]), entry: 'a whole number from 1 to 65535', read: (value) => (isPort(value) ? value : undefined) },
  'browser.allowedHosts': { default: Object.freeze([]), entry: 'a host name such as example.com or example.com:8443', read: parseHostEntry },
  'browser.testFolder': { default: '' },
  'browser.executable': { default: '' },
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

/**
 * BT-34: a wrong list is empty and a wrong entry is left out, so a mistake never opens more.
 * @returns {{list: readonly any[], warnings: string[]}} a warning names the place and not the text.
 */
function readList(key, { read, entry }, value) {
  if (value === undefined) return { list: Object.freeze([]), warnings: [] }
  if (!Array.isArray(value) || value.length > MAX_LIST) return { list: Object.freeze([]), warnings: [`${key} must be a list of at most ${MAX_LIST} entries. It counts as empty.`] }
  const list = new Map()
  const warnings = []
  for (const [index, item] of value.entries()) {
    const taken = read(item)
    if (taken === undefined) warnings.push(`${key}, entry ${index + 1}, must be ${entry}. It is left out.`)
    else list.set(JSON.stringify(taken), taken)
  }
  return { list: Object.freeze([...list.values()]), warnings }
}

function isValid({ default: fallback, min, max }, value) {
  if (typeof fallback === 'string') return typeof value === 'string' && isPathSetting(value)
  if (typeof fallback === 'boolean') return typeof value === 'boolean'
  return Number.isSafeInteger(value) && value >= min && value <= max
}

/**
 * Check the settings of the plugin row.
 * @param {unknown} raw - untrusted; anything but an object counts as empty.
 * @returns {{config: Readonly<Record<string, any>>, warnings: string[]}}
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
    if (setting.read !== undefined) {
      const { list, warnings: wrong } = readList(key, setting, value)
      config[key] = list
      warnings.push(...wrong)
      continue
    }
    const isUsable = isValid(setting, value)
    config[key] = isUsable ? value : setting.default
    if (value === undefined || isUsable) continue
    const expected = typeof setting.default === 'boolean' ? 'true or false' : `a whole number from ${setting.min} to ${setting.max}`
    if (typeof setting.default === 'string') warnings.push(`${key} must be empty or a full path of at most ${MAX_PATH} characters. It counts as empty.`)
    else warnings.push(`${key} must be ${expected}. The default ${setting.default} is used.`)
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
