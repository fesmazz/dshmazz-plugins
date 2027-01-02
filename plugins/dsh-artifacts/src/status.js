/**
 * The state of each part (architecture.md, C11). It lives in memory for one start; the
 * route `status` and the tab show it.
 */

import { failure } from './codes.js'

/** The states of the artifact part. Those of the browser part are in `launcher.js`; the computer part comes in W5 and is off. */
export const ARTIFACT_STATES = Object.freeze(['on', 'off', 'name-taken', 'store-place-unsafe'])

/**
 * @param {{config: Record<string, any>, warnings: string[]}} settings - of `readConfig`.
 */
export function createStatus({ config, warnings }) {
  let artifacts = config['artifacts.enabled'] ? 'on' : 'off'
  const notes = [...warnings]
  if (config['computer.enabled']) notes.push('computer.enabled has no effect: this version of the plugin does not have that part yet.')
  let browser
  /** What the tab shows of the browser part: no path and no preview address. */
  function browserView() {
    if (!config['browser.enabled']) return { state: 'off', browser: null }
    const { state, code, message, version } = browser?.state() ?? { state: 'refused', ...failure('browser-start-failed', { what: 'the plugin' }) }
    return {
      state,
      browser: {
        ...(code !== undefined && { code, message }), ...(version !== undefined && { version }),
        allowedPorts: config['browser.allowedPorts'], allowedHosts: config['browser.allowedHosts'], decisions: browser?.decisions() ?? [],
      },
    }
  }
  return {
    /** The part of `createBrowserPart`, which is asked at each view. */
    setBrowser(part) { browser = part },
    /** Set when the plugin starts. `note` is one line for the user. */
    setArtifacts(state, note) {
      if (!ARTIFACT_STATES.includes(state)) throw new TypeError(`unknown state "${state}"`)
      artifacts = state
      if (note !== undefined) notes.push(note)
    },
    /**
     * @param {{ok: boolean, code?: string, message?: string}} [place] - what the store says
     *   about its folder now. The user can repair it while DSH runs, so it is not kept.
     */
    view(place) {
      const isUnsafe = artifacts === 'on' && place?.ok === false
      const { state, browser: browserFacts } = browserView()
      return {
        parts: { artifacts: isUnsafe ? 'store-place-unsafe' : artifacts, browser: state, computer: 'off' },
        browser: browserFacts,
        /** The setting of the artifact part: `off` can also mean that DSH refused it. */
        isSwitchedOn: config['artifacts.enabled'],
        warnings: isUnsafe ? [...notes, place.message] : [...notes],
      }
    },
  }
}
