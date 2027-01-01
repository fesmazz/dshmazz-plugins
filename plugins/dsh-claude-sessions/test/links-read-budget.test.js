import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { MAX_HITS, createReadBudget } from '../src/links-read.js'
import { family } from './helpers/service.js'
import { localOf, makeRestore, treeOf } from './helpers/restore.js'

// AC-52, T-59: only confirmed linked sessions can be read, with secrets masked and
// within a budget for each turn, each tree and each search. A breach has a code.

const ID = { linkedId: localOf(1) }
const read = (setup, args = ID, exec = {}) => setup.call('links_read', args, { agent: setup.root, ...exec })
/** End the open turn of an agent and start the next one. */
function nextTurn({ session: { events } }) {
  const { turn } = events.findLast(({ type }) => type === 'turn/start').data
  for (const [type, data] of [['turn/end', { turn, reason: { kind: 'completed' } }], ['turn/start', { turn: turn + 1 }]]) events.push({ type, seq: events.length, time: 0, data })
}

test('a turn has links.readsPerTurn reads, whatever they give', async (t) => {
  const setup = await makeRestore(t, { config: { 'links.readsPerTurn': 3 } })
  assert.equal((await read(setup)).ok, true)
  assert.equal((await read(setup, { query: 'x' })).ok, true)
  assert.equal((await read(setup, { ...ID, before: 'no such line' })).code, 'line-not-found')
  const refused = await read(setup)
  assert.deepEqual([refused.code, refused.messages], ['busy', undefined])
  assert.equal((await read(setup, { linkedId: localOf(9) })).code, 'not-on-list', 'a refused id is not counted')
  nextTurn(setup.root)
  assert.equal((await read(setup)).ok, true)
})

test('a call that finds the gate busy uses up no read, and calls at the same time never pass the limit', async (t) => {
  let release
  const waiting = new Promise((resolve) => { release = resolve })
  let scans = 0
  let isHeld = false
  const setup = await makeRestore(t, { config: { 'links.readsPerTurn': 3 }, watchStore: (store) => ({ ...store, scan: async (...args) => {
    if (isHeld) { scans++; await waiting }
    return store.scan(...args)
  } }) })
  isHeld = true
  const calls = Array.from({ length: 8 }, (_, n) => read(setup, [ID, { linkedId: localOf(2) }, { query: 'start' }][n % 3]))
  setTimeout(release, 20)
  const done = await Promise.all(calls)
  assert.deepEqual([done.filter(({ ok }) => ok).length, scans], [1, 1])
  assert.ok(done.filter(({ ok }) => !ok).every(({ code }) => code === 'busy'))
  isHeld = false
  assert.deepEqual([(await read(setup)).ok, (await read(setup)).ok, (await read(setup)).code], [true, true, 'busy'])
})

test('a call is taken back only in its own turn', () => {
  const budget = createReadBudget({ 'links.readsPerTurn': 1 })
  const first = budget.countCall('a', 1)
  first.value()
  const second = budget.countCall('a', 1)
  assert.deepEqual([second.ok, budget.countCall('a', 1).code], [true, 'busy'])
  assert.equal(budget.countCall('a', 2).ok, true)
  second.value()
  first.value()
  assert.equal(budget.countCall('a', 2).code, 'busy')
})

test('a page that is too large for the memory budget says what helps', async (t) => {
  const transcripts = (at) => {
    const made = family(at.project, 1)
    for (let i = 0; i < 4; i++) made.children[0].add('user', { message: { role: 'user', content: [{ type: 'text', text: `picture ${i}` }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(200_000) } }] } })
    return made.all
  }
  const setup = await makeRestore(t, { children: [1], transcripts, config: { 'limits.maxNodes': 1000 } })
  const agent = await setup.restart({ 'import.budgetBytes': 2.5 * 1024 * 1024 })
  const page = await read(setup, ID, { agent })
  assert.equal(page.code, 'too-large')
  assert.match(page.message, /smaller `limit`/)
  assert.doesNotMatch(page.message, /linked sessions|window/)
  assert.equal((await read(setup, { ...ID, limit: 1 }, { agent })).ok, true, 'the advice works')
  const small = await setup.restart({ 'import.budgetBytes': 1.5 * 1024 * 1024 })
  assert.match((await read(setup, { ...ID, limit: 1 }, { agent: small })).message, /^This message.*Raise import\.budgetBytes/)
})

test('a busy gate says that one session is read at a time and that a page can hold it', async (t) => {
  let release
  const waiting = new Promise((resolve) => { release = resolve })
  let isHeld = false
  const setup = await makeRestore(t, { watchStore: (store) => ({ ...store, scan: async (...args) => { if (isHeld) await waiting; return store.scan(...args) } }) })
  isHeld = true
  const first = read(setup)
  await new Promise((resolve) => { setTimeout(resolve, 20) })
  const { code, message } = await read(setup, { linkedId: localOf(2) })
  assert.equal(code, 'busy')
  assert.match(message, /only one is read at a time.*a page or search of a linked session/)
  release()
  assert.equal((await first).ok, true)
})

test('without a turn from DSH one count holds for the whole Session', async (t) => {
  const setup = await makeRestore(t, { config: { 'links.readsPerTurn': 2 } })
  setup.ctx.agents.turnBoundaryOf = () => { throw new Error('x') }
  for (const code of [undefined, undefined, 'busy']) {
    assert.equal((await read(setup)).code, code)
    nextTurn(setup.root)
  }
})

test('the text that a tree may read has a limit, and an answer over it is not given in part', async (t) => {
  const transcripts = (at) => {
    const made = family(at.project, 2)
    for (const one of made.children) for (let i = 0; i < 10; i++) one.prompt('y'.repeat(1000))
    return made.all
  }
  const setup = await makeRestore(t, { transcripts, config: { 'links.readsPerTurn': 100, 'links.readBytesPerTree': 5000 } })
  const refused = await read(setup)
  assert.equal(refused.code, 'too-large')
  assert.doesNotMatch(refused.text, /yyy/)
  assert.equal((await read(setup, { ...ID, limit: 3 })).messages.length, 3)
  assert.equal((await read(setup, { linkedId: localOf(2), limit: 3 })).code, 'too-large', 'one budget for all linked sessions')
  assert.equal((await read(setup, { ...ID, limit: 1 })).ok, true, 'what is left can be used')
  nextTurn(setup.root)
  assert.equal((await read(setup, { ...ID, limit: 1 })).code, 'too-large', 'a new turn gives nothing back')
})

test('a search whose time is over has no answer', async (t) => {
  for (const at of [0, 3]) {
    const own = new AbortController()
    let lines = 0
    let isArmed = false
    const setup = await makeRestore(t, {
      deps: { deadline: () => own.signal },
      watchStore: (store) => ({ ...store, readLine: (...args) => { if (isArmed && lines++ === at) own.abort(); return store.readLine(...args) } }),
    })
    isArmed = true
    const refused = await read(setup, { query: 'start' })
    assert.deepEqual([refused.code, refused.hits], ['too-large', undefined])
    assert.match(refused.message, /links\.searchTimeMs/)
  }
  const cancelled = new AbortController()
  let isArmed = false
  const setup = await makeRestore(t, { watchStore: (store) => ({ ...store, readLine: (...args) => { if (isArmed) cancelled.abort(); return store.readLine(...args) } }) })
  isArmed = true
  assert.equal((await read(setup, { query: 'start' }, { signal: cancelled.signal })).code, 'aborted', 'a cancelled call is no slow search')
})

test('secrets are masked before the search and before the cut', async (t) => {
  const token = `ghp_${'a1B2'.repeat(9)}`
  const transcripts = (at) => {
    const made = family(at.project, 1)
    made.children[0].prompt(`the key is ${token} keep it`)
    return made.all
  }
  const setup = await makeRestore(t, { children: [1], transcripts })
  const page = await read(setup)
  assert.ok(!JSON.stringify(page.value).includes(token.slice(4)))
  assert.match(page.text, /\[redacted:/)
  assert.deepEqual((await read(setup, { query: token.slice(0, 12) })).hits, [], 'a search tells nothing about a masked text')
  assert.ok(!(await read(setup, { query: 'the key is' })).text.includes(token.slice(4)))
})

test('a transcript that is not the confirmed one is not read', async (t) => {
  const setup = await makeRestore(t)
  const text = readFileSync(setup.files[1], 'utf8')
  writeFileSync(setup.files[1], text.replace('start', 'other'))
  assert.equal((await read(setup)).code, 'child-changed')
  assert.equal((await read(setup, { query: 'other' })).code, 'child-changed')
  assert.equal((await read(setup, { query: 'other' })).child, localOf(1))
  rmSync(setup.files[1])
  assert.equal((await read(setup)).code, 'child-changed')
})

test('a transcript that is replaced while it is read gives nothing', async (t) => {
  for (const args of [ID, { query: 'go on' }]) {
    let isArmed = false
    const setup = await makeRestore(t, { children: [1], watchStore: (store) => ({ ...store, readLine: async (...rest) => {
      const line = await store.readLine(...rest)
      if (isArmed) { isArmed = false; writeFileSync(setup.files[1], readFileSync(setup.files[1], 'utf8').replaceAll('go on', 'no go')) }
      return line
    } }) })
    isArmed = true
    assert.equal((await read(setup, args)).code, 'child-changed')
  }
})

test('a read takes the lock and the budget of the gate and gives them back', async (t) => {
  let release
  const waiting = new Promise((resolve) => { release = resolve })
  let entered
  const started = new Promise((resolve) => { entered = resolve })
  let isHeld = false
  const setup = await makeRestore(t, { watchStore: (store) => ({ ...store, scan: async (...args) => {
    if (isHeld) { isHeld = false; entered(); await waiting }
    return store.scan(...args)
  } }) })
  isHeld = true
  const first = read(setup)
  await started
  assert.equal((await read(setup)).code, 'busy')
  assert.equal((await setup.restore(({ linkedIds: [localOf(1)] }))).code, 'busy')
  release()
  assert.equal((await first).ok, true)
  assert.equal((await setup.restore()).ok, true)
  const small = await makeRestore(t, { transcripts: treeOf(2), config: { 'limits.maxNodes': 1000 } })
  const agent = await small.restart({ 'import.budgetBytes': 1024 * 1024 })
  assert.equal((await read(small, ID, { agent })).code, 'too-large')
})

test('the counts of many Sessions stay bounded', () => {
  const budget = createReadBudget({ 'links.readsPerTurn': 1, 'links.readBytesPerTree': 10 })
  assert.deepEqual([budget.countCall('a', 1).ok, budget.countCall('a', 1).code, budget.countCall('a', 2).ok], [true, 'busy', true])
  assert.deepEqual([budget.take('a', 10).ok, budget.take('a', 1).code, budget.take('b', 11).code], [true, 'too-large', 'too-large'])
  for (let i = 0; i < 1024; i++) budget.take(`r${i}`, 1)
  assert.equal(budget.take('a', 10).ok, true, 'the oldest was dropped')
})

test('a search gives the charge of one transcript back before it opens the next', async (t) => {
  const setup = await makeRestore(t, { config: { 'limits.maxNodes': 3000 } })
  // Room for one table of lines and not for two.
  const agent = await setup.restart({ 'import.budgetBytes': 1024 * 1024 })
  const { hits } = await read(setup, { query: 'start' }, { agent })
  assert.deepEqual(new Set(hits.map(({ linkedId }) => linkedId)), new Set([localOf(1), localOf(2)]))
})

test('a transcript that is replaced just before a search stops at its limit gives nothing', async (t) => {
  let left = Infinity
  const transcripts = (at) => {
    const made = family(at.project, 1)
    for (let i = 0; i <= MAX_HITS; i++) made.children[0].prompt('needle')
    return made.all
  }
  const setup = await makeRestore(t, { children: [1], transcripts, watchStore: (store) => ({ ...store, readLine: async (...args) => {
    const line = await store.readLine(...args)
    if (--left === 0) writeFileSync(setup.files[1], readFileSync(setup.files[1], 'utf8').replace('start', 'STArt'))
    return line
  } }) })
  // The two lines of the fixture and every hit: nothing is read after the change.
  left = 2 + MAX_HITS + 1
  assert.equal((await read(setup, { query: 'needle' })).code, 'child-changed')
  assert.ok(left <= 0)
})

test('an answer over the limit says what can still fit, for a page and for a search', () => {
  const { message } = createReadBudget({ 'links.readBytesPerTree': 1 }).take('a', 2)
  assert.match(message, /smaller `limit`, or a search in one linked session/)
})

test('a read over the limit says whether the others have ended', async (t) => {
  const setup = await makeRestore(t, { config: { 'links.readsPerTurn': 3 } })
  const done = await Promise.all(Array.from({ length: 10 }, () => read(setup)))
  const early = done.slice(3)
  for (const { code, message } of early) {
    assert.equal(code, 'busy')
    assert.match(message, /^This read was not started: 3 other reads of linked sessions are not finished, .* try again when they have ended\.$/)
  }
  // The two that found the gate busy were given back, so the advice is true.
  assert.equal(done.filter(({ ok }) => ok).length, 1)
  assert.deepEqual([(await read(setup)).ok, (await read(setup)).ok], [true, true])
  assert.match((await read(setup)).message, /^Linked sessions were read 3 times in this turn, .* in the next turn\.$/)
})
