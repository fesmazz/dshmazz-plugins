/**
 * What the network filter lets through (browser-testing.md, BT-12 to BT-15). The module is
 * pure: it looks up no name and opens nothing. Nothing odd is repaired, because the browser
 * and the system could read it in another way.
 */

import { failure } from './codes.js'
import { ok } from './result.js'

/** The default port of every DSH. It is refused on this machine whatever the settings say. */
const DSH_DEFAULT_PORT = 3080

/** The names of this machine and where each leads, in this order (BT-13). */
const LOCAL = new Map([['127.0.0.1', ['127.0.0.1']], ['localhost', ['127.0.0.1', '::1']], ['::1', ['::1']]])

/** A name, an IPv4 address, or an IPv6 address in brackets; then perhaps a port. */
const TARGET_RE = /^(?:([A-Za-z0-9._-]{1,253})|\[([0-9A-Fa-f:.]{2,45})\])(?::([1-9]\d{0,4}))?$/

/**
 * Read `host` or `host:port` as it stands in a request.
 * @param {unknown} text
 * @param {number} [defaultPort] - the port when the text has none; without it a port is needed.
 * @returns {{ok: true, host: string, port: number}|{ok: false, code: string, message: string}}
 *   the host in small letters and without brackets. That it was read says nothing about `decide`.
 */
export function parseTarget(text, defaultPort) {
  const [, name, address, digits] = typeof text === 'string' ? TARGET_RE.exec(text) ?? [] : []
  const port = digits === undefined ? defaultPort : Number(digits)
  const host = (name ?? address)?.toLowerCase()
  return host !== undefined && Number.isInteger(port) && port <= 65535 ? ok({ host, port }) : failure('net-denied')
}

/**
 * Decide about one connection. Everything that no rule names is refused.
 * @param {{host: string, port: number}} target - of `parseTarget`.
 * @param {{previewPort?: number, allowedPorts: readonly number[], allowedHosts: readonly {host: string, port: number}[], ownPort?: number}} rules
 * @returns {{ok: true, addresses: string[]}|{ok: true, name: string}|{ok: false, code: string, message: string}}
 *   `addresses` of this machine to try in this order, or the `name` of a listed host, which
 *   the caller looks up and checks with `isPublicAddress`.
 */
export function decide({ host, port }, { previewPort, allowedPorts, allowedHosts, ownPort }) {
  if (!Number.isInteger(ownPort)) return failure('browser-dsh-port-unknown')
  const addresses = LOCAL.get(host)
  if (addresses !== undefined) {
    if (port === ownPort || port === DSH_DEFAULT_PORT) return failure('net-own-port')
    const isPreview = host === '127.0.0.1' && port === previewPort
    return isPreview || allowedPorts.includes(port) ? ok({ addresses: [...addresses] }) : failure('net-denied')
  }
  return allowedHosts.some((entry) => entry.host === host && entry.port === port) ? ok({ name: host }) : failure('net-denied')
}

// ---- addresses ----

/** IPv4 ranges that are not public: RFC 6890, and multicast. */
const SPECIAL_V4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
]
/** Only this IPv6 range is given out for public use, and these parts of it are not public. */
const GLOBAL_V6 = ['2000::', 3]
const SPECIAL_V6 = [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]

/** The bytes of an IPv4 address in its one normal form, or undefined. */
function bytesOfV4(text) {
  const parts = text.split('.')
  return parts.length === 4 && parts.every((part) => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255) ? parts.map(Number) : undefined
}

/** The bytes of an IPv6 address, or undefined. A zone and an IPv4 address at the end are not read. */
function bytesOfV6(text) {
  const halves = text.split('::')
  if (halves.length > 2) return undefined
  const [head, tail = []] = halves.map((half) => (half === '' ? [] : half.split(':')))
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined
  const groups = [...head, ...Array(missing).fill('0'), ...tail]
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return undefined
  return groups.flatMap((group) => { const value = Number.parseInt(group, 16); return [value >> 8, value & 255] })
}

const bytesOf = (text) => (typeof text !== 'string' ? undefined : text.includes(':') ? bytesOfV6(text) : bytesOfV4(text))

function isInRange(bytes, [base, length]) {
  const start = bytesOf(base)
  return start.length === bytes.length && start.every((byte, index) => {
    const bits = Math.min(8, Math.max(0, length - index * 8))
    return (byte ^ bytes[index]) >> (8 - bits) === 0
  })
}

/** BT-14: true for an address of the public internet; false for any other, and for a text that is no address. */
export function isPublicAddress(text) {
  const bytes = bytesOf(text)
  if (bytes === undefined) return false
  if (bytes.length === 4) return !SPECIAL_V4.some((range) => isInRange(bytes, range))
  return isInRange(bytes, GLOBAL_V6) && !SPECIAL_V6.some((range) => isInRange(bytes, range))
}

/** True when two texts are the same address, perhaps written in two ways. */
export function isSameAddress(one, other) {
  const [a, b] = [bytesOf(one), bytesOf(other)]
  return a !== undefined && b !== undefined && a.length === b.length && a.every((byte, index) => byte === b[index])
}
