/**
 * Host half of the Artifacts plugin.
 *
 * Wave W1 holds the contracts and the store only. The tool, the routes and the tab
 * come in W2, so `apply` registers nothing and touches no file.
 */

/** Cordis plugin name. */
export const name = 'artifacts'

/** Services this plugin cannot work without: none yet. */
export const inject = []

/** Nothing to add to DSH yet. It never throws, so a Session can always start. */
export function apply() {}
