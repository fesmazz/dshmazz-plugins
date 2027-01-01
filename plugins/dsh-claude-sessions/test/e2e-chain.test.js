import { test } from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import dgram from 'node:dgram'
import dns from 'node:dns'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import tls from 'node:tls'
import { SEED_EVENT_TYPES, validateSeed } from '../src/seed.js'
import { uuidOf } from './fixtures/make-links.js'
import { historyOf } from './fakes/dsh.js'
import { TOOLS, buildWorld, inEnvironment, startPlugin, travel } from './helpers/journey.js'
import { plain } from './helpers/service.js'
import './helpers/umask.js'

// The real chain from `apply` to the stored Session, over files on disk and the fakes
// of DSH: threat model 7, steps 2, 3 and 5 (the charge, its lifetime and the three
// codes), and INV-1, INV-4, INV-5 and INV-6 on the whole way.

const MiB = 1024 * 1024
/** Room for one import with its scan, and not for a second one beside it. */
const TIGHT = { 'limits.maxNodes': 1000, 'import.budgetBytes': 1.5 * MiB }

/** A store with two sessions of 40 KiB each, and the calls of an agent. */
async function makeChain(t, config, run) {
  const outDir = mkdtempSync(join(tmpdir(), 'claude-chain-'))
  t.after(() => rmSync(outDir, { recursive: true, force: true }))
  const big = (tree, n) => plain(tree.project, n).prompt('word '.repeat(8000))
  const world = buildWorld(outDir, { transcripts: (tree) => [big(tree, 0), big(tree, 1)] })
  await inEnvironment(world, async () => {
    const { ctx, openPlain, call, unload } = startPlugin(world, { ...TIGHT, ...config })
    const agent = await openPlain()
    const { value: { candidates } } = await call(agent, 'list')
    const session = (n) => candidates.find(({ transcriptId }) => transcriptId === uuidOf(n)).reference
    const preview = async (n) => (await call(agent, 'preview', { session: session(n) })).value
    const importOne = async (n, { previewToken }) => {
      ctx.approval.enqueue('allowed-once')
      return (await call(agent, 'import', { session: session(n), previewToken })).value
    }
    await run({ ctx, preview, importOne, unload, stored: ctx.sessionPersistence.store })
  })
}

const deferred = () => {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

test('a seed that DSH refuses is invalid-input, and nothing is stored', async (t) => {
  await makeChain(t, {}, async ({ ctx, preview, importOne, stored }) => {
    const shown = await preview(0)
    const { prepare } = ctx.sessions
    ctx.sessions.prepare = () => { throw new Error('/secret/place') }
    const refused = await importOne(0, shown)
    assert.deepEqual([refused.ok, refused.code, stored.size], [false, 'invalid-input', 0])
    assert.ok(!JSON.stringify(refused).includes('/secret'))
    ctx.sessions.prepare = prepare
    assert.equal((await importOne(0, await preview(0))).ok, true, 'the charge and the lock were given back')
  })
})

test('a session over the whole budget is too-large, and stays so', async (t) => {
  await makeChain(t, { 'import.budgetBytes': MiB + 200_000 }, async ({ preview, stored }) => {
    // The scan fits alone; four times the 40 KiB and the floor of 1 MiB do as well.
    assert.equal((await preview(0)).ok, true)
    assert.equal(stored.size, 0)
  })
  await makeChain(t, { 'import.budgetBytes': MiB }, async ({ preview }) => {
    for (const n of [0, 1, 0]) assert.equal((await preview(n)).code, 'too-large', 'it does not change with a repeat')
  })
})

test('a session with too many events is too-large, and nothing is stored', async (t) => {
  await makeChain(t, { 'import.maxEvents': 10 }, async ({ preview, importOne, stored }) => {
    const refused = await importOne(0, await preview(0))
    assert.deepEqual([refused.code, stored.size], ['too-large', 0])
  })
})

test('until DSH has closed the Session, the same transcript and the budget are busy', async (t) => {
  await makeChain(t, {}, async ({ ctx, preview, importOne, stored }) => {
    const shown = [await preview(0), await preview(1)]
    const [closing, close] = [deferred(), deferred()]
    const { create } = ctx.sessionPersistence
    ctx.sessionPersistence.create = async (...args) => {
      const handle = await create(...args)
      return { ...handle, async close() { closing.resolve(); await close.promise; await handle.close() } }
    }
    const first = importOne(0, shown[0])
    await closing.promise
    assert.equal((await importOne(0, shown[0])).code, 'busy', 'the lock')
    assert.equal((await preview(0)).code, 'busy', 'the lock, for a preview')
    assert.equal((await importOne(1, shown[1])).code, 'busy', 'the budget')
    assert.equal(stored.size, 1)
    close.resolve()
    assert.equal((await first).ok, true)
    assert.equal((await importOne(1, shown[1])).ok, true, 'busy was no lasting answer')
  })
})

test('a failure of the store gives the charge back, and unload ends the work', async (t) => {
  await makeChain(t, {}, async ({ ctx, preview, importOne, unload }) => {
    const { create } = ctx.sessionPersistence
    const shown = await preview(0)
    ctx.sessionPersistence.create = async () => { throw new Error('full') }
    assert.equal((await importOne(0, shown)).ok, false)
    ctx.sessionPersistence.create = create
    const [one, other] = [await preview(1), await preview(0)]
    assert.deepEqual([one.ok, other.ok], [true, true])
    unload()
    assert.equal((await importOne(0, other)).code, 'aborted')
  })
})

/** Let every way to start a process or to reach the network throw and be counted. */
function closeTheWorld(t) {
  const used = []
  const close = (target, names) => {
    for (const name of names) t.mock.method(target, name, () => { used.push(name); throw new Error(`${name} was called`) })
  }
  close(childProcess, ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'])
  close(net, ['connect', 'createConnection', 'createServer'])
  close(tls, ['connect'])
  close(dgram, ['createSocket'])
  close(dns, ['lookup', 'resolve'])
  for (const target of [http, https]) close(target, ['request', 'get'])
  close(globalThis, ['fetch', 'WebSocket'])
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  return used
}

test('the whole way starts no process, uses no network and runs no call of the history', async (t) => {
  const outDir = mkdtempSync(join(tmpdir(), 'claude-chain-'))
  t.after(() => rmSync(outDir, { recursive: true, force: true }))
  const world = buildWorld(outDir)
  const used = closeTheWorld(t)
  const { ctx } = await inEnvironment(world, () => travel(world))
  assert.deepEqual(used, [])
  // A restored child is idle: no model call, no message, and its tools are fakes without a body.
  assert.deepEqual([ctx.subagents.modelCalls, ctx.subagents.messages, ctx.subagents.notices], [[], [], []])
  assert.ok(TOOLS.every((name) => ctx.tools.get(name).execute === undefined))

  const sessions = [...ctx.sessionPersistence.store.values()]
  assert.equal(sessions.length, 3)
  for (const { header, events, inheritedEventCount } of sessions) {
    const seed = header.origin === 'subagent' ? historyOf({ events, inheritedEventCount }) : events
    // DSH adds the time and the parent of a restored child to the header by itself.
    const { version, id, cwd } = header
    assert.deepEqual(validateSeed(seed, { version, id, createdAt: seed[0].time, cwd, isSeeded: false }), { ok: true, value: true })
    for (const { type } of seed) assert.ok(SEED_EVENT_TYPES.includes(type), type)
    for (const key of Object.keys(header)) assert.ok(['version', 'id', 'createdAt', 'cwd', 'isSeeded', 'parentSession', 'origin', 'delegationDepth'].includes(key), key)
  }
  assert.equal(ctx.approval.requests.length, 1, 'one question for the whole confirmed list')
})

test('negative control: a process and a request are counted', async (t) => {
  const used = closeTheWorld(t)
  const named = await import('node:child_process')
  assert.throws(() => named.spawn('true'), /was called/)
  assert.throws(() => fetch('http://localhost'), /was called/)
  assert.throws(() => http.get('http://localhost'), /was called/)
  assert.deepEqual(used, ['spawn', 'fetch', 'get'])
})
