/**
 * The guard (browser-testing.md, section 7): which tool calls may run. DSH asks it before
 * every call of the process, whoever makes it. It is synchronous and reads no file itself.
 */

import { failure } from './codes.js'

const PREFIX = 'mcp__playwright-mcp__'
const PROVIDER = 'playwright-mcp'

/** BT-19. What is not here is denied, so a new tool of the provider is too. */
export const BROWSER_TOOLS = Object.freeze([
  'navigate', 'navigate_back', 'tabs', 'snapshot', 'find', 'take_screenshot', 'click', 'hover', 'drag', 'type', 'press_key',
  'select_option', 'fill_form', 'handle_dialog', 'wait_for', 'resize', 'console_messages', 'network_requests', 'network_request',
  'evaluate', 'close', 'file_upload',
].map((name) => `${PREFIX}browser_${name}`))

/** BT-22: what else may run in the test profile. */
export const TEST_TOOLS = Object.freeze(['artifact', 'skill', 'ask_user_question'])

const RESOURCE_TOOLS = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']

/** BT-31: the profiles that come with DSH. */
const OWN_PROFILES = ['web', 'headless', 'sdk', 'sdk-minimal', 'acp', 'desktop']

/**
 * BT-18, BT-31: how the guard works for this start of the plugin.
 * @param {{isSwitchedOn: boolean, profileName: unknown}} facts - the name as DSH gives it, if it does.
 * @returns {'off'|'test'}
 */
export function modeOf({ isSwitchedOn, profileName }) {
  const isOwnProfile = typeof profileName === 'string' && profileName !== '' && !OWN_PROFILES.includes(profileName)
  return isSwitchedOn === true && isOwnProfile ? 'test' : 'off'
}

const textOf = ({ code, message }) => `${code}: ${message}`
const deny = (code, details) => textOf(failure(code, details))

/** BT-20: the only arguments of the allowed tools that name a file or an address. */
function argumentDenial(args) {
  const has = (key) => args[key] !== undefined
  if (has('filename')) return deny('browser-argument-denied', { field: 'filename', expected: 'left out' })
  if (has('paths') && !(Array.isArray(args.paths) && args.paths.length === 0)) return deny('browser-argument-denied', { field: 'paths', expected: 'an empty list or left out' })
  if (has('url') && !(typeof args.url === 'string' && /^https?:\/\//.test(args.url))) return deny('browser-argument-denied', { field: 'url', expected: 'an address that starts with http:// or https://' })
  return undefined
}

/**
 * The function for `ctx.tools.guard`.
 * @param {object} parts
 * @param {'off'|'test'} parts.mode - of `modeOf`.
 * @param {() => {state: string, code?: string, message?: string}|undefined} parts.state - of the browser part.
 * @param {(exec: object) => {header?: string, current?: string}} parts.folderOf - the folder in the header of
 *   the Session, and where the Session is now when DSH says it.
 * @param {(folder: string) => {ok: boolean, code?: string, message?: string}} parts.checkFolder - BT-21 and BT-33.
 * @returns {(exec: object) => string|undefined} the denial. It never holds an argument.
 */
export function createGuard({ mode, state, folderOf, checkFolder }) {
  function denialOff({ name, arguments: args }) {
    const isOfProvider = name.startsWith(PREFIX) || (RESOURCE_TOOLS.includes(name) && args?.server === PROVIDER)
    return isOfProvider ? deny('browser-off') : undefined
  }

  function denialInTests(exec) {
    if (TEST_TOOLS.includes(exec.name)) return undefined
    if (!BROWSER_TOOLS.includes(exec.name)) return deny('browser-tool-denied')
    const wrong = argumentDenial(exec.arguments)
    if (wrong !== undefined) return wrong
    const part = state()
    if (part?.state !== 'on') return part?.code === undefined ? deny('browser-not-ready') : textOf(part)
    const { header, current } = folderOf(exec)
    if (typeof header !== 'string') return deny('browser-test-folder')
    if (current !== undefined && current !== header) return deny('browser-test-folder', { fix: 'this Session has moved to another folder; open a new Session in the test folder' })
    const folder = checkFolder(header)
    return folder.ok === true ? undefined : textOf(folder)
  }

  return (exec) => {
    try {
      return mode === 'test' ? denialInTests(exec) : denialOff(exec)
    } catch {
      // BT-18: what cannot be judged does not run.
      return deny('browser-tool-denied')
    }
  }
}
