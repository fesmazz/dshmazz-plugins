import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply, inject } from '../index.js'
import { DEFAULT_RATES, costOfUsage, normalizeRates } from '../src/pricing.js'

// The ambient key must not turn a unit test into a network call.
process.env.DEEPSEEK_API_KEY = ''

const HOUR = 3_600_000
const RATES = normalizeRates(DEFAULT_RATES, 'test')

function usage(inputTokens, extra = {}) {
  return { inputTokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: inputTokens, ...extra }
}

function message(time, model, counts) {
  return { type: 'assistant/message', time, data: { usage: counts, message: { source: { model } } } }
}

function harness(options = {}) {
  const sessions = options.sessions ?? []
  const routes = []
  const services = {
    sessions: { list: () => sessions, get: (id) => sessions.find((session) => session.id === id) },
    sessionQuery: options.sessionQuery,
    sessionPersistence: options.sessionPersistence,
    deepseekAccount: options.account,
  }
  const ctx = {
    get: (name) => services[name],
    provide: (name, value) => { services[name] = value },
    connection: { fetch: { register: (route) => routes.push(route) } },
  }
  apply(ctx)
  return {
    routes,
    services,
    async call(query = '') {
      const response = await routes[0].fetch(new Request(`http://dsh.test/api/dsh-token-balance${query}`))
      return { status: response.status, headers: response.headers, body: await response.json() }
    },
  }
}

function readyAccount(total = '10.35') {
  return {
    async getBalance() {
      return { status: 'ready', value: [{ currency: 'USD', balance: total }], bonusWallets: [] }
    },
  }
}

test('the route reports balance and a 24-hour per-model usage window', async () => {
  const now = Date.now()
  const flashTime = now - HOUR
  const proTime = now - 2 * HOUR
  const events = [
    message(flashTime, 'deepseek-flash', usage(1_000_000)),
    message(proTime, 'deepseek-v4-pro', usage(2_000_000)),
  ]
  const session = {
    id: 's1',
    header: { id: 's1', createdAt: now - 3 * HOUR },
    seq: events.length,
    snapshotEvents: () => events,
  }
  const result = await harness({ sessions: [session], account: readyAccount() }).call()
  assert.equal(result.status, 200)
  const { balance, window, rates } = result.body
  assert.equal(balance.total, '10.35')
  assert.equal(rates.currency, 'USD')
  assert.equal(window.buckets.length, 24)
  assert.equal(window.totals.requests, 2)
  assert.equal(window.totals.totalTokens, 3_000_000)
  assert.deepEqual(window.models.map((model) => model.id), ['deepseek-v4-pro', 'deepseek-flash'])
  const expected =
    costOfUsage(RATES, 'deepseek-flash', flashTime, usage(1_000_000)) +
    costOfUsage(RATES, 'deepseek-v4-pro', proTime, usage(2_000_000))
  assert.ok(Math.abs(window.totals.cost - expected) < 1e-9, 'estimated cost uses per-model peak/off-peak prices')
})

test('the route reads persisted sessions through sessionQuery', async () => {
  const now = Date.now()
  const events = [message(now - 30 * 60_000, 'deepseek-flash', usage(4_000))]
  const sessionQuery = {
    async listSessions() {
      return [{ header: { id: 'p1', createdAt: now - 5 * HOUR }, live: false, persisted: true }]
    },
    async readSession() {
      return { events }
    },
  }
  const result = await harness({ sessionQuery }).call()
  assert.equal(result.status, 200)
  assert.equal(result.body.window.totals.requests, 1)
  assert.equal(result.body.window.totals.totalTokens, 4_000)
})

test('one unreadable session does not blank the report', async () => {
  const now = Date.now()
  const sessionQuery = {
    async listSessions() {
      return [
        { header: { id: 'bad', createdAt: now - HOUR }, live: false },
        { header: { id: 'good', createdAt: now - HOUR }, live: false },
      ]
    },
    async readSession(id) {
      if (id === 'bad') throw new Error('corrupt')
      return { events: [message(now - 1_000, 'deepseek-flash', usage(10))] }
    },
  }
  const result = await harness({ sessionQuery }).call()
  assert.equal(result.status, 200)
  assert.equal(result.body.window.totals.requests, 1)
})

test('the route honours range and session parameters', async () => {
  const now = Date.now()
  const events = [
    message(now - 30 * 60_000, 'deepseek-flash', usage(2_000_000)),
    message(now - 8 * HOUR, 'deepseek-flash', usage(1_000_000)),
  ]
  const session = { id: 's1', header: { id: 's1', createdAt: now - 9 * HOUR }, seq: events.length, snapshotEvents: () => events }
  const app = harness({ sessions: [session], account: readyAccount() })
  const six = await app.call('?hours=6&sessionId=s1')
  assert.equal(six.body.window.hours, 6)
  assert.equal(six.body.window.buckets.length, 12)
  assert.equal(six.body.window.bucketMs, 30 * 60 * 1000)
  assert.equal(six.body.session.requests, 1)
  const long = await app.call('?hours=48&sessionId=s1')
  assert.equal(long.body.window.hours, 48)
  assert.equal(long.body.window.buckets.length, 24)
  assert.equal(long.body.window.bucketMs, 2 * HOUR)
  assert.equal(long.body.session.requests, 2)
  const fallback = await app.call('?hours=7')
  assert.equal(fallback.body.window.hours, 24)
  assert.equal(fallback.body.window.buckets.length, 24)
  assert.equal(fallback.body.session, null)
})

test('an empty history still returns a zeroed 24-hour window', async () => {
  const result = await harness({}).call()
  assert.equal(result.status, 200)
  assert.equal(result.body.window.buckets.length, 24)
  assert.equal(result.body.window.totals.requests, 0)
  assert.deepEqual(result.body.window.models, [])
  assert.equal(result.body.balance.configured, false)
})

test('the route is one of the channel of DSH that checks login and origin, for reads only', async () => {
  const { routes } = harness()
  assert.deepEqual(inject, ['connection'])
  assert.deepEqual(routes.map(({ path, methods, requestBody }) => [path, methods, requestBody]), [['/api/dsh-token-balance', ['GET'], 'buffered']])
  assert.equal((await harness().call()).headers.get('cache-control'), 'no-store')
})

test('other plugins get the balance as a service', async () => {
  const { services } = harness({ account: readyAccount('7.5') })
  assert.equal((await services.tokenBalance.readBalance()).total, '7.5')
})

test('a fork does not count the events that it copied from its parent', async () => {
  const now = Date.now()
  const copied = [message(now - 2 * HOUR, 'deepseek-flash', usage(1_000)), message(now - 2 * HOUR, 'deepseek-flash', usage(1_000))]
  const sessionQuery = {
    listSessions: async () => [{ header: { id: 'parent', createdAt: now - 3 * HOUR } }, { header: { id: 'fork', createdAt: now - HOUR, parentSession: 'parent' } }],
    readSession: async (id) => (id === 'parent' ? { events: copied, inheritedEventCount: 0 } : { events: [...copied, message(now - 1_000, 'deepseek-flash', usage(5))], inheritedEventCount: 2 }),
  }
  const { body } = await harness({ sessionQuery }).call('?sessionId=fork')
  assert.deepEqual([body.window.totals.totalTokens, body.session.totalTokens], [2_005, 5])
})

test('an older stored session counts when its log changed inside the window, and is read again only after a change', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'token-balance-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const now = Date.now()
  const fileOf = (id, at) => {
    const path = join(dir, id)
    writeFileSync(path, '')
    utimesSync(path, at / 1000, at / 1000)
    return { kind: 'jsonl', path }
  }
  const reads = []
  let revision = 'r1'
  const headers = ['resumed', 'idle', 'nowhere'].map((id) => ({ id, createdAt: now - 90 * HOUR }))
  const locations = { resumed: fileOf('resumed', now - HOUR), idle: fileOf('idle', now - 80 * HOUR), nowhere: undefined }
  const app = harness({
    sessionQuery: {
      listSessions: async () => headers.map((header) => ({ header, live: false })),
      readSession: async (id) => { reads.push(id); return { events: [message(now - 80 * HOUR, 'deepseek-flash', usage(7)), message(now - HOUR, 'deepseek-flash', usage(11 * reads.length))] } },
    },
    sessionPersistence: { list: async () => headers.map((header) => ({ header, revision, location: locations[header.id] })) },
  })
  assert.equal((await app.call()).body.window.totals.totalTokens, 11)
  // Another session in the request makes a new report with the same cache of sessions.
  await app.call('?sessionId=a')
  assert.deepEqual(reads, ['resumed'])
  revision = 'r2'
  assert.equal((await app.call('?sessionId=b')).body.window.totals.totalTokens, 22)
})

test('a session has the cost of its subagents, of every depth, and not that of a fork', async () => {
  const now = Date.now()
  const headers = [
    { id: 'main', createdAt: now - HOUR },
    { id: 'grandchild', createdAt: now - HOUR, origin: 'subagent', parentSession: 'child' },
    { id: 'child', createdAt: now - HOUR, origin: 'subagent', parentSession: 'main' },
    { id: 'fork', createdAt: now - HOUR, parentSession: 'main' },
  ]
  const sessionQuery = {
    listSessions: async () => headers.map((header) => ({ header })),
    readSession: async () => ({ events: [message(now - 1_000, 'deepseek-flash', usage(10))] }),
  }
  const { body: { session, window } } = await harness({ sessionQuery }).call('?sessionId=main')
  assert.deepEqual([session.totalTokens, session.requests, session.subagents.count, session.subagents.totalTokens], [30, 3, 2, 20])
  assert.equal(window.totals.totalTokens, 40)
})

test('a subagent counts when the one between it and the session was not used in the range', async () => {
  const now = Date.now()
  const headers = [
    { id: 'main', createdAt: now - HOUR },
    { id: 'child', createdAt: now - 90 * HOUR, origin: 'subagent', parentSession: 'main' },
    { id: 'grandchild', createdAt: now - HOUR, origin: 'subagent', parentSession: 'child' },
  ]
  const sessionQuery = {
    listSessions: async () => headers.map((header) => ({ header })),
    readSession: async () => ({ events: [message(now - 1_000, 'deepseek-flash', usage(10))] }),
  }
  const { body: { session } } = await harness({ sessionQuery }).call('?sessionId=main')
  assert.deepEqual([session.totalTokens, session.subagents.count], [20, 1])
})

test('two ranges that are asked for at the same time both count all of theirs', async () => {
  const now = Date.now()
  let waits = 20
  const sessionQuery = {
    listSessions: async () => [{ header: { id: 's', createdAt: now - 50 * HOUR }, live: true }],
    readSession: async () => {
      // The first read takes longer than the second.
      await new Promise((resolve) => { setTimeout(resolve, waits); waits = 0 })
      return { events: [message(now - 30 * HOUR, 'deepseek-flash', usage(100)), message(now - HOUR, 'deepseek-flash', usage(1))] }
    },
  }
  const app = harness({ sessionQuery })
  const [day, two] = await Promise.all([app.call('?hours=24'), app.call('?hours=48')])
  assert.deepEqual([day.body.window.totals.totalTokens, two.body.window.totals.totalTokens], [1, 101])
})

test('a session that was read live counts to its end when the storage does not tell that it changed', async () => {
  const now = Date.now()
  let live = true
  const sessionQuery = {
    listSessions: async () => [{ header: { id: 's', createdAt: now - 90 * HOUR }, live }],
    readSession: async () => ({ events: [message(now - HOUR, 'deepseek-flash', usage(live ? 1 : 5))] }),
  }
  const app = harness({ sessionQuery })
  await app.call()
  live = false
  assert.equal((await app.call('?sessionId=a')).body.window.totals.totalTokens, 5)
})

test('a model without a price is named and adds no cost', async () => {
  const now = Date.now()
  const sessionQuery = {
    listSessions: async () => [{ header: { id: 's', createdAt: now - HOUR } }],
    readSession: async () => ({ events: [message(now - 1_000, 'other-model', usage(1_000_000)), message(now - 1_000, 'other-model', usage(1)), message(now - 1_000, 'deepseek-v4-flash-old', usage(1))] }),
  }
  const { body } = await harness({ sessionQuery }).call()
  assert.deepEqual(body.unpriced, [{ model: 'other-model', requests: 2 }])
  assert.ok(body.window.totals.cost > 0 && body.window.totals.cost < 0.01)
  assert.equal(body.window.totals.requests, 3)
})
