/**
 * `client.js` on the real routes, tool and store: the tab asks the routes that DSH would
 * serve, in place of the stand-in of `client-dsh.js`.
 */

import fs from 'node:fs'
import { join } from 'node:path'
import { readConfig, storeLimits } from '../../src/config.js'
import { registerRoutes } from '../../src/routes.js'
import { createStatus } from '../../src/status.js'
import { toolDefinition } from '../../src/tool.js'
import { createAgent, createDsh } from '../fakes/dsh.js'
import { settle, start } from './client-dsh.js'
import { makeHome, openStore } from './store.js'

const HOST = 'dsh.example.test'
const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'

/**
 * @param {object} t - of the test.
 * @param {string} version - of DSH.
 * @param {{engines?: object[]}} [options] - the engines that passed; none without it.
 * @returns {Promise<object>} what `start` gives, and `home`, `use(args)` for a call of the
 *   tool, and `browse(address)` for what a frame loads.
 */
export async function startJoined(t, version, { engines = [] } = {}) {
  const home = makeHome(t)
  const workspace = join(home, 'project')
  fs.mkdirSync(workspace)
  const agent = createAgent({ id: 'session-1', cwd: workspace })
  const dsh = createDsh(version, { agents: [agent] })
  const settings = readConfig({})
  const store = openStore(home)
  dsh.ctx.tools.register(toolDefinition(store))
  registerRoutes(dsh.ctx, { store, status: createStatus(settings), maxBytes: storeLimits(settings.config).storeBytes, sessionOf: (id) => dsh.ctx.sessions.get(id), engines })
  /** Requests on their way; the store works on a real disk, so `quiet` waits for them. */
  let open = 0
  const browse = async (address, { method = 'GET', headers, body } = {}) => {
    const { pathname, search } = new URL(address)
    open += 1
    try {
      // What a browser adds by itself.
      const own = { 'user-agent': CHROME, 'sec-fetch-site': 'same-origin', ...(method === 'POST' && { origin: `https://${HOST}` }) }
      return await dsh.request(pathname + search, { host: HOST, method, headers: { ...own, ...headers }, body })
    } finally {
      open -= 1
    }
  }
  const quiet = async () => {
    for (let calm = 0; calm < 3; calm = open === 0 ? calm + 1 : 0) await settle()
  }
  const ui = await start({ host: { fetch: browse } })
  await quiet()
  return { ...ui, home, browse, quiet, use: (args) => dsh.call('artifact', args, { agent }) }
}
