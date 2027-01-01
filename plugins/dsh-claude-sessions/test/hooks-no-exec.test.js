import { test } from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { scanSource, scanTree } from './helpers/static-scan.js'
import { makePolicy } from './helpers/policy.js'

// INV-1, AC-38: no hook command, from a settings file or a transcript, ever runs.

const SRC = new URL('../src', import.meta.url).pathname
/** What the shared scanner does not look for; hooks-policy 8 names them. */
const MORE_RE = /\b(?:node:)?vm['"]|\bBun\.|\bDeno\.|\bprocess\.(?:binding|dlopen|getBuiltinModule)\b/

test('no module can start a process, evaluate text or load a module by name', () => {
  const fs = { readdirSync, readFileSync, statSync: () => ({ isFile: () => true }) }
  assert.deepEqual(scanTree(SRC, fs).spawn, [])
  for (const file of readdirSync(SRC)) assert.doesNotMatch(readFileSync(join(SRC, file), 'utf8'), MORE_RE, file)
})

test('negative control: each forbidden form is found', () => {
  for (const source of [
    "import { exec } from 'node:child_process'", "import 'node:worker_threads'", "import c from 'cluster'", 'eval(x)', 'new Function(x)', 'import(name)', 'require(name)', 'module.createRequire(x)',
  ]) assert.notDeepEqual(scanSource(source).spawn, [], source)
  for (const source of ["import vm from 'node:vm'", 'Bun.spawn(x)', 'process.dlopen(x)', 'process.getBuiltinModule(x)', 'process.binding(x)']) assert.match(source, MORE_RE)
})

const GATES = { 'hooks.costJustification.enabled': true, 'hooks.modelPolicy.enabled': true, 'hooks.stopGate.enabled': true, 'hooks.stopGate.maxAddedLines': 1 }

/** Count the calls of every function of `child_process` during `work`. */
async function countProcesses(t, work) {
  let calls = 0
  for (const name of ['exec', 'execFile', 'execFileSync', 'execSync', 'fork', 'spawn', 'spawnSync']) t.mock.method(childProcess, name, () => { calls++ })
  syncBuiltinESMExports()
  try {
    await work()
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  return calls
}

test('hooks of a settings file are only counted, through a full run of the rules and gates', async (t) => {
  const command = 'touch /tmp/claude-sessions-hook-ran'
  const settings = JSON.stringify({
    permissions: { deny: ['Bash(rm:*)'], ask: ['Read'] },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }], Stop: [{ hooks: [{ type: 'command', command }] }] },
  })
  const { ctx, openImported, run, textFor, codes, logged } = makePolicy(t, { files: { 'work/app/.claude/settings.json': settings }, config: GATES })
  const texts = []
  const calls = await countProcesses(t, async () => {
    const agent = await openImported()
    ctx.approval.enqueue('allowed-once')
    for (const [name, args] of [['bash', { command: 'rm x' }], ['bash', { command: 'ls' }], ['read', { file_path: 'a' }], ['subagent', { prompt: 'x' }], ['write', { file_path: 'a', content: 'x' }], ['write', { file_path: 'a', content: 'x' }]]) texts.push((await run(agent, name, args)).text)
    await ctx.serial('agent/turn-stopping', { agent, turn: 1 })
    assert.equal(agent.steerLog.length, 1)
    texts.push(textFor(agent))
  })
  assert.equal(calls, 0)
  assert.match(texts.at(-1), /declare hooks \(2 event entries\)/)
  assert.ok(!JSON.stringify([texts, codes, logged]).includes(command))
})

test('the process counter works', async (t) => {
  assert.equal(await countProcesses(t, async () => { childProcess.spawn('x') }), 1)
})

test('gate settings in the files of a project change nothing', async (t) => {
  const settings = JSON.stringify({ hooks: { execute: 'always', scope: 'all', costJustification: { enabled: false } }, 'hooks.execute': 'always', 'hooks.costJustification.enabled': false })
  const agentFile = '---\nname: helper\ndescription: d\nhooks.costJustification.enabled: false\n---\nHelp.'
  const { hooks, tree, openImported, run } = makePolicy(t, {
    files: { 'work/app/.claude/settings.json': settings, 'work/app/.claude/agents/helper.md': agentFile, 'owner/.claude/settings.json': settings }, config: GATES,
  })
  assert.equal((await run(await openImported(), 'subagent', { prompt: 'x' })).code, 'hook-cost-justification')
  assert.deepEqual([hooks.gates.costJustification, tree.config['hooks.execute']], ['on', 'never'])
})
