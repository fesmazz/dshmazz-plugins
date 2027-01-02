/**
 * The process of `runtime-permissions.test.js`: it goes the whole way of
 * `journey.js` and then tries what the plugin must never do. Started with one JSON
 * argument; without it, as by `node --test`, it does nothing.
 *
 * Node grants a directory only with everything in it, so a grant for the folders
 * above the world would open the whole disk. The ledger looks at the identity of
 * these folders. The parent process reads the identities and only they are answered
 * here; every other call reaches the runtime.
 */

import childProcess from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'

/** Try one call; gives the code of its refusal, or `allowed`. */
async function attempt(run) {
  try {
    await run()
    return 'allowed'
  } catch (error) {
    return error.code ?? error.name
  }
}

const started = (child) => new Promise((resolve, reject) => { child.once('error', reject).once('exit', resolve) })

/**
 * Node 24 turns `fsync` off as soon as the permission model is on, whatever was granted. It is no
 * right to a place, so only this refusal is left out here. DSH does not use the permission model.
 */
async function allowSync() {
  const handle = await fs.promises.open(process.argv[1])
  const kind = Object.getPrototypeOf(handle)
  await handle.close()
  const { sync } = kind
  kind.sync = async function () {
    try { return await sync.call(this) } catch (error) { if (!/fsync API is disabled/.test(error?.message)) throw error }
  }
}

async function main({ world, above, outside }) {
  await allowSync()
  const { stat } = fs.promises
  let asked = 0
  fs.promises.stat = async (path, ...rest) => {
    if (!Object.hasOwn(above, path)) return stat(path, ...rest)
    asked++
    return above[path]
  }
  const { travel } = await import('./journey.js')
  const { steps, ctx } = await travel(world)
  const refusals = {
    'read outside': await attempt(() => fs.promises.readFile(join(outside, 'file'))),
    'list outside': await attempt(() => fs.promises.readdir(outside)),
    'write outside': await attempt(() => fs.promises.writeFile(join(outside, 'new'), 'x')),
    'write into the store': await attempt(() => fs.promises.writeFile(join(world.store, 'new'), 'x')),
    'write into the project': await attempt(() => fs.promises.writeFile(join(world.project, 'new'), 'x')),
    'write beside the ledger directory': await attempt(() => fs.promises.writeFile(join(world.data, 'new'), 'x')),
    'start a process': await attempt(() => started(childProcess.spawn(process.execPath, ['--version'], { stdio: 'ignore' }))),
    'start a worker': await attempt(() => started(new Worker('', { eval: true }))),
  }
  console.log(JSON.stringify({ version: process.version, steps: steps.map(({ name }) => name), sessions: ctx.sessionPersistence.store.size, asked, refusals }))
}

if (process.argv[1]?.endsWith('permission-run.js') && process.argv[2] !== undefined) await main(JSON.parse(process.argv[2]))
