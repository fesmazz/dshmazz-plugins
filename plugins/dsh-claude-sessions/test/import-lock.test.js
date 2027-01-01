import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGate, scanCharge } from '../src/gate.js'
import { uuidOf } from './fixtures/make-links.js'
import { makeService, plain } from './helpers/service.js'

// AC-31: the lock, the charge and the abort listener are held until `close`
// returned, and are given back on every path.

const SMALL = { 'limits.maxNodes': 1000 }
const deferred = () => {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}
const several = (count) => (tree) => Array.from({ length: count }, (_, n) => plain(tree.project, n))

/** Change the write handles of the fake persistence. */
function onHandles(setup, change) {
  const { create } = setup.ctx.sessionPersistence
  setup.ctx.sessionPersistence.create = async (...args) => {
    const handle = await create(...args)
    return { ...handle, ...change(handle) }
  }
}

test('until a late close returns, the transcript is busy and its charge is held', async (t) => {
  // Room for one import with its scan, and not for a second one beside it.
  const setup = makeService(t, { transcripts: several(2), config: { ...SMALL, 'import.budgetBytes': 1.5 * 1024 * 1024 } })
  const shown = [await setup.preview(), await setup.preview({}, { n: 1 })]
  const [closing, close] = [deferred(), deferred()]
  onHandles(setup, (handle) => ({ async close() { closing.resolve(); await close.promise; await handle.close() } }))
  setup.ctx.approval.enqueue('allowed-once', 'allowed-once', 'allowed-once', 'allowed-once')
  const run = ({ reference, previewToken }) => setup.call('import', { session: reference, previewToken })
  let isDone = false
  const first = run(shown[0]).then((result) => { isDone = true; return result })
  await closing.promise
  assert.equal((await run(shown[0])).code, 'busy', 'the same transcript')
  assert.equal((await setup.call('preview', { session: shown[0].reference })).code, 'busy', 'a preview of it')
  assert.equal((await run(shown[1])).code, 'busy', 'the budget')
  assert.deepEqual([isDone, setup.stored.size], [false, 1])
  close.resolve()
  assert.equal((await first).ok, true)
  assert.equal((await run(shown[1])).ok, true)
})

test('the third of three previews at once is busy before a line is read', async (t) => {
  const scans = []
  const [release, two] = [deferred(), deferred()]
  const setup = makeService(t, {
    transcripts: several(3),
    config: { 'import.budgetBytes': 384 * 1024 * 1024 },
    watchStore: (store) => ({ ...store, scan: async (ref, ...rest) => {
      scans.push(ref.transcriptId)
      if (scans.length === 2) two.resolve()
      await release.promise
      return store.scan(ref, ...rest)
    } }),
  })
  // A scan table is charged with 160 MB by default, so this budget holds two.
  assert.equal(scanCharge(setup.tree.config), 160000000)
  const { candidates } = await setup.call('list')
  const [first, second] = candidates.map(({ reference }, n) => (n < 2 ? setup.call('preview', { session: reference }) : null))
  await two.promise
  assert.equal((await setup.call('preview', { session: candidates[2].reference })).code, 'busy')
  // The two previews look at their files at the same time, so either can be first here.
  assert.deepEqual([...scans].sort(), [uuidOf(0), uuidOf(1)].sort())
  release.resolve()
  assert.deepEqual([(await first).ok, (await second).ok], [true, true])
  assert.equal((await setup.call('preview', { session: candidates[2].reference })).ok, true)
})

test('the default budget holds one scan at a time', async (t) => {
  const [scanning, release] = [deferred(), deferred()]
  const setup = makeService(t, { transcripts: several(2), watchStore: (store) => ({ ...store, scan: async (...args) => {
    scanning.resolve()
    await release.promise
    return store.scan(...args)
  } }) })
  const { candidates: [one, two] } = await setup.call('list')
  const first = setup.call('preview', { session: one.reference })
  await scanning.promise
  assert.equal((await setup.call('preview', { session: two.reference })).code, 'busy')
  release.resolve()
  assert.equal((await first).ok, true)
  assert.equal((await setup.call('preview', { session: two.reference })).ok, true)
})

test('everything is given back on every path that ends an import', async (t) => {
  const fail = async () => { throw new Error('x') }
  const breaks = {
    'the scan': ({ store }) => { store.scan = async () => ({ ok: false, code: 'io-error', message: 'x' }) },
    'a throw in the reader': ({ store }) => { store.scan = fail },
    'a line': ({ store }) => { store.readLine = async () => ({ ok: false, code: 'stale-index', message: 'x' }) },
    prepare: ({ ctx }) => { ctx.sessions.prepare = () => { throw new Error('x') } },
    create: ({ ctx }) => { ctx.sessionPersistence.create = fail },
    append: (setup) => onHandles(setup, () => ({ append: fail })),
    flush: (setup) => onHandles(setup, () => ({ flush: fail })),
    close: (setup) => onHandles(setup, () => ({ close: fail })),
    attach: ({ ctx }) => { ctx.workspaceRegistry.create = fail },
  }
  for (const [name, breakIt] of Object.entries(breaks)) {
    let store
    let whole
    const setup = makeService(t, {
      config: { ...SMALL, 'import.budgetBytes': 1.5 * 1024 * 1024 },
      watchStore: (real) => { whole = { ...real }; store = { ...real }; return store },
    })
    // The service copies no method of the store, so a change counts at once.
    const failed = await setup.import({}, { between: () => breakIt({ ...setup, store }) })
    assert.equal(failed.ok, false, name)
    Object.assign(store, whole)
    const after = await setup.preview()
    assert.equal(after.ok, true, `${name}: ${after.code}`)
  }
})

test('unload stops an import before the Session is created, and not after', async (t) => {
  const early = makeService(t)
  const { request } = early.ctx.approval
  early.ctx.approval.request = async (question) => { early.unload.abort(); return request(question) }
  assert.equal((await early.import()).code, 'aborted')
  assert.equal(early.stored.size, 0)

  const late = makeService(t)
  onHandles(late, (handle) => ({ async append(events) { late.unload.abort(); await handle.append(events) } }))
  const done = await late.import()
  assert.equal(done.ok, true, done.message)
  assert.equal([...late.stored.values()][0].events.length, done.counts.events)
})

test('a call that is cancelled during its scan gives everything back', async (t) => {
  for (const how of ['the caller', 'the plugin']) {
    let stop = () => {}
    const setup = makeService(t, {
      config: { ...SMALL, 'import.budgetBytes': 1.5 * 1024 * 1024 },
      watchStore: (store) => ({ ...store, scan: async (ref, options) => {
        const found = await store.scan(ref, options)
        stop()
        return options.signal.aborted ? { ok: false, code: 'aborted', message: 'x' } : found
      } }),
    })
    const own = new AbortController()
    stop = () => (how === 'the caller' ? own : setup.unload).abort()
    const { reference } = (await setup.call('list')).candidates[0]
    assert.equal((await setup.call('preview', { session: reference }, { signal: own.signal })).code, 'aborted', how)
    stop = () => {}
    // After the end of the plugin nothing runs any more, so only the other one can show it here.
    const after = await setup.call('preview', { session: reference })
    assert.equal(after.code, how === 'the caller' ? undefined : 'aborted', after.message)
  }
})

test('the gate holds nothing after an abort, whatever the work was doing', async () => {
  for (const abort of ['caller', 'unload']) {
    const signals = { caller: new AbortController(), unload: new AbortController() }
    const gate = createGate({ budgetBytes: 100, unload: signals.unload.signal })
    for (const end of [async () => ({ ok: false, code: 'aborted' }), async () => { throw new Error('x') }]) {
      const work = async (admission) => {
        assert.ok(admission.lock('a').ok && admission.reserve(100).ok)
        signals[abort].abort()
        assert.equal(admission.signal.aborted, true)
        return end()
      }
      await gate.run({ signal: signals.caller.signal }, work).catch(() => {})
      assert.deepEqual(gate.usage(), { locks: 0, bytes: 0 }, abort)
      signals.caller = new AbortController()
    }
  }
})

test('a cancelled call writes nothing', async (t) => {
  const own = new AbortController()
  const setup = makeService(t)
  setup.ctx.sessions.prepare = ((prepare) => (...args) => { own.abort(); return prepare(...args) })(setup.ctx.sessions.prepare)
  assert.equal((await setup.import({}, { signal: own.signal })).code, 'aborted')
  assert.equal(setup.stored.size, 0)
})
