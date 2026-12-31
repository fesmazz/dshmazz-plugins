import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createGate, readCharge, scanCharge } from '../src/gate.js'
import { teammateNames } from '../src/tree.js'
import { localOf } from './fixtures/make-links.js'
import { skillFile } from './helpers/delivery.js'
import { family, makeService, touch } from './helpers/service.js'

// session-import 4.5: what one preview reserves, and what its key is bound to.

const tree = (count) => (at) => family(at.project, count).all

test('each scan has its own charge, and the lines are charged once for the tree', async (t) => {
  // Two scan charges never stand at once, and nothing stays after the preview.
  const scan = scanCharge({ 'limits.maxNodes': 5000 })
  const budget = scan + 3 * readCharge(20000)
  const setup = makeService(t, { transcripts: tree(2), config: { 'limits.maxNodes': 5000, 'import.budgetBytes': budget } })
  for (let i = 0; i < 3; i++) assert.equal((await setup.preview({ children: [localOf(1), localOf(2)] })).ok, true)
  const tight = makeService(t, { transcripts: tree(2), config: { 'limits.maxNodes': 5000, 'import.budgetBytes': scan - 1 } })
  assert.equal((await tight.preview()).code, 'too-large')
})

test('a gate gives back what the work still holds, also after a failure', async () => {
  const gate = createGate({ budgetBytes: 100 })
  const answer = await gate.run({}, async (admission) => {
    assert.equal(admission.lock('a').ok, true)
    assert.equal(admission.lock('a').code, 'busy')
    const early = admission.reserve(60)
    assert.equal(admission.reserve(41).code, 'too-large', 'waiting would not help')
    assert.equal((await gate.run({}, async (other) => other.reserve(41))).code, 'busy')
    assert.equal(admission.reserve(101).code, 'too-large')
    early.value()
    early.value() // a second release changes nothing
    assert.equal(admission.reserve(100).ok, true)
    assert.deepEqual(gate.usage(), { locks: 1, bytes: 100 })
    return 'done'
  })
  assert.equal(answer, 'done')
  assert.deepEqual(gate.usage(), { locks: 0, bytes: 0 })
  await assert.rejects(gate.run({}, async (admission) => {
    admission.lock('a')
    admission.reserve(50)
    throw new Error('stop')
  }), /stop/)
  assert.deepEqual(gate.usage(), { locks: 0, bytes: 0 })
})

test('the key changes with any file, directory, skill or option it covers', async (t) => {
  const setup = makeService(t, { transcripts: tree(3) })
  const chosen = { children: [localOf(1), localOf(2)] }
  const seen = new Map()
  const token = async (what, args = chosen) => {
    const { previewToken, ok, message } = await setup.preview(args)
    assert.equal(ok, true, message)
    assert.ok(![...seen.values()].includes(previewToken), what)
    seen.set(what, previewToken)
  }
  await token('first')
  assert.equal((await setup.preview({ children: chosen.children.toReversed() })).previewToken, seen.get('first'), 'the order of the list means nothing')
  await token('no list', {})
  await token('another list', { children: [localOf(1), localOf(3)] })
  await token('rules', { ...chosen, rules: 'off' })
  await token('reimport', { ...chosen, reimport: true })
  await token('window', { ...chosen, window: 5000 })
  await token('directory', { ...chosen, cwd: setup.tree.nested })
  await token('directory of a linked session', { ...chosen, cwds: { [localOf(1)]: setup.tree.nested } })
  touch(setup.files[0])
  await token('time of the root')
  touch(setup.files[1])
  await token('time of a linked session')
  appendFileSync(setup.files[2], '\n')
  touch(setup.files[2], 0)
  await token('size of a linked session')
  mkdirSync(join(setup.tree.project, '.claude', 'skills', 'late'), { recursive: true })
  writeFileSync(join(setup.tree.project, '.claude', 'skills', 'late', 'SKILL.md'), skillFile('late'))
  await token('a skill that was added')
  const last = seen.get('a skill that was added')
  touch(setup.files[3])
  assert.equal((await setup.preview(chosen)).previewToken, last, 'a session that was not chosen is not covered')
})

test('a second preview of the same transcript has to wait', async (t) => {
  let release
  const waiting = new Promise((resolve) => { release = resolve })
  let entered
  const started = new Promise((resolve) => { entered = resolve })
  let isHeld = false
  const setup = makeService(t, { watchStore: (store) => ({ ...store, scan: async (...args) => {
    if (isHeld) { entered(); await waiting }
    return store.scan(...args)
  } }) })
  const { reference } = await setup.preview()
  isHeld = true
  const first = setup.call('preview', { session: reference })
  await started
  assert.equal((await setup.call('preview', { session: reference })).code, 'busy')
  assert.equal((await setup.call('links', { session: reference })).code, 'busy')
  release()
  assert.equal((await first).ok, true)
  assert.equal((await setup.call('links', { session: reference })).ok, true)
})

test('unload and the signal of the call stop a preview', async (t) => {
  for (const stop of ['unload', 'signal']) {
    const own = new AbortController()
    const setup = makeService(t, { watchStore: (store) => ({ ...store, readLine: async (...args) => {
      ;(stop === 'unload' ? setup.unload : own).abort()
      return store.readLine(...args)
    } }) })
    assert.equal((await setup.preview({}, { signal: own.signal })).code, 'aborted', stop)
    if (stop === 'unload') assert.equal((await setup.preview()).code, 'aborted')
  }
})

test('teammate names are valid, stable and unique', () => {
  const id = (hex) => `local_${hex.padEnd(12, '0')}`
  const nodes = [['a1', 'Fix the Login!'], ['b1', null], ['c1', '--- 42 ---'], ['d1', 'x'.repeat(60)], ['e1', 'lead'], ['f1', 'caf\u00e9 \u65E5\u672C']]
    .map(([hex, nameHint]) => ({ localId: id(hex), nameHint }))
  const names = teammateNames(nodes)
  for (const name of names.values()) assert.match(name, /^[a-z][a-z0-9-]{0,31}$/)
  assert.deepEqual([names.get(id('a1')), names.get(id('b1')), names.get(id('c1')), names.get(id('e1'))],
    ['fix-the-login-a10000', 'linked-b1000000', 'linked-c1000000', 'lead-e10000'])
  assert.deepEqual(teammateNames(nodes.toReversed()), names)
  // Same hint and same first six characters of the id.
  const twins = teammateNames(['aaaaaa1', 'aaaaaa2'].map((hex) => ({ localId: `local_${hex}`, nameHint: 'y'.repeat(30) })))
  assert.equal(new Set(twins.values()).size, 2)
  for (const name of twins.values()) assert.ok(name.length <= 32)
})
