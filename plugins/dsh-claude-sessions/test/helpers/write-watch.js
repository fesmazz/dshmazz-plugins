/**
 * A watch over `node:fs` itself: every call that can write is recorded with its
 * paths and then done. It sees every module of the process, whichever way the
 * module imported the function (INV-3).
 */

import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

const NAMES = [
  'writeFile', 'appendFile', 'rename', 'unlink', 'mkdir', 'mkdtemp', 'rm', 'rmdir', 'copyFile', 'cp', 'symlink', 'link', 'truncate', 'ftruncate',
  'utimes', 'lutimes', 'futimes', 'chmod', 'lchmod', 'fchmod', 'chown', 'lchown', 'fchown', 'write', 'writev',
]
/** Calls with two paths; the second argument of the others is no path. */
const TWO_PATHS = new Set(['rename', 'copyFile', 'cp', 'symlink', 'link'])
const { O_WRONLY, O_RDWR, O_APPEND, O_CREAT, O_TRUNC } = fs.constants
const WRITE_FLAGS = O_WRONLY | O_RDWR | O_APPEND | O_CREAT | O_TRUNC

const canWrite = (flags = 'r') => (typeof flags === 'number' ? (flags & WRITE_FLAGS) !== 0 : flags !== 'r' && flags !== 'rs')

/**
 * @param {object} t - the test context; the watch ends with the test.
 * @returns {{name: string, paths: unknown[]}[]} the calls, in order, as they come.
 */
export function watchWrites(t) {
  const calls = []
  const watch = (target, name, isWrite = () => true) => {
    const real = target[name]
    if (typeof real !== 'function') return
    const base = name.replace(/Sync$/, '')
    t.mock.method(target, name, function watched(...args) {
      if (isWrite(args)) calls.push({ name: base, paths: args.slice(0, TWO_PATHS.has(base) ? 2 : 1) })
      return real.apply(this, args)
    })
  }
  for (const name of NAMES) [[fs, name], [fs, `${name}Sync`], [fs.promises, name]].forEach(([target, one]) => watch(target, one))
  for (const [target, name] of [[fs, 'open'], [fs, 'openSync'], [fs.promises, 'open']]) watch(target, name, ([, flags]) => canWrite(typeof flags === 'function' ? undefined : flags))
  watch(fs, 'createWriteStream')
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  return calls
}
