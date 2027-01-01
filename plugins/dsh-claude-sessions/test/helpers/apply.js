/**
 * Shared set-up of the tests that run the real `apply`: a synthetic project on
 * disk, the DSH fakes, and tool calls through the pipeline of `policy.js`. A test
 * can add or remove a service of `ctx` at any time, as DSH can.
 */

import * as plugin from '../../index.js'
import { createAgent, createSessionLookup } from '../fakes/dsh.js'
import { importedSession, plainSession } from './delivery.js'
import { completeContext, runTool, settingsFile } from './policy.js'
import { makeProject } from './project.js'
import { makeCtx } from './service.js'

/**
 * @param {object} t - the test context.
 * @param {{rules?: object, files?: object, config?: object, prepare?: (tree: object, ctx: object) => void}} [options]
 *   `config` is the plugin row; `prepare` runs before `apply`.
 */
export function applyPlugin(t, { rules, files = {}, config = {}, prepare = () => {} } = {}) {
  const tree = makeProject(t, { files: { ...(rules && { 'work/app/.claude/settings.json': settingsFile(rules) }), ...files } })
  const ctx = makeCtx()
  const live = createSessionLookup()
  const logged = []
  ctx.sessions = { ...ctx.sessions, get: live.get }
  ctx.subagents = undefined
  ctx.logger = { warn: (line) => logged.push(line) }
  completeContext(ctx)
  prepare(tree, ctx)
  plugin.apply(ctx, { 'roots.allowedCwd': [tree.floor], 'store.dir': tree.store, 'instructions.userClaudeDir': tree.userClaude, 'ledger.enabled': false, ...config })
  async function open(session) {
    live.add(session)
    const agent = createAgent({ session })
    await ctx.serial('agent/created', { agent, source: 'resume' })
    return agent
  }
  return {
    ctx, tree, live, logged, open,
    openImported: (n = 1) => open(importedSession(n, tree.project)),
    openChild: (id, parentSession) => open(plainSession(id, tree.project, { origin: 'subagent', parentSession })),
    run: (agent, name, args, extra) => runTool(ctx, agent, name, args, extra),
    textFor: (agent) => ctx.systemPrompt.renderContexts({ agent }),
    unload: () => ctx.effects.forEach(({ dispose }) => dispose()),
  }
}
