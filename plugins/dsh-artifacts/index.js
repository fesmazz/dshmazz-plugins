/**
 * Host half of the Artifacts plugin: the store, the tool `artifact` and the routes of the
 * tab. Everything it registers is an effect of `ctx`, so DSH takes it away with the plugin.
 */

import { readConfig, storeLimits } from './src/config.js'
import { registerRoutes } from './src/routes.js'
import { SKILL } from './src/skill.js'
import { createStatus } from './src/status.js'
import { createStore, dataRootOf } from './src/store.js'
import { toolDefinition } from './src/tool.js'

/** Cordis plugin name. */
export const name = 'artifacts'

/** Services this plugin cannot work without. */
export const inject = ['tools', 'connection', 'sessions']

/** DSH refuses a second tool of one name; 0.4.0 has an error of its own when another list offers it. */
const isNameTaken = (error) => /already registered/.test(error?.message) || error?.name === 'ToolCompositionError'

/**
 * The tool and all routes, or none of them.
 * @returns {boolean} false when only `status` may be registered.
 */
function startArtifacts(ctx, parts, warn) {
  let removeTool
  try {
    removeTool = ctx.tools.register(toolDefinition(parts.store))
  } catch (error) {
    const note = isNameTaken(error) ? undefined : 'DSH did not accept the tool artifact, so the part is off.'
    parts.status.setArtifacts(note === undefined ? 'name-taken' : 'off', note)
    warn(note ?? 'another plugin has a tool named artifact, so the part is off')
    return false
  }
  try {
    registerRoutes(ctx, parts)
  } catch {
    removeTool()
    parts.status.setArtifacts('off', 'DSH did not accept the routes of the plugin, so the part is off.')
    warn('DSH did not accept the routes, so the part is off')
    return false
  }
  addSkill(ctx, warn)
  return true
}

/**
 * The skill "how to write an artifact". A DSH without skills works too, because the
 * description of the tool holds what an agent must know.
 */
function addSkill(ctx, warn) {
  const failed = () => warn('DSH did not accept the skill of the plugin; the tool works without it')
  try {
    // Runs when the service is there, which can be later, and never in a profile without it.
    ctx.inject(['skills'], (inner) => { try { inner.skills.register(SKILL) } catch { failed() } })
  } catch { failed() }
}

/**
 * Add the parts that the settings switch on. It never throws, so a Session can always start.
 * @param {object} ctx - the Cordis context of the plugin.
 * @param {unknown} [rawConfig] - the settings of the plugin row.
 */
export function apply(ctx, rawConfig) {
  const warn = (text) => { try { ctx.logger?.warn?.(`artifacts: ${text}`) } catch { /* a log that fails stops nothing */ } }
  try {
    const settings = readConfig(rawConfig)
    for (const warning of settings.warnings) warn(warning)
    const limits = storeLimits(settings.config)
    const store = createStore({ dataRoot: dataRootOf(), limits })
    const parts = { store, status: createStatus(settings), maxBytes: limits.storeBytes, sessionOf: (id) => ctx.sessions.get(id) }
    if (settings.config['artifacts.enabled'] && startArtifacts(ctx, parts, warn)) {
      // Not awaited: it only removes what a stopped write has left.
      void store.cleanUp().then((result) => { if (!result.ok) warn(result.message) })
    } else registerRoutes(ctx, parts, (route) => route.name === 'status')
  } catch {
    warn('the plugin could not start and adds nothing')
  }
}
