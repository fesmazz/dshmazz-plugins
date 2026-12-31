/**
 * Host half of the Claude Sessions plugin.
 *
 * `apply` registers the tools, the delivery of project instructions to continued
 * Sessions and, when configured, a skill provider. The plugin never runs the
 * `claude` binary, never reads Claude credentials and never writes into a Claude
 * folder.
 */

import { homedir } from 'node:os'
import { createSkillExposure } from './src/agents-skills.js'
import { normalizeConfig } from './src/config.js'
import { registerDelivery } from './src/deliver.js'
import { isSupportedHost, serviceOf } from './src/host.js'
import { openProject } from './src/instructions.js'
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

  // Rules and instructions first: they protect Sessions that were imported before,
  // also on a DSH version that this plugin cannot import into.
  const exposure = createSkillExposure({ config, openProject: (cwdLocal) => openProject({ cwdLocal, config, home }, seam) })
  registerDelivery(ctx, {
    config, seam, home,
    sessions: serviceOf(ctx, 'sessions'),
    persistence: serviceOf(ctx, 'sessionPersistence'),
    tools: serviceOf(ctx, 'tools'),
    agents: serviceOf(ctx, 'agents'),
    // This service can be loaded after the plugin.
    subagents: { rootOf: (agent) => serviceOf(ctx, 'subagents')?.rootOf(agent) },
    exposeSkills: exposure.exposeSkills,
  })

  // ---- WP-50 to WP-52: register the project rules and gates of src/hooks.js HERE ----

  if (config['skills.expose'] === 'always') {
    ctx.inject(['skills'], (scope) => { scope.skills.registerProvider(() => exposure.provider) })
  }

  const unload = new AbortController()
  ctx.effect(() => () => unload.abort(), 'claude-sessions: stop running work')
  const isSupported = isSupportedHost(ctx)
  if (!isSupported) warn('unsupported-dsh')
  const service = createService(ctx, config, { isSupported, seam, home, unload: unload.signal })
  for (const definition of toolDefinitions(service)) ctx.tools.register(definition)
}
