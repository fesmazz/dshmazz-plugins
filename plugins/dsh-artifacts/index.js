/**
 * Host half of the Artifacts plugin: the store, the tool `artifact` and the routes of the
 * tab; in the test profile also the browser part. In every profile it guards the browser
 * tools. Everything it registers is an effect of `ctx`, so DSH takes it away with the plugin.
 */

import { readConfig, storeLimits } from './src/config.js'
import { createDocumentOf } from './src/document.js'
import { createGuard, modeOf } from './src/guard.js'
import { createBrowserPart } from './src/launcher.js'
import { registerRoutes } from './src/routes.js'
import { SKILL, TEST_SKILL } from './src/skill.js'
import { createStatus } from './src/status.js'
import { createStore, dataRootOf } from './src/store.js'
import { toolDefinition } from './src/tool.js'

/** Cordis plugin name. */
export const name = 'artifacts'

/** The version in `package.json`, for the reports. */
export const VERSION = '0.1.0'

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
    removeTool = ctx.tools.register(toolDefinition(parts.store, undefined, parts.testing))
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
  addSkills(ctx, parts.testing === undefined ? [SKILL] : [SKILL, TEST_SKILL], warn)
  return true
}

/**
 * The advice for the agent. A DSH without skills works too, because the description of the
 * tool holds what an agent must know.
 */
function addSkills(ctx, skills, warn) {
  const failed = () => warn('DSH did not accept the skill of the plugin; the tool works without it')
  try {
    // Runs when the service is there, which can be later, and never in a profile without it.
    ctx.inject(['skills'], (inner) => { for (const skill of skills) try { inner.skills.register(skill) } catch { failed() } })
  } catch { failed() }
}

/** The value of a call that DSH may not know, or undefined. */
function attempt(call) {
  try { return call() } catch { return undefined }
}

/**
 * The guard comes before everything else and stands whatever fails after it (BT-18).
 * @param {() => object|undefined} part - the browser part, once there is one.
 * @returns {boolean} false when DSH did not take it; then no browser part may start.
 */
function addGuard(ctx, mode, part) {
  const folderOf = ({ agent }) => {
    const session = agent?.session
    return { header: session?.header?.cwd, current: session === undefined ? undefined : ctx.get('workingDirectory')?.get(session) }
  }
  try {
    ctx.tools.guard(createGuard({ mode, state: () => part()?.state(), folderOf, checkFolder: (folder) => part().checkFolder(folder) }))
    return true
  } catch {
    return false
  }
}

/**
 * Add the parts that the settings switch on. It never throws, so a Session can always start.
 * @param {object} ctx - the Cordis context of the plugin.
 * @param {unknown} [rawConfig] - the settings of the plugin row.
 */
export function apply(ctx, rawConfig) {
  const warn = (text) => { try { ctx.logger?.warn?.(`artifacts: ${text}`) } catch { /* a log that fails stops nothing */ } }
  const settings = attempt(() => readConfig(rawConfig))
  const mode = modeOf({ isSwitchedOn: settings?.config['browser.enabled'] === true, profileName: attempt(() => ctx.get('profileContext')?.name) })
  let browser
  const isGuarded = addGuard(ctx, mode, () => browser)
  if (!isGuarded) warn('DSH did not accept the guard, so nothing holds the browser tools')
  try {
    for (const warning of settings.warnings) warn(warning)
    const { config } = settings
    const limits = storeLimits(config)
    const dataRoot = dataRootOf()
    const store = createStore({ dataRoot, limits })
    const documentOf = createDocumentOf()
    const testing = mode === 'test' && isGuarded ? {
      preview: (wanted) => browser.preview(wanted),
      versions: () => { const { version } = browser.state(); return { plugin: VERSION, ...(version !== undefined && { browser: version }) } },
    } : undefined
    const parts = { store, documentOf, testing, status: createStatus(settings), maxBytes: limits.storeBytes, sessionOf: (id) => ctx.sessions.get(id) }
    const areArtifactsOn = config['artifacts.enabled'] && startArtifacts(ctx, parts, warn)
    if (isGuarded) {
      browser = createBrowserPart({ config, mode, store: areArtifactsOn ? store : undefined, documentOf, dataRoot, ownPort: () => ctx.get('webServer')?.port, isNameTaken: parts.status.view().parts.artifacts === 'name-taken', onState: ({ state, message }) => { if (state === 'refused') warn(message) } })
      parts.status.setBrowser(browser)
    }
    if (areArtifactsOn) {
      // Not awaited: it only removes what a stopped write has left.
      void store.cleanUp().then((result) => { if (!result.ok) warn(result.message) })
    } else registerRoutes(ctx, parts, (route) => route.name === 'status')
    if (mode === 'test' && isGuarded) {
      const part = browser
      ctx.effect(() => () => { void part.stop() })
      // Not awaited either: it runs the browser once, and the status says how far it is.
      void part.start()
    }
  } catch {
    warn('the plugin could not start and adds nothing')
  }
}
