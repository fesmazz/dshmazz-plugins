import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { ageLock, makeHome, openStore, pageInput, placeLock, rootOf, steppedFs, suspendAt, treeOf } from './helpers/store.js'
import { startWriter } from './helpers/spawn.js'

const lockOf = (home) => join(rootOf(home), 'lock')
/** Only Linux shows here whether a process is suspended. */
const NEEDS_PROC = { skip: process.platform === 'linux' ? false : 'needs /proc' }
const LEFTOVER = '.new-0123456789abcdef'

/** One artifact, and leftovers of a stopped write beside and inside it. */
async function makeStore(t, options) {
  const home = makeHome(t)
  const { id } = await openStore(home).create(pageInput())
  const addLeftovers = () => {
    fs.mkdirSync(join(rootOf(home), LEFTOVER), { mode: 0o700 })
    fs.mkdirSync(join(rootOf(home), id, 'v/2'), { mode: 0o700 })
  }
  const hasLeftovers = () => [LEFTOVER, `${id}/v/2`].some((name) => fs.existsSync(join(rootOf(home), name)))
  return { home, id, store: openStore(home, options), addLeftovers, hasLeftovers }
}

/** Wait until `isTrue` holds; the test fails after five seconds. */
async function until(isTrue) {
  for (let i = 0; i < 500; i++) {
    if (isTrue()) return
    await sleep(10)
  }
  assert.fail('this did not happen in time')
}

test('two processes that write together lose no version and no artifact', async (t) => {
  const { home, id, store } = await makeStore(t)
  const callsOf = (who) => Array.from({ length: 12 }, (_, i) => [
    ['update', { id, baseVersion: 1, html: `${who} ${i}` }], ['create', pageInput({ title: `${who} ${i}`, html: `${who} ${i}` })],
  ]).flat()
  const results = await Promise.all(['a', 'b'].map((who) => startWriter({ home, calls: callsOf(who), retry: true }).done))
  const answers = results.flatMap((result) => result.answers)
  assert.ok(answers.every(({ ok }) => ok), JSON.stringify(answers.find(({ ok }) => !ok)))
  const { meta } = await store.meta({ id })
  assert.equal(meta.versions.length, 25)
  const texts = await Promise.all(meta.versions.slice(1).map(async ({ n }) => (await store.read({ id, version: n })).html))
  const expected = ['a', 'b'].flatMap((who) => Array.from({ length: 12 }, (_, i) => `${who} ${i}`))
  assert.deepEqual([...texts].sort(), [...expected].sort())
  // Each process sees its own versions in the order in which it wrote them.
  for (const who of ['a', 'b']) assert.deepEqual(texts.filter((text) => text.startsWith(who)), expected.filter((text) => text.startsWith(who)))
  const { rows } = await store.list()
  assert.deepEqual(rows.map(({ title }) => title).sort(), ['A page', ...expected].sort())
  assert.deepEqual(fs.readdirSync(rootOf(home)).filter((name) => name.startsWith('.') || name === 'lock'), [])
})

test('of two processes on one base version one wins and the other is told', async (t) => {
  const { home, id, store } = await makeStore(t)
  const results = await Promise.all(['a', 'b'].map((who) => startWriter({ home, calls: [['update', { id, baseVersion: 1, html: who }]] }).done))
  const answers = results.map((result) => result.answers[0])
  assert.deepEqual(answers.map(({ ok, code }) => code ?? ok).sort(), [true, 'version-conflict'])
  assert.equal((await store.read({ id })).html, ['a', 'b'][answers.findIndex(({ ok }) => ok)])
})

test('every change waits for the lock and then runs', async (t) => {
  const inputs = { create: () => pageInput(), update: (id) => ({ id, baseVersion: 1, html: 'two' }), restore: (id) => ({ id, version: 1, baseVersion: 2 }), remove: (id) => ({ id }) }
  for (const [action, inputOf] of Object.entries(inputs)) {
    const { home, id, store } = await makeStore(t)
    if (action === 'restore') await store.update({ id, baseVersion: 1, html: 'two' })
    placeLock(home)
    const before = treeOf(home)
    let answer
    const call = store[action](inputOf(id)).then((value) => { answer = value })
    await sleep(120)
    assert.equal(answer, undefined, action)
    assert.deepEqual(treeOf(home), before, action)
    fs.rmSync(lockOf(home))
    await call
    assert.equal(answer.ok, true, action)
    assert.ok(!fs.existsSync(lockOf(home)))
  }
})

test('a change that waited too long answers store-busy and changes nothing', async (t) => {
  const { home, id, store, addLeftovers } = await makeStore(t, { lockWaitMs: 80 })
  addLeftovers()
  placeLock(home)
  const before = treeOf(home)
  for (const call of [store.create(pageInput()), store.update({ id, baseVersion: 1, html: 'x' }), store.restore({ id, version: 1, baseVersion: 1 }), store.remove({ id })]) assert.equal((await call).code, 'store-busy')
  assert.deepEqual(treeOf(home), before)
  assert.equal((await store.read({ id })).html, '<h1>one</h1>')
})

test('the wait is five seconds', async (t) => {
  const { home, store } = await makeStore(t)
  placeLock(home)
  const start = performance.now()
  assert.equal((await store.create(pageInput())).code, 'store-busy')
  const waited = performance.now() - start
  assert.ok(waited >= 5000 && waited < 7000, String(waited))
})

test('a stop of the call ends the wait', async (t) => {
  const { home, store } = await makeStore(t)
  placeLock(home)
  const stop = new AbortController()
  const call = store.create(pageInput(), { signal: stop.signal })
  await sleep(50)
  stop.abort()
  assert.equal((await call).code, 'cancelled')
})

test('a start with a busy lock does not wait, and the next write cleans up', async (t) => {
  const { home, store, addLeftovers, hasLeftovers } = await makeStore(t)
  addLeftovers()
  placeLock(home)
  const start = performance.now()
  assert.deepEqual(await store.cleanUp(), { ok: true, cleaned: false })
  assert.ok(performance.now() - start < 1000)
  assert.ok(hasLeftovers())
  fs.rmSync(lockOf(home))
  assert.equal((await store.create(pageInput())).ok, true)
  assert.ok(!hasLeftovers())
})

test('a start with a free lock cleans up', async (t) => {
  const { store, addLeftovers, hasLeftovers } = await makeStore(t)
  addLeftovers()
  assert.deepEqual(await store.cleanUp(), { ok: true, cleaned: true })
  assert.ok(!hasLeftovers())
})

test('a lock older than a minute is removed, a younger one is not', async (t) => {
  const { home, store } = await makeStore(t, { lockWaitMs: 60 })
  for (const [seconds, isOld] of [[50, false], [61, true], [-50, false], [-3600, true]]) {
    placeLock(home)
    ageLock(home, seconds)
    assert.equal((await store.create(pageInput())).ok, isOld, String(seconds))
    assert.equal(fs.existsSync(lockOf(home)), !isOld)
  }
  assert.deepEqual(fs.readdirSync(rootOf(home)).filter((name) => name.startsWith('.')), [])
})

test('an old lock that is a folder or a link is removed without what it points to', async (t) => {
  const { home, store } = await makeStore(t, { lockWaitMs: 60 })
  fs.mkdirSync(lockOf(home))
  ageLock(home)
  assert.equal((await store.create(pageInput())).ok, true)
  fs.writeFileSync(join(home, 'outside'), 'kept')
  fs.symlinkSync(join(home, 'outside'), lockOf(home))
  const old = Date.now() / 1000 - 100
  fs.lutimesSync(lockOf(home), old, old)
  assert.equal((await store.create(pageInput())).ok, true)
  assert.equal(fs.readFileSync(join(home, 'outside'), 'utf8'), 'kept')
})

test('a new lock that takes the place of the old one at that moment goes back', async (t) => {
  const { home } = await makeStore(t)
  placeLock(home, 'old')
  ageLock(home)
  const backend = steppedFs(({ name, path }) => {
    if (name !== 'rename' || path !== lockOf(home)) return
    fs.rmSync(lockOf(home))
    placeLock(home, 'of a faster process')
  })
  assert.equal((await openStore(home, { backend, lockWaitMs: 60 }).create(pageInput())).code, 'store-busy')
  assert.equal(fs.readFileSync(lockOf(home), 'utf8'), 'of a faster process')
  assert.deepEqual(fs.readdirSync(rootOf(home)).filter((name) => name.startsWith('.')), [])
})

test('a writer that lost its token stops before the commit', async (t) => {
  for (const [action, step, part = ''] of [['create', 'mkdir'], ['update', 'mkdir'], ['update', 'open'], ['restore', 'open'], ['update', 'open', '/.meta-'], ['restore', 'open', '/.meta-'], ['remove', undefined]]) {
    const { home, id, store } = await makeStore(t)
    await store.update({ id, baseVersion: 1, html: 'two' })
    const lose = () => { fs.rmSync(lockOf(home)); placeLock(home) }
    let seen = false
    const backend = steppedFs(({ name, path }) => {
      if (seen || name !== step || path === lockOf(home) || !path.includes(part)) return
      seen = true
      lose()
    }, step === undefined ? { readdir: async (...args) => { if (!seen) { seen = true; lose() } return fs.promises.readdir(...args) } } : {})
    const inputs = { create: pageInput(), update: { id, baseVersion: 2, html: 'three' }, restore: { id, version: 1, baseVersion: 2 }, remove: { id } }
    const where = `${action} ${step} ${part}`
    assert.equal((await openStore(home, { backend })[action](inputs[action])).code, 'store-busy', where)
    assert.ok(seen)
    assert.equal(fs.readFileSync(lockOf(home), 'utf8'), 'of another process', where)
    const { rows } = await store.list()
    assert.deepEqual(rows.map(({ version }) => version), [2], where)
    // The lock is checked before the version gets its name, not only before `meta.json`.
    if (part === '') assert.deepEqual(fs.readdirSync(join(rootOf(home), id, 'v')), ['1', '2'], where)
  }
})

test('a cleanup that lost its token removes nothing more', async (t) => {
  const { home, addLeftovers, hasLeftovers } = await makeStore(t)
  addLeftovers()
  let seen = false
  const readdir = async (...args) => {
    if (!seen) { seen = true; fs.rmSync(lockOf(home)); placeLock(home) }
    return fs.promises.readdir(...args)
  }
  assert.deepEqual(await openStore(home, { backend: steppedFs(() => {}, { readdir }) }).cleanUp(), { ok: true, cleaned: false })
  assert.ok(hasLeftovers())
})

test('a process that was suspended too long finds its lock gone and does not overwrite', NEEDS_PROC, async (t) => {
  const { home, id, store } = await makeStore(t)
  const { child, done } = startWriter({ home, calls: [['update', { id, baseVersion: 1, html: 'late' }]], pauseAtCommit: true })
  t.after(() => child.kill('SIGKILL'))
  // The writer is past its last check here, which is the narrowest case: it stands right before the rename.
  await until(() => fs.readdirSync(join(rootOf(home), id)).some((name) => name.startsWith('.meta-')) && isStopped(child.pid))
  ageLock(home)
  assert.equal((await store.update({ id, baseVersion: 1, html: 'in time' })).version, 2)
  child.kill('SIGCONT')
  const { answers } = await done
  assert.equal(answers[0].code, 'write-failed')
  assert.equal((await store.read({ id })).html, 'in time')
  assert.equal((await store.meta({ id })).meta.versions.length, 2)
  assert.ok(!fs.existsSync(lockOf(home)))
})

test('a suspended process that commits just before the cleanup keeps its version', NEEDS_PROC, async (t) => {
  const { home, id, store } = await makeStore(t)
  const { child, done } = startWriter({ home, calls: [['update', { id, baseVersion: 1, html: 'late' }]], pauseAtCommit: true })
  t.after(() => child.kill('SIGKILL'))
  await until(() => fs.readdirSync(join(rootOf(home), id)).some((name) => name.startsWith('.meta-')) && isStopped(child.pid))
  ageLock(home)
  const backend = steppedFs(async ({ name, path }) => {
    if (name !== 'rename' || !path.includes('.meta-')) return
    child.kill('SIGCONT')
    await done
  })
  // The other process has read version 1 by now and must not work on with it.
  assert.equal((await openStore(home, { backend }).update({ id, baseVersion: 1, html: 'in time' })).code, 'version-conflict')
  assert.equal((await done).answers[0].version, 2)
  assert.equal((await store.read({ id })).html, 'late')
})

test('the lock is a private file that holds a token', async (t) => {
  const { home } = await makeStore(t)
  let seen
  const backend = steppedFs(({ name }) => {
    if (name === 'mkdir') seen ??= { mode: fs.statSync(lockOf(home)).mode & 0o777, text: fs.readFileSync(lockOf(home), 'utf8') }
  })
  // The mode must not depend on the mask of the process.
  const mask = process.umask(0)
  try {
    assert.equal((await openStore(home, { backend }).create(pageInput())).ok, true)
  } finally {
    process.umask(mask)
  }
  assert.equal(seen.mode, 0o600)
  assert.match(seen.text, /^[0-9a-f]{32}$/)
})

const isMetaCommit = ({ name, path }) => name === 'rename' && /\.meta-[0-9a-f]{16}$/.test(path)

test('a late writer that commits between any two reads of a cleanup keeps its version', async (t) => {
  // The late writer stands right before its commit and goes on before or after read `at` of the other process.
  for (const action of ['create', 'update', 'cleanUp']) {
    for (const when of ['before', 'after']) {
      for (let at = 1, isDone = false; !isDone; at++) {
        const where = `${action}, ${when} read ${at}`
        const { home, id, store } = await makeStore(t)
        const late = suspendAt(isMetaCommit)
        const call = openStore(home, { backend: late.backend }).update({ id, baseVersion: 1, html: 'late' })
        await late.reached
        ageLock(home)
        let reads = 0
        const letGo = async () => { late.goOn(); await call }
        const reading = (name) => async (path, ...more) => {
          const isCounted = String(path).startsWith(join(rootOf(home), id)) || path === rootOf(home)
          const isNow = isCounted && ++reads === at
          if (isNow && when === 'before') await letGo()
          const value = await fs.promises[name](path, ...more)
          if (isNow && when === 'after') await letGo()
          return value
        }
        let movedListed = false
        const watch = ({ name, path }) => { if (name === 'rename' && path.endsWith('/v/2')) movedListed ||= JSON.parse(fs.readFileSync(join(rootOf(home), id, 'meta.json'), 'utf8')).versions.length === 2 }
        const other = openStore(home, { backend: steppedFs(watch, { readdir: reading('readdir'), open: reading('open') }) })
        const answer = await other[action](action === 'create' ? pageInput({ title: 'Other' }) : { id, baseVersion: 1, html: 'other' })
        isDone = reads < at
        await letGo()
        const wasLate = (await call).ok
        assert.equal(movedListed, false, `${where}: a committed version was taken out, if only for a moment`)
        // Exactly one of the two versions 2 exists, and the other writer knows that it has none.
        if (action === 'update') assert.deepEqual([answer.ok, answer.code], wasLate ? [false, 'version-conflict'] : [true, undefined], where)
        else assert.equal(answer.ok, true, where)
        const read = await store.read({ id })
        assert.deepEqual([read.ok, read.html], [true, wasLate ? 'late' : action === 'update' ? 'other' : '<h1>one</h1>'], where)
        assert.equal((await store.update({ id, baseVersion: read.latest, html: 'next' })).ok, true, where)
      }
    }
  }
})

test('a late create is committed whole or not at all', async (t) => {
  const { home, store } = await makeStore(t)
  const late = suspendAt(({ name, path, target }) => name === 'rename' && /\.new-[0-9a-f]{16}$/.test(path) && /\/[a-z2-7]{16}$/.test(target))
  const call = openStore(home, { backend: late.backend }).create(pageInput({ title: 'Late' }))
  await late.reached
  ageLock(home)
  // The cleanup of the other process is in the middle of removing the unfinished folder.
  const rm = async (path, options) => {
    if (path.includes('.new-')) {
      fs.rmSync(join(path, 'v'), { recursive: true })
      late.goOn()
      await call
    }
    return fs.promises.rm(path, options)
  }
  assert.equal((await openStore(home, { backend: steppedFs(() => {}, { rm }) }).cleanUp()).cleaned, true)
  assert.equal((await call).ok, false)
  assert.deepEqual((await store.list()).rows.map(({ title, damaged }) => [title, damaged]), [['A page', undefined]])
})

test('a cleanup that is suspended before any of its steps removes no version of another writer', async (t) => {
  for (let at = 1, isDone = false; !isDone; at++) {
    const { home, id, store, addLeftovers } = await makeStore(t)
    addLeftovers()
    const slow = suspendAt(({ index }) => index === at)
    const call = openStore(home, { backend: slow.backend }).cleanUp()
    isDone = await Promise.race([slow.reached.then(() => false), call.then(() => true)])
    ageLock(home)
    assert.equal((await store.update({ id, baseVersion: 1, html: 'real' })).version, 2, `step ${at}`)
    slow.goOn()
    assert.equal((await call).ok, true)
    assert.equal((await store.read({ id })).html, 'real', `step ${at}`)
    assert.deepEqual(fs.readdirSync(join(rootOf(home), id)).sort(), ['meta.json', 'v'], `step ${at}`)
  }
})

test('a version that a late cleanup has taken out is put back, by it or by the next one', async (t) => {
  for (const isStopped of [false, true]) {
    const { home, id, store, addLeftovers } = await makeStore(t)
    addLeftovers()
    // The cleanup stands before it takes `v/2` out. Another writer makes the real `v/2` and stands before its commit.
    const slow = suspendAt(({ name, path }) => name === 'rename' && path.endsWith('/v/2'))
    const removals = []
    const backend = { ...slow.backend, promises: { ...slow.backend.promises, rename: async (from, to) => {
      if (isStopped && to.endsWith('/v/2')) throw new Error('this process has ended')
      return slow.backend.promises.rename(from, to)
    }, rm: async (path, options) => { removals.push(path); return slow.backend.promises.rm(path, options) } } }
    const cleanup = openStore(home, { backend }).cleanUp()
    await slow.reached
    ageLock(home)
    const writer = suspendAt(isMetaCommit)
    const call = openStore(home, { backend: writer.backend }).update({ id, baseVersion: 1, html: 'real' })
    await writer.reached
    slow.goOn()
    assert.deepEqual(await cleanup, { ok: true, cleaned: false })
    assert.ok(!removals.some((path) => path.includes('.old-')))
    writer.goOn()
    assert.equal((await call).version, 2)
    assert.equal((await store.read({ id })).code, isStopped ? 'damaged' : undefined)
    assert.equal((await store.cleanUp()).cleaned, true)
    assert.equal((await store.read({ id })).html, 'real')
    assert.deepEqual(fs.readdirSync(join(rootOf(home), id)).sort(), ['meta.json', 'v'])
  }
})

test('a version folder that was taken out and is not listed is removed by the next cleanup', async (t) => {
  const { home, id, store } = await makeStore(t)
  for (const name of ['.old-2-0123456789abcdef', '.old-1-0123456789abcdef']) fs.mkdirSync(join(rootOf(home), id, name))
  assert.equal((await store.cleanUp()).cleaned, true)
  assert.deepEqual(fs.readdirSync(join(rootOf(home), id)).sort(), ['meta.json', 'v'])
  assert.equal((await store.read({ id })).ok, true)
})

/** True when the system shows the process as stopped. */
function isStopped(pid) {
  try {
    return /\) T /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'))
  } catch {
    return false
  }
}
