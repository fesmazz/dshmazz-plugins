/**
 * The state of each part (architecture.md, C11). It lives in memory for one start; the
 * route `status` and the tab show it.
 */

/** The states of the artifact part. The two other parts come in W4 and W5 and are off. */
export const ARTIFACT_STATES = Object.freeze(['on', 'off', 'name-taken', 'store-place-unsafe'])

const LATER_PARTS = ['browser', 'computer']

/**
 * @param {{config: Record<string, boolean|number>, warnings: string[]}} settings - of `readConfig`.
 */
export function createStatus({ config, warnings }) {
  let artifacts = config['artifacts.enabled'] ? 'on' : 'off'
  const notes = [...warnings]
  for (const part of LATER_PARTS) if (config[`${part}.enabled`]) notes.push(`${part}.enabled has no effect: this version of the plugin does not have that part yet.`)
  return {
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
      return {
        parts: { artifacts: isUnsafe ? 'store-place-unsafe' : artifacts, browser: 'off', computer: 'off' },
        /** The setting of the artifact part: `off` can also mean that DSH refused it. */
        isSwitchedOn: config['artifacts.enabled'],
        warnings: isUnsafe ? [...notes, place.message] : [...notes],
      }
    },
  }
}
