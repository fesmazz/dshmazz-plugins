import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { uuidOf } from './fixtures/make-links.js'
import { importedSession, plainSession } from './helpers/delivery.js'
import { makePolicy, settingsFile } from './helpers/policy.js'

// AC-48, T-55: a delegation is no way around a rule.

const RULES = { deny: ['Bash(rm:*)'] }
const rm = { command: 'rm x', description: 'd' }

test('a deny rule holds in an unmarked child and grandchild, with fixed text', async (t) => {
  const { openImported, openChild, run } = makePolicy(t, { rules: RULES })
  const root = await openImported()
  const child = await openChild('child', root)
  const grandchild = await openChild('grandchild', child)
  const texts = await Promise.all([root, child, grandchild].map(async (agent) => (await run(agent, 'bash', rm)).text))
  assert.equal(new Set(texts).size, 1)
  assert.match(texts[0], /^Blocked by project rule #1 \(bash\)/)
  assert.equal((await run(grandchild, 'bash', { command: 'ls' })).ran, true)
})

test('an unmarked Session without a marked ancestor and its subagents are not affected', async (t) => {
  const { tree, open, openImported, openPlain, openChild, run } = makePolicy(t, { rules: RULES })
  await openImported()
  const plain = await openPlain()
  const child = await openChild('child', plain)
  for (const agent of [plain, child, await open(plainSession('another', tree.project))]) assert.equal((await run(agent, 'bash', rm)).ran, true)
})

test('eight steps above are followed, and farther down the root that DSH names', async (t) => {
  let root
  const { openImported, openChild, run } = makePolicy(t, { rules: RULES, services: { subagents: { rootOf: () => root } } })
  root = await openImported()
  let agent = root
  for (let step = 1; step <= 12; step++) {
    agent = await openChild(`child-${step}`, agent)
    assert.equal((await run(agent, 'bash', rm)).code, 'rule-deny', String(step))
  }
})

test('a cycle of parents ends', async (t) => {
  const { tree, open, run } = makePolicy(t, { rules: RULES })
  const of = (id, parentSession) => plainSession(id, tree.project, { origin: 'subagent', parentSession })
  const agents = [await open(of('a', 'b')), await open(of('b', 'a'))]
  for (const agent of agents) assert.equal((await run(agent, 'bash', rm)).ran, true)
})

test('a descendant in another directory is matched against the project of the root', async (t) => {
  const { tree, openImported, openChild, run } = makePolicy(t, { rules: { deny: ['Read(./secrets/**)', 'Read(/top.md)'] }, files: { 'work/second/a': '' } })
  const child = await openChild('child', await openImported(), { cwd: join(tree.floor, 'second') })
  const ran = async (file_path) => (await run(child, 'read', { file_path })).ran
  assert.deepEqual([await ran('../app/secrets/key'), await ran(join(tree.project, 'top.md')), await ran('a')], [false, false, true])
})

test('a restored child has its own rules and those of the root, each from its own directory', async (t) => {
  const { tree, open, openImported, run } = makePolicy(t, {
    rules: { deny: ['Read(./secrets/**)'] },
    files: { 'work/second/.git/HEAD': '', 'work/second/.claude/settings.json': settingsFile({ deny: ['Bash(rm:*)', 'Bash(ls:*)', 'Read(./private/**)'] }) },
  })
  const second = join(tree.floor, 'second')
  const restore = (n, root, rules) => open(importedSession(n, second, {
    role: 'child', root: uuidOf(1), rules, id: `restored-${n}`, header: { origin: 'subagent', parentSession: root.session.id },
  }))
  const root = await openImported(1)
  const child = await restore(2, root, 'on')
  const code = async (agent, name, args) => (await run(agent, name, args)).text
  assert.match(await code(child, 'bash', { command: 'ls' }), /rule #2 \(bash\)/, 'the number is the place in the list of the child')
  assert.match(await code(child, 'read', { file_path: join(tree.project, 'secrets/k') }), /rule #1 \(read\)/)
  assert.match(await code(child, 'read', { file_path: 'private/k' }), /rule #3 \(read\)/)
  assert.equal((await run(child, 'read', { file_path: join(tree.project, 'private/k') })).ran, true, 'a rule of the child in the project of the root')
  assert.equal((await run(child, 'read', { file_path: join(second, 'secrets/k') })).ran, true, 'a rule of the root in the project of the child')
  const off = await restore(3, root, 'off')
  assert.equal((await run(off, 'bash', { command: 'ls' })).ran, true)
  assert.match(await code(off, 'read', { file_path: join(tree.project, 'secrets/k') }), /rule #1 \(read\)/, 'the child cannot switch off the rules of the root')
})

test('the stop gate counts the writes of the descendants with those of the root, and a delegation starts no new counter', async (t) => {
  const { openImported, openChild, run, live, hooks, store } = makePolicy(t, { config: { 'hooks.stopGate.enabled': true, 'hooks.stopGate.maxAddedLines': 4 } })
  const root = await openImported()
  const child = await openChild('child', root)
  const grandchild = await openChild('grandchild', child)
  const write = async (agent, count) => (await run(agent, 'write', { file_path: 'a', content: 'x\n'.repeat(count) })).ran
  assert.deepEqual([await write(child, 2), await write(grandchild, 1), await write(root, 1)], [true, true, true])
  for (const agent of [root, child, grandchild, await openChild('fresh', root)]) assert.equal(await write(agent, 1), false)
  for (const { session } of [child, root]) {
    await store(session)
    live.release(session.id)
  }
  assert.equal(await write(grandchild, 1), false, 'the ancestors are closed')
  assert.equal(await write(await openChild('late', child), 1), false, 'the ancestors were closed before and are read from the store')
  assert.equal(hooks.resetStopGate(grandchild).ok, false)
})
