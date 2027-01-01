/**
 * The whole way of a user through the real `apply`, for the tests that look at it
 * from outside (INV-1 to INV-3, INV-7): list, preview, import with two linked
 * sessions, a second look, the instructions and rules of the new Session, its links,
 * restore, reading, and the typed rebuild.
 *
 * `buildWorld` writes the synthetic files. `travel` writes nothing itself, so what
 * is written during it was written by the plugin; it also runs in a process that
 * may not write (`permission-run.js`).
 */

import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import * as plugin from '../../index.js'
import { createAgent, createAgents, createSession, createSubagents, openTurn } from '../fakes/dsh.js'
import { localOf } from '../fixtures/make-links.js'
import { generateProject } from '../fixtures/make-project.js'
import { completeContext, runTool, settingsFile } from './policy.js'
import { family, makeCtx, writeTranscript } from './service.js'
import './umask.js'

export const TOOLS = ['bash', 'read', 'write', 'send_message', 'subagent']

/** One of every kind of file that the plugin reads beside the transcripts. */
const FILES = {
  'work/app/CLAUDE.md': 'Project rules.\n\n@docs/style.md\n',
  'work/app/docs/style.md': 'Keep it short.\n',
  'work/app/.claude/rules/tests.md': 'Write a test.\n',
  'work/app/.claude/settings.json': settingsFile({ deny: ['Bash(rm:*)'], ask: ['Bash(git push:*)'] }),
  'work/app/.claude/skills/deploy/SKILL.md': '---\nname: deploy\ndescription: d\n---\nuse deploy\n',
  'work/app/.claude/agents/helper.md': '---\nname: helper\ndescription: d\n---\nhelp\n',
  'owner/.claude/CLAUDE.md': 'User rules.\n',
}

/**
 * Write a project, a store with one session and its two linked sessions, a user
 * Claude folder and an empty DSH data root below `outDir`.
 * @param {string} outDir
 * @param {{files?: object, transcripts?: (tree: object) => object[]}} [options]
 * @returns {object} the paths, plain data that can be given to another process.
 */
export function buildWorld(outDir, { files = {}, transcripts = (tree) => family(tree.project, 2).all } = {}) {
  const tree = generateProject({ outDir, files: { ...FILES, ...files } })
  const data = join(tree.root, 'dsh')
  mkdirSync(data, { mode: 0o700 })
  return { ...tree, data, ledger: join(data, 'claude-sessions'), transcripts: transcripts(tree).map((one) => writeTranscript(tree.store, one)) }
}

/** The environment in which `apply` finds the home and the data root of a world. */
export const environmentOf = (world) => ({ HOME: world.home, DSH_HOME: world.data })

/** Run `use` in the environment of a world and put the old one back. */
export async function inEnvironment(world, use) {
  const names = Object.keys(environmentOf(world))
  const before = names.map((name) => process.env[name])
  Object.assign(process.env, environmentOf(world))
  try {
    return await use()
  } finally {
    names.forEach((name, i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i] })
  }
}

/** The plugin on the fakes of DSH, with the calls that the tests need. */
export function startPlugin(world, config = {}) {
  const ctx = makeCtx({ subagents: createSubagents() })
  ctx.agents = createAgents()
  completeContext(ctx)
  for (const name of TOOLS) if (ctx.tools.get(name) === undefined) ctx.tools.register({ name })
  const logged = []
  const log = (...line) => { logged.push(line) }
  ctx.logger = { debug: log, info: log, warn: log, error: log }
  plugin.apply(ctx, { 'roots.allowedCwd': [world.floor], 'store.dir': world.store, 'instructions.userClaudeDir': world.userClaude, ...config })

  async function open(session) {
    const agent = createAgent({ session: openTurn(session), tools: ctx.tools })
    agent.options = { provider: 'provider-r', model: 'model-r' }
    ctx.sessions.enter(session)
    ctx.agents.add(agent)
    await ctx.serial('agent/created', { agent, source: 'startup' })
    return agent
  }
  return {
    ctx, logged, open,
    openPlain: (id = 'asking-session') => open(createSession(id, { version: 4, id, createdAt: 0, isSeeded: false }, [])),
    openStored(id) {
      const { header, events } = ctx.sessionPersistence.store.get(id)
      return open(createSession(id, header, [...events]))
    },
    async call(agent, name, args = {}) {
      const { execute, output } = ctx.tools.get(`claude_sessions_${name}`)
      const value = await execute(args, { agent, callId: 'call-1', signal: new AbortController().signal })
      return { name, value, text: output.render(args, value).map(({ text }) => text).join('\n') }
    },
    async type(agent, line) {
      const { result } = await ctx.commands.execute(agent, `/claude-sessions ${line}`)
      return { name: line, value: result, text: result.text }
    },
    unload: () => ctx.effects.forEach(({ dispose }) => dispose()),
  }
}

/**
 * Go the whole way and check that every step worked.
 * @returns {Promise<{steps: {name: string, value: object, text: string}[], logged: unknown[][], ctx: object, questions: object[]}>}
 */
export async function travel(world, { config = {} } = {}) {
  const { ctx, logged, openPlain, openStored, call, type, unload } = startPlugin(world, config)
  const steps = []
  const step = async (work) => {
    const done = await work
    assert.ok(done.value.ok !== false, `${done.name}: ${done.text}`)
    steps.push(done)
    return done.value
  }
  const asking = await openPlain()
  const { candidates } = await step(call(asking, 'list'))
  const session = candidates.find(({ transcriptId }) => world.transcripts[0].includes(transcriptId)).reference
  await step(call(asking, 'links', { session }))
  const options = { session, children: [localOf(1), localOf(2)] }
  const { previewToken } = await step(call(asking, 'preview', options))
  ctx.approval.enqueue('allowed-once')
  const { sessionId } = await step(call(asking, 'import', { ...options, previewToken }))
  await step(call(asking, 'list'))

  const agent = await openStored(sessionId)
  assert.match(ctx.systemPrompt.renderContexts({ agent }), /Keep it short\./)
  assert.equal((await runTool(ctx, agent, 'bash', { command: 'rm x' })).code, 'rule-deny')
  await step(call(agent, 'links'))
  const { children } = await step(call(agent, 'restore_links'))
  assert.deepEqual(children.map(({ status }) => status), ['restored', 'restored'])
  await step(call(agent, 'links_read', { linkedId: localOf(1) }))
  await step(call(agent, 'links_read', { query: 'go on' }))
  if (config['ledger.enabled'] !== false) {
    await step(type(asking, 'rebuild'))
    assert.match(steps.at(-1).text, /^Ledger written: 3 entries\./)
  }
  unload()
  return { steps, logged, ctx, questions: ctx.approval.requests }
}
