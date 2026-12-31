import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as plugin from '../index.js'
import { createSessions } from './fakes/dsh.js'
import { makeCtx } from './helpers/service.js'

// ui.md criterion 1, for this build: the plugin makes these registrations and no other.

const TOOLS = ['claude_sessions_list', 'claude_sessions_preview', 'claude_sessions_import', 'claude_sessions_links', 'claude_sessions_restore_links', 'claude_sessions_links_read']

/** Run `apply` against a store that does not exist. */
function applied(t, { config = {}, ctx = makeCtx() } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'claude-apply-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  ctx.tools.registrations.length = 0
  const logged = []
  ctx.logger = { warn: (line) => logged.push(line) }
  plugin.apply(ctx, { 'store.dir': join(root, 'store'), 'instructions.userClaudeDir': join(root, 'claude'), 'ledger.enabled': false, ...config })
  const call = (name, args = {}) => ctx.tools.get(name).execute(args, { agent: { session: { id: 's', header: {} } }, signal: new AbortController().signal })
  return { ctx, logged, call }
}

test('the inventory of registrations is complete', (t) => {
  const { ctx, logged } = applied(t)
  assert.deepEqual(ctx.tools.registrations.map(({ name }) => name), TOOLS)
  assert.deepEqual([...ctx.listeners].filter(([, handlers]) => handlers.length > 0).map(([event, handlers]) => [event, handlers.length]), [['agent/created', 2], ['tools/pre-execute', 2], ['agent/pre-step', 1]])
  assert.deepEqual(ctx.systemPrompt.contexts.map(({ name, interpolate }) => [name, interpolate]), [['claude-sessions:continuation', false]])
  assert.deepEqual([ctx.systemPrompt.sections, ctx.commands.registrations, ctx.tools.restrictions, [...ctx.subagents.providers.keys()]], [[], [], [], ['claude-import']])
  assert.equal(ctx.tools.guards.length, 3, 'those of the project rules, of the restored children and of their messages; every gate is off by default')
  assert.deepEqual(ctx.effects.map(({ label }) => label), ['claude-sessions: stop running work'])
  assert.deepEqual(logged, [])
})

test('the plugin names the services it cannot work without', () => {
  assert.equal(plugin.name, 'claude-sessions')
  assert.deepEqual(plugin.inject, ['tools', 'systemPrompt', 'sessionPersistence', 'workspaceRegistry', 'sessions', 'attachments'])
})

test('every definition has what DSH requires, with a closed list of parameters', (t) => {
  for (const definition of applied(t).ctx.tools.registrations) {
    assert.deepEqual(Object.keys(definition).sort(), ['description', 'execute', 'name', 'output', 'parameters'])
    const { type, properties, required = [], additionalProperties } = definition.parameters
    assert.deepEqual([type, additionalProperties], ['object', false])
    for (const name of required) assert.ok(Object.hasOwn(properties, name))
    for (const [name, schema] of Object.entries(properties)) assert.ok(schema.type && schema.description, name)
    assert.ok(!JSON.stringify(definition.parameters).includes('rebuild'))
    assert.equal(definition.output.schema.type, 'object')
  }
})

test('the provider of skills exists only for the mode always', (t) => {
  for (const mode of ['imported', 'always', 'off']) {
    const providers = []
    const ctx = Object.assign(makeCtx(), { skills: { registerProvider: (create) => providers.push(create({})) } })
    applied(t, { ctx, config: { 'skills.expose': mode } })
    assert.deepEqual(providers.map(({ name }) => name), mode === 'always' ? ['claude-sessions'] : [], mode)
  }
})

test('on another DSH version the tools answer unsupported-dsh and read nothing', async (t) => {
  const older = createSessions()
  const cases = {
    'another format': { sessions: { prepare: (...args) => { const session = older.prepare(...args); return { ...session, header: { ...session.header, version: 3 } } } } },
    'a refused canary': { sessions: { prepare: () => { throw new Error('x') } } },
    'a missing method': { sessionPersistence: { stat() {} } },
    'a missing service': { workspaceRegistry: undefined },
  }
  for (const [name, change] of Object.entries(cases)) {
    const { ctx, logged, call } = applied(t, { ctx: Object.assign(makeCtx(), change) })
    assert.deepEqual(ctx.tools.registrations.map((tool) => tool.name), TOOLS, name)
    assert.ok(logged.includes('claude-sessions: unsupported-dsh'), name)
    for (const tool of TOOLS) assert.equal((await call(tool)).code, 'unsupported-dsh', name)
  }
  // The store of this set-up does not exist, so a supported version looks for it.
  assert.equal((await applied(t).call(TOOLS[0])).code, 'store-missing')
})

test('running work ends with the plugin', async (t) => {
  const { ctx, call } = applied(t)
  for (const { dispose } of ctx.effects) dispose()
  assert.equal((await call(TOOLS[0])).ok, false)
})
