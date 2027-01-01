/** Helpers for the store tests. Everything happens in folders below `os.tmpdir()`. */

import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { readConfig, storeLimits } from '../../src/config.js'
import { createStore } from '../../src/store.js'

export const WORKSPACE = '/work/one'
export const LIMITS = storeLimits(readConfig({}).config)

/** A new private data folder that the test removes. */
export function makeHome(t) {
  const home = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'dsh-artifacts-test-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  return home
}

/** The size of the file `meta.json` of an artifact. */
export const metaBytes = (home, id) => fs.statSync(join(rootOf(home), id, 'meta.json')).size

export const rootOf = (home) => join(home, 'dsh-artifacts')

export function openStore(home, options = {}) {
  return createStore({ dataRoot: home, limits: LIMITS, ...options })
}

export const pageInput = (extra = {}) => ({ title: 'A page', html: '<h1>one</h1>', workspace: WORKSPACE, sessionId: 'session-1', ...extra })
export const image = (name, text, type = 'png') => ({ name, type, data: Buffer.from(text) })

/** Every name below a folder with its kind, mode and content, to compare before and after. */
export function treeOf(folder) {
  const tree = {}
  const walk = (path) => {
    for (const name of fs.readdirSync(path).sort()) {
      const child = join(path, name)
      const stats = fs.lstatSync(child)
      const mode = (stats.mode & 0o777).toString(8)
      const key = relative(folder, child)
      if (stats.isDirectory()) {
        tree[key] = `folder ${mode}`
        walk(child)
      } else if (stats.isSymbolicLink()) tree[key] = `link ${fs.readlinkSync(child)}`
      else tree[key] = `file ${mode} ${createHash('sha256').update(fs.readFileSync(child)).digest('hex')}`
    }
  }
  if (fs.existsSync(folder)) walk(folder)
  return tree
}

/** Make the lock look older than a minute, as after a stop long ago. */
export function ageLock(home, seconds = 61) {
  const lock = join(rootOf(home), 'lock')
  if (!fs.existsSync(lock)) return
  const time = Date.now() / 1000 - seconds
  fs.utimesSync(lock, time, time)
}

/** Leave a lock of another process. */
export function placeLock(home, token = 'of another process') {
  fs.writeFileSync(join(rootOf(home), 'lock'), token, { mode: 0o600 })
}

/** An artifact folder whose `meta.json` holds `text`, with files that a cleanup would like. */
export function placeArtifact(home, id, text) {
  const folder = join(rootOf(home), id)
  fs.mkdirSync(join(folder, 'v', '7'), { recursive: true, mode: 0o700 })
  fs.mkdirSync(join(folder, '.new-0123456789abcdef'), { mode: 0o700 })
  fs.writeFileSync(join(folder, 'v', '7', 'index.html'), 'kept', { mode: 0o600 })
  if (text !== undefined) fs.writeFileSync(join(folder, 'meta.json'), text, { mode: 0o600 })
  return folder
}

/**
 * `node:fs` with a call before each step that changes something on the disk: making,
 * writing, flushing, renaming and removing.
 * @param {(step: {name: string, path: string, index: number, file?: object, data?: any}) => any} onStep -
 *   awaited; what it throws is thrown by the step. `index` counts from 1.
 * @param {object} [replace] - functions of `fs.promises` to use instead.
 */
export function steppedFs(onStep, replace = {}) {
  let index = 0
  const step = (name, path, more) => onStep({ name, path: String(path), index: ++index, ...more })
  const api = { ...fs.promises, ...replace }
  const promises = { ...api }
  for (const name of ['mkdir', 'rename', 'rm', 'unlink', 'link']) {
    promises[name] = async (...args) => {
      await step(name, args[0], { target: args[1] })
      return api[name](...args)
    }
  }
  promises.open = async (path, flags, mode) => {
    if (flags & fs.constants.O_CREAT) await step('open', path)
    const file = await api.open(path, flags, mode)
    return {
      stat: () => file.stat(),
      read: (...args) => file.read(...args),
      close: () => file.close(),
      async writeFile(data) {
        await step('write', path, { file, data })
        return file.writeFile(data)
      },
      async sync() {
        await step('sync', path)
        return file.sync()
      },
    }
  }
  return { promises, constants: fs.constants }
}

/**
 * A backend that stops its store at one step until `goOn` is called, as when its process
 * is suspended there.
 * @param {(step: object) => boolean} isThere - the first step for which it is true.
 */
export function suspendAt(isThere) {
  const reached = Promise.withResolvers()
  const gate = Promise.withResolvers()
  let isUsed = false
  const backend = steppedFs(async (step) => {
    if (isUsed || !isThere(step)) return
    isUsed = true
    reached.resolve()
    await gate.promise
  })
  return { backend, reached: reached.promise, goOn: gate.resolve }
}
