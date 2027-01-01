import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hasCode } from '../src/codes.js'
import { continuation, governedBy, refreshContinuation } from '../src/deliver.js'
import '../src/import.js'
import { loadPack } from '../src/instructions.js'
import { rulesText } from '../src/notice-template.js'
import { createSession, pluginSessions } from './fakes/dsh.js'
import { importedSession, makeDelivery, plainSession, rulesFile, skillFile, skillOf, withNotice } from './helpers/delivery.js'

// AC-51: the listener runs for every agent of the Host, so whatever breaks
// inside it, the agent is created, later listeners run and a code is counted.

const SENTINEL = '/secret/place/sentinel'
const FILES = { 'work/app/.claude/rules/r.md': 'Use tabs.', 'work/app/.claude/settings.json': rulesFile('Bash(rm:*)') }
const boom = () => { throw new Error(SENTINEL) }
/** A deadline that the test ends by hand. */
const manualDeadline = () => {
  const controller = new AbortController()
  return { deadline: () => controller.signal, expire: () => controller.abort() }
}
const deferred = () => Promise.withResolvers()

/** Create an agent and check that DSH would not notice a failure. */
async function openSafely(delivery, session, payload) {
  let later = 0
  delivery.ctx.on('agent/created', () => { later++ })
  const agent = await delivery.open(session, payload)
  assert.equal(later, 1, 'a later listener did not run')
  for (const code of delivery.codes) assert.ok(hasCode(code), code)
  assert.ok(!delivery.logged.join().includes(SENTINEL))
  return agent
}

test('a Session whose events cannot be read is unreadable, and its agent exists', async (t) => {
  const throwing = plainSession('a', '/work')
  throwing.snapshotEvents = boom
  const missing = plainSession('b', '/work')
  delete missing.snapshotEvents
  const odd = plainSession('c', '/work')
  odd.snapshotEvents = () => ({ length: 0 })
  for (const session of [throwing, missing, odd]) {
    const delivery = makeDelivery(t)
    const agent = await openSafely(delivery, session)
    assert.deepEqual([continuation(agent).state, delivery.codes], ['unreadable', ['listener-failed']])
    assert.match(delivery.textFor(agent), /^Warning \(marker-degraded\): .* could not read this Session/)
    assert.ok(!delivery.textFor(agent).includes(rulesText()))
  }
})

test('a pack that rejects, throws, fails or is malformed gives a degraded Session', async (t) => {
  const failures = {
    rejects: async () => boom(), throws: boom, fails: async () => ({ ok: false, code: 'cwd-missing', message: SENTINEL }),
    empty: async () => undefined, malformed: async () => ({ ok: true, value: { sections: 'x' } }),
  }
  for (const [name, load] of Object.entries(failures)) {
    const delivery = makeDelivery(t, { files: FILES, services: { loadPack: load } })
    const agent = await openSafely(delivery, importedSession(1, delivery.tree.project))
    const entry = continuation(agent)
    assert.deepEqual([entry.state, entry.rules, delivery.codes], ['degraded', { deny: [], ask: [] }, ['listener-failed']], name)
    assert.deepEqual(entry.warnings, [{ code: 'marker-degraded', count: 1 }])
    assert.ok(entry.marker, 'the marker itself was read')
    assert.ok(delivery.textFor(agent).startsWith(rulesText()))
    assert.match(delivery.textFor(agent), /could not be loaded for this Session/)
  }
})

test('a missing header cwd degrades the Session', async (t) => {
  const delivery = makeDelivery(t, { files: FILES })
  const session = importedSession(1, delivery.tree.project)
  const agent = await openSafely(delivery, createSession(session.id, { ...session.header, cwd: undefined }, session.events))
  assert.equal(continuation(agent).state, 'degraded')
})

test('a pack that hangs is left after the time cap and arrives later', async (t) => {
  const { deadline, expire } = manualDeadline()
  const gate = deferred()
  const delivery = makeDelivery(t, {
    files: { ...FILES, 'work/app/.claude/skills/s/SKILL.md': skillFile('s') },
    services: { deadline, loadPack: async (...args) => { await gate.promise; return loadPack(...args) } },
  })
  const opening = openSafely(delivery, importedSession(1, delivery.tree.project, { skills: [skillOf('s')] }))
  expire()
  const agent = await opening
  assert.deepEqual([continuation(agent).state, delivery.codes], ['degraded', ['listener-timeout']])
  assert.ok(delivery.textFor(agent).startsWith(rulesText()))
  assert.ok(!delivery.textFor(agent).includes('Use tabs'))

  gate.resolve()
  while (agent.skills.length === 0) await new Promise(setImmediate)
  assert.deepEqual([continuation(agent).state, continuation(agent).rules.deny.length], ['marked', 1])
  assert.match(delivery.textFor(agent), /Use tabs/)
})

test('the cap is delivery.loadTimeoutMs, and a cancelled creation is no timeout', async (t) => {
  const asked = []
  const never = new AbortController().signal
  const delivery = makeDelivery(t, {
    config: { 'delivery.loadTimeoutMs': 1234 },
    services: { deadline: (ms) => { asked.push(ms); return never }, loadPack: () => new Promise(() => {}) },
  })
  const agent = await openSafely(delivery, importedSession(1, delivery.tree.project), { signal: AbortSignal.abort() })
  assert.deepEqual([asked, delivery.codes, continuation(agent).state], [[1234], [], 'degraded'])
})

test('a real time cap ends the wait', async (t) => {
  const delivery = makeDelivery(t, { config: { 'delivery.loadTimeoutMs': 20 }, services: { loadPack: () => new Promise(() => {}) } })
  const alive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(alive))
  await openSafely(delivery, importedSession(1, delivery.tree.project))
  assert.deepEqual(delivery.codes, ['listener-timeout'])
})

test('a slow pack never delays an unmarked Session, and it loads no pack', async (t) => {
  let loads = 0
  const delivery = makeDelivery(t, { services: { loadPack: () => { loads++; return new Promise(() => {}) } } })
  await openSafely(delivery, plainSession('other', delivery.tree.project))
  assert.equal(loads, 0)
})

test('an older load never overwrites a newer one', async (t) => {
  const gates = [deferred(), deferred()]
  const packs = [...gates]
  const delivery = makeDelivery(t, { files: FILES, services: { loadPack: () => packs.shift().promise } })
  const session = importedSession(1, delivery.tree.project)
  const opening = [delivery.open(session), delivery.open(session)]
  const { value } = await loadPack({ cwdLocal: delivery.tree.project, config: delivery.tree.config, home: delivery.tree.home }, delivery.tree.seam)
  gates[1].resolve({ ok: true, value })
  const agent = await opening[1]
  gates[0].resolve({ ok: true, value: { ...value, permissions: { deny: [], ask: [] } } })
  await opening[0]
  assert.equal(continuation(agent).rules.deny.length, 1)
})

test('failing services around the pack are contained', async (t) => {
  const cases = {
    skills: { exposeSkills: boom }, parents: { sessions: { get: boom, prepare: pluginSessions().prepare } }, tools: { tools: { get: boom } },
  }
  for (const [name, services] of Object.entries(cases)) {
    const delivery = makeDelivery(t, { files: FILES, services })
    const session = importedSession(1, delivery.tree.project, { skills: [skillOf('s')], header: name === 'parents' ? { parentSession: 'x' } : {} })
    const agent = await openSafely(delivery, session)
    assert.equal(governedBy(agent).session, session, name)
    assert.equal(typeof delivery.textFor(agent), 'string')
    assert.deepEqual(delivery.codes, ['listener-failed'], name)
    if (name !== 'skills') assert.match(delivery.textFor(agent), /Use tabs/, name)
  }
})

test('a payload without a usable agent is contained', async (t) => {
  const delivery = makeDelivery(t)
  for (const payload of [undefined, {}, { agent: null }, { agent: {} }, { agent: { get session() { return boom() } } }]) {
    assert.equal(await delivery.ctx.serial('agent/created', payload), undefined)
  }
  assert.equal(delivery.codes.length, 5)
  for (const agent of [undefined, null, {}, { session: null }]) assert.deepEqual([continuation(agent), governedBy(agent)], [undefined, undefined])
})

test('the canary reports a changed accessor once, at registration', async (t) => {
  const { prepare } = pluginSessions()
  const broken = [boom, undefined, (...args) => ({ ...prepare(...args), snapshotEvents: undefined }), (...args) => ({ ...prepare(...args), header: {} })]
  assert.deepEqual(makeDelivery(t).codes, [])
  for (const change of broken) assert.deepEqual(makeDelivery(t, { services: { sessions: { get() {}, prepare: change } } }).codes, ['marker-read-canary-failed'])
})

test('a failing tool lookup is counted once and the text is delivered', async (t) => {
  const delivery = makeDelivery(t, { files: FILES, services: { tools: { get: boom } } })
  const agent = await openSafely(delivery, importedSession(1, delivery.tree.project))
  for (let prompt = 0; prompt < 3; prompt++) assert.equal(delivery.textFor(agent), continuation(agent).text)
  assert.deepEqual(delivery.codes, ['listener-failed'])
})

test('an agent that is created again keeps the rules when the pack or the events fail', async (t) => {
  let isBroken = false
  const failing = async (...args) => (isBroken ? boom() : loadPack(...args))
  const delivery = makeDelivery(t, { files: FILES, services: { loadPack: failing } })
  const session = importedSession(1, delivery.tree.project)
  await openSafely(delivery, session)
  isBroken = true
  const again = await openSafely(delivery, session)
  assert.deepEqual([continuation(again).state, continuation(again).rules.deny.length], ['degraded', 1])
  session.snapshotEvents = boom
  const { marker } = continuation(again)
  const unread = continuation(await openSafely(delivery, session))
  assert.deepEqual([unread.rules.deny.length, unread.marker], [1, marker])
})

test('a refresh that passes the time cap degrades the Session and keeps the rules', async (t) => {
  const { deadline, expire } = manualDeadline()
  const loads = [loadPack, () => new Promise(() => {})]
  const delivery = makeDelivery(t, { files: FILES, services: { deadline, loadPack: (...args) => loads.shift()(...args) } })
  const agent = await openSafely(delivery, importedSession(1, delivery.tree.project))
  const refreshing = refreshContinuation(agent)
  expire()
  const entry = await refreshing
  assert.deepEqual([entry.state, entry.rules.deny.length, delivery.codes], ['degraded', 1, ['listener-timeout']])
  assert.match(delivery.textFor(agent), /loaded earlier still apply/)
})

test('a refresh reads a damaged marker again', async (t) => {
  const delivery = makeDelivery(t, { files: FILES })
  const good = importedSession(1, delivery.tree.project)
  const session = withNotice(good, (text) => text.replace('"v":1', '"v":2'))
  const agent = await openSafely(delivery, session)
  assert.equal(continuation(agent).marker, undefined)
  session.snapshotEvents = good.snapshotEvents
  assert.equal((await refreshContinuation(agent)).state, 'marked')
  assert.match(delivery.textFor(agent), /Use tabs/)
})

test('the previewed skills are exposed by the first load that works, once', async (t) => {
  const loads = [async () => ({ ok: false, code: 'cwd-missing', message: '' }), loadPack, loadPack]
  const delivery = makeDelivery(t, {
    files: { ...FILES, 'work/app/.claude/skills/s/SKILL.md': skillFile('s') }, services: { loadPack: (...args) => loads.shift()(...args) },
  })
  const agent = await openSafely(delivery, importedSession(1, delivery.tree.project, { skills: [skillOf('s')] }))
  assert.deepEqual([continuation(agent).state, agent.skills.length], ['degraded', 0])
  for (const visit of ['first', 'second']) {
    await refreshContinuation(agent)
    assert.deepEqual([continuation(agent).state, agent.skills.length], ['marked', 1], visit)
  }
})

test('a stored parent that hangs is left after the time cap', async (t) => {
  const { deadline, expire } = manualDeadline()
  const delivery = makeDelivery(t, { services: { deadline, persistence: { open: () => new Promise(() => {}) } } })
  const opening = openSafely(delivery, plainSession('lost', '/work', { origin: 'subagent', parentSession: 'gone' }))
  expire()
  assert.equal(governedBy(await opening).state, 'unreadable')
  assert.deepEqual(delivery.codes, ['listener-timeout', 'ancestor-unresolved'])
})

test('a stored parent that hung once is read again for the next agent', async (t) => {
  const { deadline, expire } = manualDeadline()
  const deadlines = [deadline]
  let opens = 0
  const delivery = makeDelivery(t, {
    services: { deadline: (ms) => (deadlines.shift() ?? AbortSignal.timeout)(ms), persistence: { open: () => (opens++ === 0 ? new Promise(() => {}) : boom()) } },
  })
  const lost = (id) => plainSession(id, '/work', { origin: 'subagent', parentSession: 'gone' })
  const opening = openSafely(delivery, lost('a'))
  expire()
  await opening
  assert.equal(governedBy(await delivery.open(lost('b'))).state, 'unreadable')
  assert.equal(opens, 2)
})
