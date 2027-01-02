/** Start the plugin on a stand-in of DSH, with its data in a folder of the test. */

import fs from 'node:fs'
import { join } from 'node:path'
import * as plugin from '../../index.js'
import { createAgent, createDsh } from '../fakes/dsh.js'
import { makeHome } from './store.js'

export const ORIGIN = 'http://dsh.test'
/** The headers of a request that the tab makes. */
export const OWN = { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }

/** `apply` with `DSH_HOME` set to `home`; the variable is put back afterwards. */
export function applyIn(home, ctx, config) {
  const before = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return plugin.apply(ctx, config)
  } finally {
    if (before === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = before
  }
}

/**
 * @param {object} t - of the test.
 * @param {string} version - of DSH.
 * @returns {object} the stand-in, `home`, a real folder `workspace`, `agent` in it, and
 *   `use(args, options)` for one call of the tool.
 */
export function startPlugin(t, version, { config, agents = [], ...options } = {}) {
  const home = makeHome(t)
  const workspace = join(makeHome(t), 'project')
  fs.mkdirSync(workspace)
  const agent = createAgent({ id: 'session-1', cwd: workspace })
  const dsh = createDsh(version, { agents: [agent, ...agents], ...options })
  applyIn(home, dsh.ctx, config)
  const use = (args, options = {}) => dsh.call('artifact', args, { agent, ...options })
  const get = async (route, headers) => dsh.request(`/api/dsh-artifacts/${route}`, { headers })
  const post = async (route, body, headers = OWN) => dsh.request(`/api/dsh-artifacts/${route}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) })
  return { ...dsh, home, workspace, agent, use, get, post }
}
