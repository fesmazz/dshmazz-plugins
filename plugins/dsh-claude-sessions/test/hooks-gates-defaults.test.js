import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getCode } from '../src/codes.js'
import { normalizeConfig } from '../src/config.js'
import { readGates } from '../src/gates.js'
import { makePolicy } from './helpers/policy.js'

// hooks-policy 6.1, AC-38: what the gates do without configuration, and what a
// configuration that is not valid does.

const read = (row) => {
  const { config, warnings } = normalizeConfig(row, { home: '/work' })
  return { ...readGates(config, row), warnings }
}
const gateOf = (row, name) => read(row).gates.find((gate) => gate.name === name)

test('every gate is off by default and nothing is registered for it', async (t) => {
  const { ctx, hooks, openImported, run, codes } = makePolicy(t, { config: { 'policy.enforceProjectRules': false } })
  assert.ok(Object.values(hooks.gates).every((state) => state === 'off'))
  assert.deepEqual([ctx.tools.guards, [...ctx.listeners.keys()], codes], [[], ['agent/created'], []])
  assert.equal((await run(await openImported(), 'subagent', { prompt: 'review' })).ran, true)
})

test('the default settings', () => {
  const settingsOf = (name) => gateOf({}, name).settings
  assert.deepEqual(settingsOf('stopGate'), { enabled: false, tools: ['write', 'edit'], maxAddedLines: 400, steer: true })
  assert.deepEqual(settingsOf('costJustification'), { enabled: false, tools: ['subagent', 'subagent_fork'], field: 'prompt', linePrefix: 'Cost choice:' })
  assert.deepEqual(settingsOf('modelPolicy'), { enabled: false, tools: ['subagent'], field: 'prompt', lightModels: [], reviewWords: ['review', 'audit'] })
})

test('hooks.execute accepts only never', () => {
  for (const value of ['always', true, 'Never', ['never']]) {
    const { config, warnings } = normalizeConfig({ 'hooks.execute': value }, { home: '/work' })
    assert.deepEqual([config['hooks.execute'], warnings.length], ['never', 1])
  }
  assert.deepEqual(normalizeConfig({ 'hooks.execute': 'never' }, { home: '/work' }).warnings, [])
})

test('hooks.scope is continued or all; a value that is neither counts as the wider one', () => {
  const scopeOf = (row) => { const { isForAll, isScopeValid } = read(row); return [isForAll, isScopeValid] }
  assert.deepEqual([{}, { 'hooks.scope': 'continued' }, { 'hooks.scope': 'all' }, { 'hooks.scope': 'evrything' }, { hooks: { scope: 'all' } }].map(scopeOf), [[false, true], [false, true], [true, true], [true, false], [true, false]])
})

test('an unknown key below hooks warns and refuses the gate it names, or all gates when it names none', () => {
  const [stop, cost, all] = [['stopGate'], ['costJustification'], ['stopGate', 'costJustification', 'modelPolicy']]
  const cases = [
    [{ hooks: { stopGate: { enabled: true } } }, stop], [{ 'hooks.stopGate': { enabled: true } }, stop], [{ 'hooks.stopGate.enable': true }, stop], [{ 'hooks.stopGate.maxLines': 5 }, stop],
    [{ hooks: { 'stopGate.enabled': true } }, stop], [{ hooks: { stopGate: true } }, stop], [{ 'hooks.stopGate': null }, stop], [{ 'hooks.stopGate.tools.0': 'write' }, stop],
    [{ 'hooks.stopGate.enabled': false, 'hooks.stopGate.maxLines': 5 }, stop], [{ hooks: { stopGate: {}, costJustification: {} } }, [...stop, ...cost]], [{ 'hooks.costJustification.command': 'x' }, cost],
    [{ hooks: true }, all], [{ hooks: [] }, all], [{ hooks: [{ stopGate: {} }] }, all], [{ hooks: { scope: 'all' } }, all], [{ 'hooks.': 1 }, all],
    [{ 'hooks.other.enabled': true }, all], [{ 'hooks.stopgate.enabled': true }, all], [{ 'hooks.toString': 1 }, all],
    [{ hook: { stopGate: { enabled: true } } }, []], [{ 'policy.hooks.x': 1 }, []],
  ]
  for (const [row, refused] of cases) {
    const { gates, warnings } = read(row)
    assert.deepEqual(gates.filter(({ state }) => state === 'refused').map(({ name }) => name), refused, JSON.stringify(row))
    assert.equal(warnings.length, 1, JSON.stringify(row))
  }
  assert.match(read({ hooks: {} }).warnings[0], /^unknown key "hooks" \(.*"hooks\.stopGate\.enabled"/)
})

test('an empty hooks key asks for no gate and is no mistake of one', async (t) => {
  for (const hooks of [{}, null]) {
    const { ctx, hooks: registered, codes } = makePolicy(t, { config: { 'policy.enforceProjectRules': false, hooks } })
    assert.deepEqual([Object.values(registered.gates), ctx.tools.guards, codes], [['off', 'off', 'off'], [], []])
    assert.equal(gateOf({ hooks, 'hooks.stopGate.enabled': true }, 'stopGate').state, 'on')
  }
})

test('keys in the wrong form that only say enabled: false block no tool and are reported', async (t) => {
  const off = { enabled: false }
  for (const row of [{ hooks: { stopGate: off } }, { 'hooks.stopGate': off }, { hooks: { 'stopGate.enabled': false } }, { hooks: { stopGate: off, modelPolicy: off } }, { hooks: off }, { hooks: { other: off } }]) {
    const { ctx, hooks, codes, logged } = makePolicy(t, { config: { 'policy.enforceProjectRules': false, ...row } })
    assert.deepEqual([Object.values(hooks.gates), ctx.tools.guards], [['off', 'off', 'off'], []], JSON.stringify(row))
    assert.deepEqual([codes, logged], [['hook-config-invalid'], ['claude-sessions: hook-config-invalid']], JSON.stringify(row))
  }
  const refusedIn = (row) => read(row).gates.filter(({ state }) => state === 'refused').map(({ name }) => name)
  assert.deepEqual(refusedIn({ hooks: { stopGate: off, costJustification: { enabled: true } } }), ['costJustification'])
  for (const stopGate of [{ enabled: false, maxAddedLines: 5 }, { enabled: 'false' }, { enabled: null }, { enabled: 0 }]) assert.deepEqual(refusedIn({ hooks: { stopGate } }), ['stopGate'], JSON.stringify(stopGate))
})

test('registerHooks refuses to run without the look-up of roots', (t) => {
  for (const subagents of [undefined, {}]) assert.throws(() => makePolicy(t, { hooks: { subagents } }), /registerHooks needs subagents/)
})

test('a gate that is refused for an unknown key also covers the tools of the wrong form', () => {
  const toolsOf = (row) => gateOf(row, 'stopGate').settings.tools
  assert.deepEqual(toolsOf({ hooks: { stopGate: { tools: ['bash', 5] } } }), ['write', 'edit', 'bash'])
  assert.deepEqual(toolsOf({ 'hooks.stopGate': { tools: 'bash' }, 'hooks.stopGate.tools': ['apply_patch'] }), ['apply_patch', 'bash'])
})

test('a mistake in an enabled gate refuses it, and in a gate that is off it does nothing', () => {
  const mistakes = {
    stopGate: { tools: [], maxAddedLines: '400', steer: 'no' },
    costJustification: { tools: ['subagent', 5], field: '', linePrefix: 7 },
    modelPolicy: { tools: 'subagent', field: 1, lightModels: 'x', reviewWords: [] },
  }
  for (const [name, leaves] of Object.entries(mistakes)) {
    assert.equal(gateOf({ [`hooks.${name}.enabled`]: true }, name).state, 'on')
    for (const [leaf, value] of Object.entries(leaves)) {
      const row = { [`hooks.${name}.${leaf}`]: value }
      assert.equal(gateOf(row, name).state, 'off', leaf)
      assert.equal(gateOf({ ...row, [`hooks.${name}.enabled`]: true }, name).state, 'refused', leaf)
    }
    for (const enabled of ['true', 1, null, 'false', []]) assert.equal(gateOf({ [`hooks.${name}.enabled`]: enabled }, name).state, 'refused', JSON.stringify(enabled))
  }
})

test('a refused gate covers the tools that are named and the default ones', () => {
  const toolsOf = (tools) => gateOf({ 'hooks.modelPolicy.enabled': true, 'hooks.modelPolicy.tools': tools }, 'modelPolicy').settings.tools
  assert.deepEqual([toolsOf(['workflow', 5]), toolsOf('workflow'), toolsOf([]), toolsOf({ a: 1 }), toolsOf(['with space'])],
    [['workflow', 'subagent'], ['workflow', 'subagent'], ['subagent'], ['subagent'], ['with space', 'subagent']])
})

test('a refused gate blocks its tools with fixed text and is reported once', async (t) => {
  const { hooks, openImported, openPlain, run, codes, logged } = makePolicy(t, {
    config: { 'hooks.costJustification.enabled': true, 'hooks.costJustification.linePrefix': '', 'hooks.modelPolicy.enabled': true, 'hooks.modelPolicy.reviewWords': ['Bad Word'] },
  })
  const agent = await openImported()
  for (const name of ['subagent', 'subagent_fork', 'subagent']) {
    const { ran, code, text } = await run(agent, name, { prompt: 'Cost choice: a' })
    assert.deepEqual([ran, code, text], [false, 'hook-config-invalid', 'Gate costJustification is enabled but its configuration is invalid; its tools are blocked until the owner fixes it.'])
  }
  assert.equal((await run(agent, 'bash', { command: 'ls' })).ran, true)
  assert.equal((await run(await openPlain(), 'subagent', { prompt: 'x' })).ran, true, 'out of the scope')
  assert.deepEqual([hooks.gates.costJustification, hooks.gates.modelPolicy], ['refused', 'refused'])
  assert.deepEqual([codes, logged], [['hook-config-invalid'], ['claude-sessions: hook-config-invalid']])
})

test('a refused gate does not switch off the other gates', async (t) => {
  const { openImported, run } = makePolicy(t, {
    config: { 'hooks.costJustification.enabled': true, 'hooks.modelPolicy.enabled': true, 'hooks.modelPolicy.tools': [], 'hooks.modelPolicy.reviewWords': [] },
  })
  const agent = await openImported()
  assert.equal((await run(agent, 'subagent_fork', { prompt: 'x' })).code, 'hook-cost-justification')
  assert.equal((await run(agent, 'subagent', { prompt: 'Cost choice: a' })).code, 'hook-config-invalid')
})

test('a refused stop gate blocks its tools and has no listener or counter', async (t) => {
  const { ctx, hooks, openImported, run } = makePolicy(t, { config: { 'hooks.stopGate.enabled': true, 'hooks.stopGate.maxAddedLines': -1 } })
  const agent = await openImported()
  for (const name of ['write', 'edit']) assert.equal((await run(agent, name, {})).code, 'hook-config-invalid')
  assert.deepEqual([ctx.listeners.has('tools/post-execute'), ctx.listeners.has('agent/turn-stopping')], [false, false])
  assert.equal(hooks.resetStopGate(agent).code, 'hook-gate-off')
})

test('the codes are registered', () => {
  assert.deepEqual(['hook-config-invalid', 'hook-cost-justification', 'hook-error', 'hook-gate-off', 'hook-model-policy', 'hook-reset-refused', 'hook-stop-gate'].map((code) => getCode(code)?.kind), ['error', 'info', 'error', 'error', 'info', 'error', 'info'])
})
