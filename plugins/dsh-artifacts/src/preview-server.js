/**
 * The preview server (page-and-tab.md, PV-1 to PV-5): gives the test browser the pages that
 * the tool asked to preview, and nothing else. Port, secret and addresses live in memory
 * for one start.
 */

import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { failure } from './codes.js'
import { PAGE_HEADERS } from './page.js'
import { ok } from './result.js'

const ADDRESS = '127.0.0.1'
const MAX_ASKED = 200

/**
 * @param {object} parts
 * @param {object} parts.store - of `createStore`.
 * @param {(version: object) => string} parts.documentOf - the document of a version that was
 *   read with its images; the same function as for the routes (PG-10).
 */
export function createPreviewServer({ store, documentOf }) {
  let server
  let port
  let token
  /** What was asked for: the path of the address, with the secret in it, and its version. */
  let asked = new Map()

  /** PV-2: why a request failed is never said. */
  const refuse = (response) => response.writeHead(404, { 'cache-control': 'no-store', 'content-length': 0 }).end()

  async function answer(request, response) {
    const isForUs = request.method === 'GET' && request.headersDistinct.host?.length === 1 && request.headers.host === `${ADDRESS}:${port}`
    const version = isForUs ? asked.get(request.url) : undefined
    if (version === undefined) return refuse(response)
    const found = await store.read({ ...version, withImages: true })
    if (!found.ok) return refuse(response)
    const page = Buffer.from(documentOf(found))
    return response.writeHead(200, { ...PAGE_HEADERS, 'content-length': page.length }).end(page)
  }

  async function stop() {
    const running = server
    server = port = token = undefined
    asked = new Map()
    if (running === undefined) return
    await new Promise((resolve) => {
      running.close(resolve)
      running.closeAllConnections()
    })
  }

  return {
    /** Listen on a free port with a new secret. */
    async start() {
      await stop()
      const next = createServer((request, response) => {
        // Without a listener a fault of these two would be thrown, and DSH would end.
        for (const side of [request, response]) side.on('error', () => response.destroy())
        answer(request, response).catch(() => (response.headersSent ? response.destroy() : refuse(response))).catch(() => { response.destroy() })
      })
      next.on('clientError', (error, socket) => socket.destroy())
      try {
        await new Promise((resolve, reject) => next.once('error', reject).listen(0, ADDRESS, resolve))
      } catch {
        return failure('browser-start-failed', { what: 'the preview server' })
      }
      next.on('error', () => {})
      server = next
      port = next.address().port
      token = randomBytes(16).toString('hex')
      return ok({ port })
    },
    stop,
    /** The port, or undefined while it does not listen. */
    port: () => port,
    /**
     * The address of a version, which the server gives out from now on. The caller has
     * checked that the Session may see it (PV-5).
     * @param {{id: string, version: number}} wanted
     * @returns {string|undefined} undefined while the server does not listen.
     */
    addressOf({ id, version }) {
      if (port === undefined) return undefined
      const path = `/${token}/${id}/${version}`
      asked.delete(path)
      asked.set(path, { id, version })
      if (asked.size > MAX_ASKED) asked.delete(asked.keys().next().value)
      return `http://${ADDRESS}:${port}${path}`
    },
  }
}
