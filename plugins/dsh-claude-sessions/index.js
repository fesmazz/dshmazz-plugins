/**
 * Host half of the Claude Sessions plugin.
 *
 * `apply` registers the tools, the slash command, the delivery of project
 * instructions to continued Sessions and, when configured, a skill provider. The plugin never runs the
 * `claude` binary, never reads Claude credentials and never writes into a Claude
 * folder.
 */

import { homedir } from 'node:os'
import { createSkillExposure } from './src/agents-skills.js'
import { commandDefinition, guideSection } from './src/commands.js'
import { normalizeConfig } from './src/config.js'
import { ancestryOf, governedBy, refreshContinuation, registerDelivery, rootIdOf } from './src/deliver.js'
import { registerHooks } from './src/hooks.js'
import { isSupportedHost, serviceOf, sessionsOf } from './src/host.js'
import { openProject } from './src/instructions.js'
import { createLinkBoard } from './src/links-board.js'
import { createChildLimits } from './src/links-limit.js'
import { createMessageBound } from './src/links-messages.js'
import { createTeammates } from './src/links-restore.js'
import { createService } from './src/service.js'
import { createSeam } from './src/store-fs.js'
import { toolDefinitions } from './src/tools.js'

/** Cordis plugin name. */
export const name = 'claude-sessions'

/** Services this plugin cannot work without. The others are looked up on use. */
export const inject = ['tools', 'systemPrompt', 'sessionPersistence', 'workspaceRegistry', 'sessions', 'attachments']

/**
 * Register everything the plugin adds to DSH. All registrations are effects of
 * `ctx`, so they end with the plugin.
 * @param {object} ctx - the Cordis context the plugin activates on.
 * @param {unknown} [rawConfig] - the plugin row's configuration (ui.md 5).
 */
export function apply(ctx, rawConfig) {
  const home = homedir()
  const warn = (text) => ctx.logger?.warn?.(`claude-sessions: ${text}`)
  const { config, warnings } = normalizeConfig(rawConfig, { home })
  for (const warning of warnings) warn(warning)
  const seam = createSeam({ store: config['store.dir'], userClaude: config['instructions.userClaudeDir'], toolResults: config['reader.readSidecars'] })

  // A service that DSH may lack, load after the plugin or load again: it is looked up
  // on each call and never kept. Without it a method gives undefined.
  const optional = (service, ...methods) => Object.fromEntries(methods.map((method) => [method, (...args) => serviceOf(ctx, service)?.[method](...args)]))
  const subagents = optional('subagents', 'rootOf', 'namesOf', 'listDescendants', 'resolveMaxDepth', 'startActivation')
  const agents = optional('agents', 'get', 'list', 'turnBoundaryOf')

  // Rules and instructions first: they protect Sessions that were imported before,
  // also on a DSH version that this plugin cannot import into.
  const exposure = createSkillExposure({ config, openProject: (cwdLocal) => openProject({ cwdLocal, config, home }, seam) })
  const board = createLinkBoard()
  registerDelivery(ctx, {
    config, seam, home,
    sessions: sessionsOf(ctx),
    persistence: serviceOf(ctx, 'sessionPersistence'),
    tools: serviceOf(ctx, 'tools'),
    agents,
    subagents,
    exposeSkills: exposure.exposeSkills,
    linkText: board.textFor,
  })

  // The raw row is passed too: normalizing replaces an invalid gate setting with its
  // default, and a gate that was asked for but is invalid must fail closed.
  const hooks = registerHooks(ctx, {
    config, rowConfig: rawConfig, governedBy, rootIdOf, seam, home, subagents, agents,
    workingDirectory: optional('workingDirectory', 'get'),
  })

  // A restored linked session: its tools are limited before its first turn, which is empty.
  const limits = createChildLimits({ tools: serviceOf(ctx, 'tools'), ancestryOf, namesOf: subagents.namesOf })
  const teammates = createTeammates({ subagents, agents, limits })
  // First of all listeners: the others read the marker that this history holds.
  ctx.on('agent/created', teammates.onCreated, { prepend: true })
  ctx.on('agent/created', async (payload) => {
    await limits.onCreated(payload)
    // Not awaited: it only adds lines to a later prompt, and DSH would hold the agent for it.
    void service.recall(payload.agent)
  })
  ctx.tools.guard(limits.guard)
  ctx.on('agent/pre-step', teammates.onPreStep, { prepend: true })
  const messages = createMessageBound({ config, subagents, ancestryOf, rootIdOf })
  ctx.on('tools/pre-execute', messages.onPreExecute, { prepend: true })
  ctx.tools.guard(messages.guard)
  ctx.inject(['subagents'], (scope) => { scope.subagents.registerProvider(teammates.provider) })

  if (config['skills.expose'] === 'always') {
    ctx.inject(['skills'], (scope) => { scope.skills.registerProvider(() => exposure.provider) })
  }

  const unload = new AbortController()
  ctx.effect(() => () => unload.abort(), 'claude-sessions: stop running work')
  const isSupported = isSupportedHost(ctx)
  if (!isSupported) warn('unsupported-dsh')
  const service = createService(ctx, config, { isSupported, seam, home, unload: unload.signal, gates: hooks.gates, teammates, board })
  const definitions = toolDefinitions(service)
  for (const definition of definitions) ctx.tools.register(definition)
  ctx.systemPrompt.section(guideSection(ctx, definitions))

  // The resets lift a limit, so only the command has them and no tool.
  const command = commandDefinition({
    name: config['ui.command'], service, refresh: refreshContinuation, resetStopGate: hooks.resetStopGate, resetMessages: messages.reset,
    isEnforcing: config['policy.enforceProjectRules'],
  })
  ctx.inject(['commands'], (scope) => { scope.commands.register(command) })
}
