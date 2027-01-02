/**
 * The routes under `/api/dsh-artifacts/` (page-and-tab.md, section 5). They ask the store
 * and the page builder and keep nothing.
 *
 * DSH asks for its session cookie before any of them runs. Only `ctx.connection.fetch`
 * does that, so no route goes to the web server of DSH directly.
 */

import { failure } from './codes.js'
import { isSessionId, versionBytes, visible } from './model.js'
import { buildPage, ENGINES, NO_PAGE_TEXT, NOT_CHECKED_TEXT, PAGE_HEADERS, pageAccess } from './page.js'
import { shelf as ownShelf } from './shelf.js'

/** RT-1: every route. The ones that change something are the POST ones (RT-2). */
export const ROUTES = Object.freeze([
  { name: 'status', method: 'GET', changes: false },
  { name: 'revision', method: 'GET', changes: false },
  { name: 'list', method: 'GET', changes: false },
  { name: 'meta', method: 'GET', changes: false },
  { name: 'page', method: 'GET', changes: false },
  { name: 'source', method: 'GET', changes: false },
  { name: 'download', method: 'GET', changes: false },
  { name: 'restore', method: 'POST', changes: true },
  { name: 'delete', method: 'POST', changes: true },
].map((route) => Object.freeze({ ...route, path: `/api/dsh-artifacts/${route.name}` })))

const MAX_BODY_BYTES = 4096

/** RT-7. Every other code is 500. */
const STATUS_OF = {
  'bad-input': 400, 'not-found': 404, 'version-conflict': 409, 'too-many-versions': 409, damaged: 409, 'newer-format': 409,
  'too-large': 413, 'store-busy': 503, 'store-full': 507,
}

const PLAIN_HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
const TEXT_HEADERS = { ...PLAIN_HEADERS, 'content-type': 'text/plain; charset=utf-8', 'content-security-policy': "sandbox; default-src 'none'" }

/** Ends a request with a failure; `status` where the code alone does not give it. */
class Refused extends Error {
  constructor({ code, message }, status = STATUS_OF[code] ?? 500) {
    super(code)
    this.status = status
    this.body = { code, message }
  }
}

const refuse = (field, expected, status) => new Refused(failure('bad-input', { field, expected }), status)
const json = (body, status = 200) => Response.json(body, { status, headers: PLAIN_HEADERS })

/** The answer of the store, or the end of the request. */
function need(result) {
  if (!result.ok) throw new Refused(result)
  return result
}

// ---- input ----

/** RT-3, as DSH compares them, but an `Origin` must be there. */
function isOwnOrigin(origin, host) {
  if (origin === null || host === null || !URL.canParse(origin)) return false
  const url = new URL(origin)
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin) return false
  const own = `${url.protocol}//${host}`
  return URL.canParse(own) && new URL(own).host === url.host
}

function assertOwnPage({ headers }) {
  if (!isOwnOrigin(headers.get('origin'), headers.get('host'))) throw refuse('the Origin header', 'the address of DSH', 403)
  const site = headers.get('sec-fetch-site')
  if (site !== null && site !== 'same-origin') throw refuse('the Sec-Fetch-Site header', 'same-origin', 403)
}

/** RT-5: a small JSON object with exactly `fields`. The store checks the values. */
async function readBody(request, fields) {
  const type = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  if (type !== 'application/json') throw refuse('the Content-Type header', 'application/json', 415)
  const data = await request.arrayBuffer()
  if (data.byteLength > MAX_BODY_BYTES) throw new Refused(failure('too-large', { what: 'The request', size: data.byteLength, limit: MAX_BODY_BYTES }))
  let body
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data))
  } catch {
    throw refuse('the body', 'JSON')
  }
  const isExact = body !== null && typeof body === 'object' && !Array.isArray(body)
    && Object.keys(body).length === fields.length && fields.every((field) => Object.hasOwn(body, field))
  if (!isExact) throw refuse('the body', `an object with exactly ${fields.join(', ')}`)
  return body
}

/** A query value that is there once. */
function one(query, key, expected) {
  const values = query.getAll(key)
  if (values.length !== 1) throw refuse(key, expected)
  return values[0]
}

const idOf = (query) => one(query, 'id', 'given once')

function versionOf(query) {
  const expected = 'the number of a version, given once'
  const text = one(query, 'v', expected)
  if (!/^[1-9]\d{0,8}$/.test(text)) throw refuse('v', expected)
  return Number(text)
}

/** RT-10: the last name of a path, never the path. */
const folderOf = (workspace) => visible(workspace.split('/').at(-1) || '/', 255)

// ---- routes ----

/**
 * What each route answers.
 * @param {object} parts
 * @param {object} parts.store - of `createStore`.
 * @param {object} parts.status - of `createStatus`.
 * @param {(id: string) => object|undefined} parts.sessionOf - a live Session of DSH.
 * @param {number} parts.maxBytes - how much the store holds at most.
 * @param {readonly object[]} [parts.engines] - another list than `ENGINES`, for tests.
 * @param {object} [parts.shelf] - another one of `createShelf`, for tests.
 */
function handlers({ store, status, sessionOf, maxBytes, engines = ENGINES, shelf = ownShelf }) {
  const accessOf = (request) => pageAccess(request.headers.get('user-agent'), engines)
  const readVersion = async (query, more) => need(await store.read({ id: idOf(query), version: versionOf(query), ...more }))

  /** The document of a version. A library that cannot be used is left out, and the page says so (AS-8). */
  function documentOf(version) {
    const found = version.libraries.map((library) => shelf.load(library))
    return buildPage({ ...version, libraries: found.filter(({ ok }) => ok), notes: found.filter(({ ok }) => !ok).map(({ message }) => message) })
  }

  /** RT-9: the folder of a live Session, or undefined. */
  async function workspaceOf(session) {
    let cwd
    try {
      cwd = isSessionId(session) ? sessionOf(session)?.header?.cwd : undefined
    } catch { /* a list without its workspace is still useful */ }
    return cwd === undefined ? undefined : (await store.workspaceOf(cwd)).workspace
  }

  return {
    async status(request) {
      const { parts, isSwitchedOn, warnings } = status.view(await store.place())
      return json({ parts, isSwitchedOn, ...accessOf(request), warnings })
    },

    revision: () => json({ revision: need(store.revision()).revision }),

    async list(request, query) {
      const workspace = await workspaceOf(query.get('session'))
      const { rows } = need(await store.list())
      const items = rows.map((row) => {
        if (row.damaged) return { id: row.id, damaged: true }
        if (row.newerFormat) return { id: row.id, newerFormat: true }
        const { id, kind, title, version, bytes, updatedAt } = row
        // Versions are never removed, so the number of the latest is also how many there are.
        return { id, kind, title, version, versions: version, bytes, updatedAt, here: workspace === undefined ? null : row.workspace === workspace, folder: folderOf(row.workspace) }
      })
      return json({ items, totalBytes: rows.reduce((sum, row) => sum + row.totalBytes, 0), maxBytes })
    },

    async meta(request, query) {
      const { id, kind, title, workspace, createdAt, updatedAt, versions } = need(await store.meta({ id: idOf(query) })).meta
      return json({
        id, kind, title, folder: folderOf(workspace), createdAt, updatedAt,
        versions: versions.map((version) => ({
          n: version.n, bytes: versionBytes(version), createdAt: version.createdAt, by: version.by,
          ...(version.restoredFrom !== undefined && { restoredFrom: version.restoredFrom }),
          libraries: version.libraries, assets: version.assets.map(({ name, type, bytes }) => ({ name, type, bytes })),
        })),
      })
    },

    async page(request, query) {
      if (!accessOf(request).pageAllowed) return new Response(NOT_CHECKED_TEXT, { headers: TEXT_HEADERS })
      try {
        return new Response(documentOf(await readVersion(query, { withImages: true })), { headers: PAGE_HEADERS })
      } catch (error) {
        return new Response(NO_PAGE_TEXT, { status: error instanceof Refused ? error.status : 500, headers: TEXT_HEADERS })
      }
    },

    async source(request, query) {
      return new Response((await readVersion(query)).html, { headers: TEXT_HEADERS })
    },

    async download(request, query) {
      const version = await readVersion(query, { withImages: true })
      return new Response(documentOf(version), { headers: { ...PAGE_HEADERS, 'content-disposition': `attachment; filename="artifact-${version.id}-v${version.version}.html"` } })
    },

    async restore(request) {
      const { id, version } = need(await store.restore(await readBody(request, ['id', 'version', 'baseVersion'])))
      return json({ id, version })
    },

    async delete(request) {
      const { id } = need(await store.remove(await readBody(request, ['id'])))
      return json({ id })
    },
  }
}

/** One request: the checks of a changing route, the handler, and every failure as JSON. */
async function answer({ changes }, handle, request) {
  try {
    if (changes) assertOwnPage(request)
    return await handle(request, new URL(request.url).searchParams)
  } catch (error) {
    // Nothing of an unexpected error goes out: it could name a path.
    return error instanceof Refused ? json(error.body, error.status) : json({ code: 'write-failed', message: 'The request could not be finished.' }, 500)
  }
}

/**
 * Register routes with DSH, which takes them away with the plugin.
 * @param {object} ctx - the Cordis context of the plugin.
 * @param {object} parts - as for `handlers`.
 * @param {(route: {name: string}) => boolean} [isWanted] - which of `ROUTES`.
 * @returns {Array<() => unknown>} what takes each one away. When DSH refuses one, the others are taken away and it throws.
 */
export function registerRoutes(ctx, parts, isWanted = () => true) {
  const answers = handlers(parts)
  const disposers = []
  try {
    for (const route of ROUTES.filter(isWanted)) {
      disposers.push(ctx.connection.fetch.register({
        path: route.path, methods: [route.method], requestBody: 'buffered', fetch: (request) => answer(route, answers[route.name], request),
      }))
    }
  } catch (error) {
    for (const dispose of disposers) dispose()
    throw error
  }
  return disposers
}
