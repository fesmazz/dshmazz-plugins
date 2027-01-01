/**
 * Host half of the Token & Balance plugin.
 *
 * Serves one JSON route the Client half polls, behind the login of DSH:
 *
 *   GET /api/dsh-token-balance
 *
 * and the same readings to other plugins as the service `tokenBalance`.
 *
 * `balance` is read from the signed-in DeepSeek account wallet when one is
 * available (`ctx.deepseekAccount.getBalance`), otherwise from the DeepSeek
 * API `GET /user/balance` using the API key stored through the credentials
 * service (DEEPSEEK_API_KEY) or the launching process environment.
 *
 * `window` is a clock-aligned, 24-hour usage report: per hourly bucket and per
 * model, the provider-reported token counts, request count, and an estimated
 * cost from the editable rate table (`rates.json`). Events come from
 * `ctx.sessionQuery` (live and persisted sessions); when that service is not
 * mounted the plugin falls back to the live sessions' committed events. Only
 * sessions that are live, were created inside the window or have a log file that
 * changed inside it are read, so an older archived session is not scanned.
 *
 * No credential ever crosses the wire: only amounts, token counts and model ids.
 */

import fs from 'node:fs'

import { normalizeAccountBalance, normalizeApiKeyBalance } from './src/balance.js'
import { DEFAULT_RATES, costOfUsage, isPriced, normalizeRates } from './src/pricing.js'
import { familyOf, hourlyBuckets, sessionBreakdown, sessionHints, sumUsageRecords, usageRecords } from './src/usage.js'

/** Cordis plugin name. */
export const name = 'token-balance'

/** The authenticated API channel is the only required service. */
export const inject = ['connection']

const ROUTE = '/api/dsh-token-balance'

const BALANCE_URL = 'https://api.deepseek.com/user/balance'
const BALANCE_CACHE_MS = 30_000
const BALANCE_TIMEOUT_MS = 8_000
const API_KEY_REF = 'DEEPSEEK_API_KEY'
const BUILD_WAIT_MS = 15_000
const REPORT_CACHE_MS = 30_000
const REPORT_CACHE_LIMIT = 16
const HOUR_MS = 3_600_000
const HALF_HOUR_MS = 1_800_000
const RANGE_HOURS = [6, 12, 24, 48]
const DEFAULT_RANGE_HOURS = 24
const SESSION_CACHE_LIMIT = 600
const READ_CONCURRENCY = 4

/** Client identity the account service expects; the bundled runtime version is enough. */
const ACCOUNT_CLIENT = { version: '0.2.1-rc.5', locale: 'en', timezoneOffsetSeconds: 0 }

/** The rate table: plugin config override, then `rates.json`, then built-in defaults. */
function loadRates(config) {
  if (config !== null && typeof config === 'object' && config.rates !== null && typeof config.rates === 'object') {
    return normalizeRates(config.rates, 'config')
  }
  try {
    const raw = fs.readFileSync(new URL('./rates.json', import.meta.url), 'utf8')
    return normalizeRates(JSON.parse(raw), 'rates.json')
  } catch {
    return normalizeRates(DEFAULT_RATES, 'defaults')
  }
}

/** Optional service lookup that never throws for an absent service. */
function service(ctx, name) {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

function liveSessions(ctx) {
  const sessions = service(ctx, 'sessions')
  try {
    return sessions !== undefined && typeof sessions.list === 'function' ? sessions.list() : []
  } catch {
    return []
  }
}

function liveSession(ctx, sessionId) {
  const sessions = service(ctx, 'sessions')
  try {
    return sessions !== undefined && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
  } catch {
    return undefined
  }
}

function sessionIdOf(session) {
  const id = session?.id ?? session?.header?.id
  return typeof id === 'string' ? id : undefined
}

/** The current log length of a live session, or undefined when it cannot be read. */
function liveSeqOf(session) {
  try {
    const seq = session?.seq
    return typeof seq === 'number' && Number.isFinite(seq) ? seq : undefined
  } catch {
    return undefined
  }
}

/** Signed-in DeepSeek account wallet balance, when an account grant is present. */
async function accountBalance(ctx, currency) {
  try {
    const account = service(ctx, 'deepseekAccount')
    if (account === undefined || typeof account.getBalance !== 'function') return undefined
    return normalizeAccountBalance(await account.getBalance(ACCOUNT_CLIENT), currency)
  } catch {
    return undefined
  }
}

/** The stored DeepSeek API key, or undefined when none is configured. */
async function apiKeyOf(ctx) {
  try {
    const credentials = service(ctx, 'credentials')
    if (credentials !== undefined && typeof credentials.resolve === 'function') {
      const hit = await credentials.resolve(API_KEY_REF)
      if (hit !== undefined && typeof hit.value === 'string' && hit.value.length > 0) return hit.value
    }
  } catch {
    // Fall through to the ambient environment.
  }
  const ambient = process.env[API_KEY_REF]
  return typeof ambient === 'string' && ambient.length > 0 ? ambient : undefined
}

/** API-key balance from the official DeepSeek balance endpoint. */
async function apiKeyBalance(ctx, currency) {
  const apiKey = await apiKeyOf(ctx)
  if (apiKey === undefined) return { configured: false }
  try {
    const response = await fetch(BALANCE_URL, {
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      signal: AbortSignal.timeout(BALANCE_TIMEOUT_MS),
    })
    if (!response.ok) return { configured: true, source: 'api-key', error: `HTTP ${String(response.status)}` }
    return normalizeApiKeyBalance(await response.json(), currency)
  } catch (error) {
    return { configured: true, source: 'api-key', error: error instanceof Error ? error.message : String(error) }
  }
}

const json = (status, body) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })

/** When the log file of a stored session last changed, or undefined when DSH names no file. */
async function changedAt(location) {
  if (typeof location?.path !== 'string') return undefined
  try {
    return (await fs.promises.stat(location.path)).mtimeMs
  } catch {
    return undefined
  }
}

/** Split a list into chunks, for bounded-concurrency session reads. */
function chunks(list, size) {
  const result = []
  for (let index = 0; index < list.length; index += size) result.push(list.slice(index, index + size))
  return result
}

export function apply(ctx, config = {}) {
  const rates = loadRates(config)
  const cache = {
    balance: { at: 0, value: undefined, ready: false },
    reports: new Map(),
    sessions: new Map(),
  }

  /** Fetch and normalize the balance; cached briefly. */
  async function readBalance() {
    const now = Date.now()
    if (cache.balance.ready && now - cache.balance.at < BALANCE_CACHE_MS) return cache.balance.value
    const account = await accountBalance(ctx, rates.currency)
    const value = account ?? (await apiKeyBalance(ctx, rates.currency))
    cache.balance = { at: now, value, ready: true }
    return value
  }

  /**
   * One session's usage records, read once for persisted sessions and re-read
   * only when a live session's log grows.
   */
  async function sessionUsage(query, candidate, windowStart) {
    const cached = cache.sessions.get(candidate.id)
    // A cached read only covers requests inside the window it was read for;
    // a longer range re-reads that session once to pick up older events.
    const covers = cached !== undefined && cached.from <= windowStart
    if (covers) {
      if (!candidate.live && cached.complete && cached.revision === candidate.revision) return cached.usage
      if (candidate.live) {
        const seq = liveSeqOf(liveSession(ctx, candidate.id) ?? candidate.session)
        if (cached.complete === false && seq !== undefined && cached.seq === seq) return cached.usage
      }
    }
    const seqBefore = liveSeqOf(liveSession(ctx, candidate.id) ?? candidate.session)
    let events
    let inherited = 0
    if (query !== undefined && typeof query.readSession === 'function') {
      const result = await query.readSession(candidate.id)
      events = Array.isArray(result?.events) ? result.events : []
      inherited = result?.inheritedEventCount ?? 0
    } else {
      const session = liveSession(ctx, candidate.id) ?? candidate.session
      events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
      inherited = session?.inheritedEventCount ?? 0
    }
    // A fork starts with a copy of the events of its parent, whose tokens were paid there.
    const usage = usageRecords(events.slice(inherited), { from: windowStart })
    const seqAfter = liveSeqOf(liveSession(ctx, candidate.id) ?? candidate.session)
    // Cache the log length only when it did not move during the read; otherwise
    // the next poll re-reads rather than trusting a snapshot with a missing tail.
    const stableSeq = seqBefore !== undefined && seqBefore === seqAfter ? seqAfter : undefined
    const hints = sessionHints(events, candidate.header?.cwd)
    cache.sessions.set(candidate.id, { seq: stableSeq, complete: !candidate.live, revision: candidate.revision, from: windowStart, usage, project: hints.project, title: hints.title })
    return usage
  }

  /** The stored sessions by id, as the storage of DSH describes them without a read of their logs. */
  async function storedSessions() {
    const persistence = service(ctx, 'sessionPersistence')
    if (typeof persistence?.list !== 'function') return new Map()
    try {
      return new Map((await persistence.list()).map((snapshot) => [snapshot.header.id, snapshot]))
    } catch {
      return new Map()
    }
  }

  /**
   * Candidate sessions: live ones, plus stored ones that were created or changed inside
   * the window or were read before, as not every storage of DSH tells when one changed.
   * `headers` are those of all sessions.
   */
  async function candidates(query, windowStart) {
    if (query !== undefined && typeof query.listSessions === 'function') {
      try {
        const [records, stored] = await Promise.all([query.listSessions(), storedSessions()])
        const list = []
        const headers = []
        for (const record of Array.isArray(records) ? records : []) {
          const id = record?.header?.id
          if (typeof id !== 'string') continue
          headers.push(record.header)
          const createdAt = typeof record.header.createdAt === 'number' ? record.header.createdAt : 0
          const live = record.live === true
          const snapshot = stored.get(id)
          if (!live && createdAt < windowStart && !cache.sessions.has(id) && !((await changedAt(snapshot?.location)) >= windowStart)) continue
          list.push({ id, live, createdAt, header: record.header, revision: snapshot?.revision })
        }
        return { list, headers }
      } catch {
        // The persistence backend failed; fall back to the live sessions below.
      }
    }
    const list = liveSessions(ctx)
      .map((session) => ({
        id: sessionIdOf(session),
        live: true,
        session,
        header: session.header,
      }))
      .filter((candidate) => typeof candidate.id === 'string')
    return { list, headers: list.map(({ id, header }) => ({ ...header, id })) }
  }

  function prune(windowStart) {
    if (cache.sessions.size <= SESSION_CACHE_LIMIT) return
    for (const [id, entry] of cache.sessions) {
      const newest = entry.usage.reduce((max, record) => Math.max(max, record.time), 0)
      if (entry.complete && newest < windowStart) cache.sessions.delete(id)
      if (cache.sessions.size <= SESSION_CACHE_LIMIT) return
    }
  }

  /** The totals of a session with those of its subagents, whose part is told apart. */
  function sessionReport(sessionId, headers, records, costOf) {
    const family = familyOf(sessionId, headers)
    const own = records.filter((record) => record.sessionId === sessionId)
    const ofSubagents = records.filter((record) => record.sessionId !== sessionId && family.has(record.sessionId))
    return {
      ...sumUsageRecords([...own, ...ofSubagents], { costOf }),
      subagents: { count: new Set(ofSubagents.map((record) => record.sessionId)).size, ...sumUsageRecords(ofSubagents, { costOf }) },
    }
  }

  /** The models without a price, whose tokens count but add nothing to the cost. */
  function unpricedOf(records) {
    const requests = new Map()
    for (const { model } of records) if (!isPriced(rates, model)) requests.set(model, (requests.get(model) ?? 0) + 1)
    return [...requests].map(([model, count]) => ({ model, requests: count }))
  }

  let building = Promise.resolve()
  /** Reports are built one after the other: two at once would read and cache the same sessions for different ranges. */
  function inTurn(build) {
    const built = building.then(build)
    // A read that never ends holds the next report only for a while.
    building = Promise.race([built.catch(() => {}), new Promise((resolve) => { setTimeout(resolve, BUILD_WAIT_MS).unref() })])
    return built
  }

  async function buildReport(now, hours, sessionId) {
    const bucketMs = hours === 6 || hours === 12 ? HALF_HOUR_MS : hours === 48 ? 2 * HOUR_MS : HOUR_MS
    const end = Math.floor(now / bucketMs) * bucketMs + bucketMs
    const windowStart = end - hours * HOUR_MS
    const query = service(ctx, 'sessionQuery')
    const { list, headers } = await candidates(query, windowStart)
    for (const group of chunks(list, READ_CONCURRENCY)) {
      await Promise.all(
        group.map(async (candidate) => {
          try {
            await sessionUsage(query, candidate, windowStart)
          } catch {
            // One unreadable session must not blank the whole report.
          }
        }),
      )
    }
    const records = []
    for (const [id, entry] of cache.sessions) {
      for (const record of entry.usage) if (record.time >= windowStart) records.push({ ...record, sessionId: id })
    }
    const costOf = (record) => costOfUsage(rates, record.model, record.time, record)
    const metaById = new Map(list.map((candidate) => {
      const cached = cache.sessions.get(candidate.id)
      return [candidate.id, { header: candidate.header, project: cached?.project, title: cached?.title }]
    }))
    if (query !== undefined && typeof query.readTitleSnapshots === 'function' && list.length > 0) {
      try {
        const titles = await query.readTitleSnapshots(list.map((candidate) => candidate.id))
        for (const result of Array.isArray(titles) ? titles : []) {
          if (result?.status === 'fulfilled' && typeof result.value?.title?.title === 'string') {
            const meta = metaById.get(result.sessionId)
            if (meta !== undefined) meta.title = result.value.title.title
          }
        }
      } catch {
        // Titles are cosmetic; the breakdown still works with ids.
      }
    }
    const breakdown = sessionBreakdown(records, metaById, costOf)
    const window = hourlyBuckets(records, { now, hours, bucketMs, costOf })
    const inWindow = records.filter((record) => record.time < end)
    const session = sessionId === undefined ? null : sessionReport(sessionId, headers, inWindow, costOf)
    // Keep a stable legend/stack order for the shipped models; unknown models follow by size.
    const preferred = ['deepseek-v4-pro', 'deepseek-flash']
    window.models.sort((a, b) => {
      const rankA = preferred.indexOf(a.id)
      const rankB = preferred.indexOf(b.id)
      if (rankA !== -1 || rankB !== -1) return (rankA === -1 ? preferred.length : rankA) - (rankB === -1 ? preferred.length : rankB)
      return b.totalTokens - a.totalTokens
    })
    prune(windowStart)
    return {
      rates: {
        currency: rates.currency,
        unit: rates.unit,
        source: rates.source,
        docs: rates.docs,
        fetched: rates.fetched,
      },
      window,
      session,
      breakdown,
      unpriced: unpricedOf(inWindow),
      meta: { sessionSource: query === undefined ? 'live' : 'sessionQuery', sessions: list.length },
      updatedAt: now,
    }
  }

  /** One report per requested range/session; cached briefly and coalesced per key. */
  function readReport(hours, sessionId) {
    const key = hours + '|' + (sessionId === undefined ? '' : sessionId)
    const now = Date.now()
    const cached = cache.reports.get(key)
    if (cached !== undefined && cached.value !== undefined && now - cached.at < REPORT_CACHE_MS) return Promise.resolve(cached.value)
    if (cached !== undefined && cached.pending !== undefined) return cached.pending
    const pending = inTurn(() => buildReport(now, hours, sessionId))
      .then((value) => {
        cache.reports.set(key, { at: Date.now(), value, pending: undefined })
        return value
      })
      .catch((error) => {
        cache.reports.delete(key)
        throw error
      })
    cache.reports.set(key, { at: 0, value: undefined, pending })
    if (cache.reports.size > REPORT_CACHE_LIMIT) {
      for (const oldest of cache.reports.keys()) {
        if (cache.reports.size <= REPORT_CACHE_LIMIT) break
        if (oldest !== key) cache.reports.delete(oldest)
      }
    }
    return pending
  }

  /** The body of the route: balance and report fail on their own. */
  async function readAll(hours, sessionId) {
    const [balanceResult, reportResult] = await Promise.allSettled([readBalance(), readReport(hours, sessionId)])
    const errorOf = ({ reason }) => (reason instanceof Error ? reason.message : String(reason))
    if (balanceResult.status === 'rejected' && reportResult.status === 'rejected') throw reportResult.reason
    return {
      balance: balanceResult.value ?? null,
      updatedAt: Date.now(),
      ...(reportResult.status === 'fulfilled'
        ? reportResult.value
        : { window: null, rates: null, meta: { sessionSource: 'unavailable', sessions: 0 }, error: errorOf(reportResult) }),
    }
  }

  // DSH checks the login and the origin of a request before it calls a route of this channel.
  ctx.connection.fetch.register({
    path: ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const { searchParams } = new URL(request.url)
      const requestedHours = Number(searchParams.get('hours'))
      const hours = RANGE_HOURS.includes(requestedHours) ? requestedHours : DEFAULT_RANGE_HOURS
      try {
        return json(200, await readAll(hours, searchParams.get('sessionId') || undefined))
      } catch (error) {
        return json(500, { error: error instanceof Error ? error.message : String(error) })
      }
    },
  })

  // Other plugins of this DSH read the same values in the process, without HTTP.
  ctx.provide('tokenBalance', Object.freeze({ readBalance }))
}
