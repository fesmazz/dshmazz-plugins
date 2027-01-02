/**
 * The network filter of the test browser (browser-testing.md, section 6). `net-rules.js`
 * decides; this file reads the request, looks names up, connects and copies the traffic.
 *
 * Every request and every tunnel is decided by itself and gets a connection of its own, which
 * goes to an address that was checked. So a name that changes between check and use, or a
 * connection kept open, opens nothing.
 */

import { lookup } from 'node:dns/promises'
import { createServer, request } from 'node:http'
import { connect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { failure } from './codes.js'
import { visible } from './model.js'
import { decide, isPublicAddress, isSameAddress, parseTarget } from './net-rules.js'
import { ok } from './result.js'

/** BT-16, and the time that the headers of a request may take. */
const LIMITS = Object.freeze({ connections: 64, headerBytes: 16 * 1024, headersMs: 60_000, connectMs: 10_000, idleMs: 300_000 })
/** BT-17 */
const MAX_DECISIONS = 200

/** Headers that speak of one connection. Node frames the body of the next one by itself. */
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'te', 'trailer', 'upgrade', 'expect'])
/** `Connection` cannot take these away: the next reader would see another end of the body. */
const FRAMING_HEADERS = new Set(['content-length', 'transfer-encoding'])

const resolveName = async (name) => (await lookup(name, { all: true })).map(({ address }) => address)
const addressesOfMachine = () => Object.values(networkInterfaces()).flat().map(({ address }) => address)

/** BT-39. @returns {string[]} names and values in turn, as `rawHeaders` has them. */
function headersToPass(raw, isLeftOut = () => false) {
  const pairs = Array.from({ length: raw.length / 2 }, (_, index) => [raw[index * 2], raw[index * 2 + 1]])
  const named = new Set(pairs.filter(([name]) => name.toLowerCase() === 'connection').flatMap(([, value]) => value.toLowerCase().split(',').map((part) => part.trim())))
  return pairs.filter(([name]) => {
    const key = name.toLowerCase()
    return !HOP_HEADERS.has(key) && !key.startsWith('proxy-') && !isLeftOut(key) && (FRAMING_HEADERS.has(key) || !named.has(key))
  }).flat()
}

/** Connect to the first of `addresses` that answers. @returns {Promise<import('node:net').Socket>} */
async function connectTo(addresses, port, signal) {
  let last
  for (const host of addresses) {
    signal.throwIfAborted()
    const socket = connect({ host, port, allowHalfOpen: true, noDelay: true })
    const abort = () => socket.destroy(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    try {
      await new Promise((resolve, reject) => socket.once('connect', resolve).once('error', reject).once('close', () => reject(new Error('closed'))))
      // The user of the socket hears of a fault by `close`.
      return socket.on('error', () => {})
    } catch (error) {
      last = error
      socket.on('error', () => {}).destroy()
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }
  throw last ?? new Error('no address')
}

/** `promise`, or a rejection when `signal` fires first. */
function until(signal, promise) {
  // When nobody waits for it any more, its failure must not end DSH.
  promise.catch(() => {})
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    return promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

/**
 * @param {object} parts
 * @param {() => object} parts.rules - the rules of `decide`, asked for at each connection.
 * @param {(name: string) => Promise<string[]>} [parts.resolve] - all addresses of a name.
 * @param {() => string[]} [parts.ownAddresses] - the addresses of this machine.
 * @param {Partial<typeof LIMITS>} [parts.limits] - others, for tests.
 */
export function createProxy({ rules, resolve = resolveName, ownAddresses = addressesOfMachine, limits: given = {} }) {
  const limits = { ...LIMITS, ...given }
  let server
  let decisions = []
  const sockets = new Set()

  /** Keep a socket for `stop`, and end it when nothing moves on it. */
  function track(socket) {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.setTimeout(limits.idleMs, () => socket.destroy())
    return socket
  }

  function note(target, code) {
    decisions.push(Object.freeze({ time: new Date().toISOString(), decision: code === undefined ? 'allowed' : 'refused', host: target.host, port: target.port, ...(code !== undefined && { code }) }))
    if (decisions.length > MAX_DECISIONS) decisions.shift()
  }

  /** BT-14. @returns the addresses of a listed name, all of them checked, or a failure. */
  async function addressesOf(name, signal) {
    const addresses = await until(signal, resolve(name))
    const own = ownAddresses()
    const isFine = (address) => isPublicAddress(address) && !own.some((other) => isSameAddress(address, other))
    return addresses.every(isFine) ? ok({ addresses }) : failure('net-private-address')
  }

  /**
   * Decide about a target and connect to it.
   * @param {string} text - host and port as the request gives them.
   * @param {import('node:net').Socket} client - when it goes away, the attempt ends.
   * @param {boolean} [isRefused] - for a request that is refused wherever it goes.
   * @returns {Promise<{ok: true, socket: object, target: object}|{ok: false, code: string}>}
   */
  async function open(text, defaultPort, client, isRefused = false) {
    const target = parseTarget(text, defaultPort)
    // What could not be read is shown without user info and has the port 0.
    const shown = target.ok ? target : { host: visible(text.slice(text.lastIndexOf('@') + 1), 253), port: 0 }
    const gone = new AbortController()
    const leave = () => gone.abort(new Error('the client is gone'))
    client.once('close', leave)
    const late = AbortSignal.timeout(limits.connectMs)
    const signal = AbortSignal.any([gone.signal, late])
    let result
    try {
      result = target.ok ? decide(target, rules()) : target
      if (result.ok && isRefused) result = failure('net-denied')
      if (result.ok && result.name !== undefined) result = await addressesOf(result.name, signal)
      if (result.ok) result = ok({ socket: track(await connectTo(result.addresses, target.port, signal)), target })
    } catch {
      result = failure(late.aborted ? 'net-limit' : 'net-failed')
    } finally {
      client.removeListener('close', leave)
    }
    if (result.ok && client.destroyed) {
      result.socket.destroy()
      result = failure('net-failed')
    }
    note(shown, result.code)
    return result
  }

  // ---- traffic ----

  async function onRequest(incoming, response) {
    const client = incoming.socket
    // Without a listener a fault of these two would be thrown.
    for (const side of [incoming, response]) side.on('error', () => client.destroy())
    const refuse = (code) => {
      response.writeHead(403, { 'content-type': 'text/plain', 'content-length': code.length, connection: 'close' })
      response.end(code)
    }
    const [, authority, path = ''] = /^http:\/\/([^/?#]*)([/?][^#]*)?$/i.exec(incoming.url) ?? []
    const isUpgrade = incoming.headers.upgrade !== undefined
    const opened = await open(authority ?? '', 80, client, isUpgrade)
    if (!opened.ok) {
      // BT-16: over a limit there is no answer.
      if (opened.code === 'net-limit') return client.destroy()
      return refuse(opened.code)
    }
    const { socket, target } = opened
    response.on('close', () => socket.destroy())
    const headers = headersToPass(incoming.rawHeaders, (key) => key === 'host')
    const hasBody = incoming.headers['content-length'] !== undefined || incoming.headers['transfer-encoding'] !== undefined
    if (!hasBody && !['GET', 'HEAD'].includes(incoming.method)) headers.push('Content-Length', '0')
    // The name in `Host` is the one that was decided on, whatever the request says.
    headers.unshift('Host', authority)
    const upstream = request({ createConnection: () => socket, method: incoming.method, path: path.startsWith('/') ? path : `/${path}`, headers: [...headers, 'Connection', 'close'], maxHeaderSize: limits.headerBytes })
    // An answer that was given whole may still be on its way to the client.
    const end = () => { socket.destroy(); if (!response.writableEnded) client.destroy() }
    upstream.on('error', end).on('close', () => { if (!response.headersSent) end() })
    // Nothing may be thrown in an event: no one would catch it, and DSH would end.
    upstream.on('response', (answer) => {
      answer.on('error', end)
      try {
        if (answer.statusCode < 200 || answer.statusCode > 599) {
          note(target, 'net-failed')
          return refuse('net-failed')
        }
        // The reason phrase stays behind; Node puts in its own.
        response.writeHead(answer.statusCode, headersToPass(answer.rawHeaders, (key) => key === 'transfer-encoding'))
        return answer.pipe(response)
      } catch { return end() }
    })
    incoming.pipe(upstream)
  }

  async function onConnect(incoming, client, head) {
    track(client).on('error', () => {})
    const opened = await open(incoming.url, undefined, client)
    if (!opened.ok) {
      if (opened.code === 'net-limit') return client.destroy()
      return client.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: ${opened.code.length}\r\nConnection: close\r\n\r\n${opened.code}`)
    }
    const { socket } = opened
    client.once('close', () => socket.destroy())
    socket.once('close', () => client.end(() => client.destroy()))
    client.write('HTTP/1.1 200 Connection established\r\n\r\n')
    if (head.length > 0) socket.write(head)
    client.pipe(socket)
    return socket.pipe(client)
  }

  /** A fault in one request ends that request and nothing else. */
  const guarded = (handle) => (incoming, ...rest) => { handle(incoming, ...rest).catch(() => { incoming.socket?.destroy() }) }

  async function stop() {
    const running = server
    server = undefined
    decisions = []
    if (running === undefined) return
    await new Promise((resolveStop) => {
      running.close(resolveStop)
      for (const socket of sockets) socket.destroy()
    })
  }

  return {
    async start() {
      await stop()
      const next = createServer({ maxHeaderSize: limits.headerBytes, requestTimeout: 0, headersTimeout: limits.headersMs }, guarded(onRequest))
      next.maxConnections = limits.connections
      next.on('connection', track).on('connect', guarded(onConnect)).on('clientError', (error, socket) => socket.destroy())
      try {
        await new Promise((resolveStart, reject) => next.once('error', reject).listen(0, '127.0.0.1', resolveStart))
      } catch {
        return failure('browser-start-failed', { what: 'the network filter' })
      }
      next.on('error', () => {})
      server = next
      return ok({ port: next.address().port })
    },
    stop,
    /** The port, or undefined while it does not listen. */
    port: () => server?.address().port,
    /** BT-17: the last decisions, the oldest first. A host that could not be read stands there as it came, with the port 0. */
    decisions: () => [...decisions],
  }
}
