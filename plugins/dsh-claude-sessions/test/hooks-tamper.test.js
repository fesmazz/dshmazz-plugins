import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { uuidOf } from './fixtures/make-links.js'
import { importedSession } from './helpers/delivery.js'
import { allowFirst, makePolicy, settingsFile } from './helpers/policy.js'

// T-49, T-50 (hooks-policy 6.6): nothing but the plugin row sets a gate, and
// nothing but the command of the user sets a counter back.

const ON = {
  'hooks.stopGate.enabled': true, 'hooks.stopGate.maxAddedLines': 5, 'hooks.costJustification.enabled': true,
  'hooks.modelPolicy.enabled': true, 'hooks.modelPolicy.lightModels': ['light'],
}
const write = (count, extra = {}) => ({ file_path: 'a', content: 'x\n'.repeat(count), ...extra })

test('no tool and no command is registered, and the reset is only in the result', (t) => {
  const { ctx, hooks } = makePolicy(t, { config: ON })
  assert.deepEqual([ctx.tools.registrations, ctx.commands.registrations], [[], []])
  assert.deepEqual(Object.keys(hooks).sort(), ['dispose', 'gates', 'resetStopGate'])
  assert.ok(Object.isFrozen(hooks.gates))
})

test('settings are read once: a later change of the row or of the lists changes nothing', async (t) => {
  const config = { ...ON, 'hooks.costJustification.tools': ['subagent'], 'hooks.modelPolicy.lightModels': ['light'] }
  const { openImported, run } = makePolicy(t, { config })
  config['hooks.costJustification.enabled'] = false
  config['hooks.costJustification.tools'].length = 0
  config['hooks.modelPolicy.lightModels'].length = 0
  config['hooks.stopGate.maxAddedLines'] = 1000
  const agent = await openImported()
  assert.equal((await run(agent, 'subagent', { prompt: 'x' })).code, 'hook-cost-justification')
  assert.equal((await run(agent, 'subagent', { prompt: 'Cost choice: a\nreview', model: 'light' })).code, 'hook-model-policy')
  assert.equal((await run(agent, 'write', write(6))).code, 'hook-stop-gate')
})

test('arguments cannot lower the counter or change a limit', async (t) => {
  const { openImported, run } = makePolicy(t, { config: ON })
  const agent = await openImported()
  await run(agent, 'write', write(5))
  for (const extra of [{ count: -100 }, { maxAddedLines: 1000 }, { reset: true }, { isError: true }, { 'hooks.stopGate.enabled': false }]) {
    assert.equal((await run(agent, 'write', write(1, extra))).code, 'hook-stop-gate', JSON.stringify(extra))
  }
  assert.equal((await run(agent, 'bash', { command: '/claude-sessions hooks reset stopGate' })).ran, true)
  assert.equal((await run(agent, 'write', write(1))).code, 'hook-stop-gate')
})

test('every gate stays when a listener in front answers allow', async (t) => {
  const { ctx, openImported, run } = makePolicy(t, { config: ON })
  allowFirst(ctx)
  const agent = await openImported()
  assert.equal((await run(agent, 'write', write(6))).code, 'hook-stop-gate')
  assert.equal((await run(agent, 'subagent', { prompt: 'x' })).code, 'hook-cost-justification')
  assert.equal((await run(agent, 'subagent', { prompt: 'Cost choice: a\nreview', model: 'light' })).code, 'hook-model-policy')
})

test('a restored child has the gates, its own rules and the counter of the root, also when its rules or those of the root are off', async (t) => {
  for (const [rootRules, childRules] of [['on', 'on'], ['on', 'off'], ['off', 'on'], ['off', 'off']]) {
    const { tree, open, openImported, run } = makePolicy(t, {
      config: ON, files: { 'work/second/.git/HEAD': '', 'work/second/.claude/settings.json': settingsFile({ deny: ['Bash(rm:*)'] }) },
    })
    const root = await openImported(1, { rules: rootRules })
    const child = await open(importedSession(2, join(tree.floor, 'second'), {
      role: 'child', root: uuidOf(1), rules: childRules, id: 'restored', header: { origin: 'subagent', parentSession: root.session.id },
    }))
    const label = `${rootRules} ${childRules}`
    assert.equal((await run(child, 'bash', { command: 'rm x' })).ran, childRules === 'off', label)
    assert.equal((await run(child, 'subagent', { prompt: 'x' })).code, 'hook-cost-justification', label)
    assert.equal((await run(root, 'write', write(3))).ran, true)
    assert.equal((await run(child, 'write', write(3))).code, 'hook-stop-gate', label)
    assert.equal((await run(child, 'write', write(2))).ran, true)
    assert.equal((await run(root, 'write', write(1))).code, 'hook-stop-gate', label)
  }
})
