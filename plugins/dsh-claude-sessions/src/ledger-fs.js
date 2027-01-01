/**
 * ledger-fs.js: the only write path of the plugin (session-import.md 4.6; threat
 * model T-51, INV-3, AC-44).
 *
 * It touches three names in one directory: `ledger.json`, a temporary
 * `ledger.json.<random>.tmp` and `ledger.json.corrupt` (with a random end when
 * something else is in the way). The directory is its own
 * (mode 0700) and the only one the plugin ever creates; the parent, the DSH data
 * root, must exist.
 *
 * Every call finds the real place again and refuses it inside a forbidden folder
 * or a repository. Node has no `openat`, so a path can change between a check and
 * its use. The remaining window needs write access to the private directory or
 * its parent; both are checked for owner and mode, which leaves only processes of
 * the DSH user, who can write the file anyway.
 *
 * No function throws. Messages are fixed text without a path.
 */

import fs from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { registerCodes } from './codes.js'
import { DEFAULT_MAX_BYTES, LEDGER_FILE, isInside } from './ledger.js'
import { err, ok } from './result.js'

registerCodes('ledger-fs', { 'ledger-place-unsafe': 'error' })

/** Reads of a file that is replaced meanwhile. */
const MAX_READ_TRIES = 5
/** A temporary file this old belongs to no running write. */
const STALE_TEMP_MS = 24 * 60 * 60 * 1000
/** Exactly the names that `writeLedgerAtomic` makes. */
const TEMP_RE = /^ledger\.json\.[0-9a-f]{16}\.tmp$/

/** A refusal with its code; any other error becomes `io-error`. */
class Refusal extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

const refusePath = (message) => new Refusal('ledger-path-refused', message)
const distrust = (message) => new Refusal('ledger-untrusted', message)
/** Says nothing about the file in it, which may be healthy. */
const unsafePlace = (message) => new Refusal('ledger-place-unsafe', message)

async function settle(work) {
  try {
    return ok(await work())
  } catch (error) {
    return error instanceof Refusal ? err(error.code, error.message) : err('io-error', 'filesystem error')
  }
}

const isAbsent = (error) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
const isSameFile = (a, b) => a.dev === b.dev && a.ino === b.ino

/** The value of a file call, or undefined when nothing is there. */
async function ifPresent(promise) {
  try {
    return await promise
  } catch (error) {
    if (isAbsent(error)) return undefined
    throw error
  }
}

// ---- place ----

/** The real path of a folder that may not exist yet: its nearest real ancestor
 * plus the rest. A link that leads nowhere is an error, since its target could
 * be created later. */
async function realPlace(api, path) {
  const real = await ifPresent(api.realpath(path))
  if (real !== undefined) return real
  if (await ifPresent(api.lstat(path)) !== undefined) throw refusePath('a protected folder is a broken link')
  return join(await realPlace(api, dirname(path)), basename(path))
}

function withAncestors(dir) {
  const parent = dirname(dir)
  return parent === dir ? [dir] : [dir, ...withAncestors(parent)]
}

/**
 * Refuse a directory inside a forbidden folder or a repository. Folders are
 * compared by path and by identity: one folder can have two names (letter case,
 * a mount).
 */
async function assertOutside(api, dir, regions) {
  try {
    const identities = []
    for (const region of regions) {
      if (isInside(await realPlace(api, region), dir)) throw refusePath('the ledger may not lie inside a Claude folder')
      const stats = await ifPresent(api.stat(region))
      if (stats !== undefined) identities.push(stats)
    }
    for (const folder of withAncestors(dir)) {
      if (await ifPresent(api.lstat(join(folder, '.git'))) !== undefined) throw refusePath('the ledger may not lie inside a repository')
      const stats = await ifPresent(api.stat(folder))
      if (stats !== undefined && identities.some((region) => isSameFile(region, stats))) {
        throw refusePath('the ledger may not lie inside a Claude folder')
      }
    }
  } catch (error) {
    // What cannot be checked is not used now; the next call may be able to check.
    throw error instanceof Refusal ? error : new Refusal('io-error', 'the place of the ledger could not be checked')
  }
}

const isMine = (stats) => stats.uid === process.getuid?.()
const isPrivate = (stats) => (stats.mode & 0o077) === 0

/**
 * The data root must belong to the DSH user or to root, and the world may not
 * replace a folder in it. Its group may: a login with umask 002 makes every folder
 * so. A member of the group could only put a folder of their own in the place of
 * ours, which `assertDirectory` refuses.
 */
function assertRoot(stats) {
  if (!stats.isDirectory()) throw refusePath('the ledger has no data directory')
  // The sticky bit keeps others from replacing what is not theirs.
  const isOpenToOthers = (stats.mode & 0o002) !== 0 && (stats.mode & 0o1000) === 0
  if (isOpenToOthers || !(isMine(stats) || stats.uid === 0)) throw unsafePlace('another user can change the data directory')
}

function assertDirectory(stats) {
  if (stats.isSymbolicLink() || !stats.isDirectory()) throw refusePath('the ledger directory is a link or no directory')
  if (!isMine(stats) || !isPrivate(stats)) throw unsafePlace('the ledger directory must be private (owner only, mode 0700)')
}

/**
 * Find and check the ledger directory.
 * @returns {Promise<{dir: string, stats: object}|undefined>} undefined when it
 *   does not exist and `create` is not set.
 */
async function locate(api, path, regions, { create = false } = {}) {
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path || basename(path) !== LEDGER_FILE) {
    throw refusePath('not a ledger path')
  }
  if (!Array.isArray(regions) || regions.length === 0) throw refusePath('the protected folders are not known')
  const root = await ifPresent(api.realpath(dirname(dirname(path))))
  if (root === undefined) {
    if (create) throw new Refusal('io-error', 'the data directory does not exist')
    return undefined
  }
  const dir = join(root, basename(dirname(path)))
  await assertOutside(api, dir, regions)
  assertRoot(await api.stat(root))

  let stats = await ifPresent(api.lstat(dir))
  if (stats === undefined && create) {
    // Another DSH process may create it first; the checks below judge the result.
    await api.mkdir(dir, { mode: 0o700 }).catch((error) => { if (error?.code !== 'EEXIST') throw error })
    stats = await api.lstat(dir)
  }
  if (stats === undefined) return undefined
  assertDirectory(stats)
  return { dir, stats }
}

// ---- file ----

function assertFile(stats, maxBytes) {
  if (!stats.isFile() || stats.nlink !== 1) throw distrust('the ledger is not a plain file')
  if (!isMine(stats) || !isPrivate(stats)) throw distrust('the ledger file must be private (owner only, mode 0600)')
  if (stats.size > maxBytes) throw new Refusal('ledger-corrupt', 'the ledger file is too large')
}

/** True when `found` is still the file under its name. */
async function isInPlace(api, file, found) {
  const now = await ifPresent(api.lstat(file))
  return now !== undefined && now.nlink !== 0 && isSameFile(now, found)
}

/** Read at most `maxBytes`, whatever the size was a moment ago. */
async function readBounded(handle, maxBytes) {
  const chunks = []
  let total = 0
  for (;;) {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(64 * 1024), 0, 64 * 1024, null)
    if (bytesRead === 0) return Buffer.concat(chunks).toString('utf8')
    total += bytesRead
    if (total > maxBytes) throw new Refusal('ledger-corrupt', 'the ledger file is too large')
    chunks.push(buffer.subarray(0, bytesRead))
  }
}

/** Read the file that `found` describes, or undefined when it was replaced. */
async function readFound({ promises: api, constants }, file, found, maxBytes) {
  assertFile(found, maxBytes)
  let handle
  try {
    handle = await api.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    // Moved away, or a link now: the next try judges what is there.
    if (error?.code === 'ENOENT' || error?.code === 'ELOOP') return undefined
    throw error
  }
  try {
    const opened = await handle.stat()
    if (!isSameFile(found, opened) || opened.nlink === 0) return undefined
    assertFile(opened, maxBytes)
    return { text: await readBounded(handle, maxBytes) }
  } finally {
    await handle.close()
  }
}

/**
 * One try to read the file.
 * @returns {Promise<{text: string|null}|undefined>} undefined when the file was
 *   replaced meanwhile: what was seen then says nothing about the ledger.
 */
async function tryRead(backend, file, maxBytes) {
  const api = backend.promises
  const found = await ifPresent(api.lstat(file))
  if (found === undefined) return { text: null }
  // Without a name it is the file that a rename has just replaced.
  if (found.nlink === 0) return undefined
  try {
    return await readFound(backend, file, found, maxBytes)
  } catch (error) {
    // A refusal counts only against the file that is still there.
    if (error instanceof Refusal && !(await isInPlace(api, file, found))) return undefined
    throw error
  }
}

/**
 * Read the ledger file. It changes nothing.
 * @param {string} path - of `ledgerPathFor`.
 * @param {{regions: string[], maxBytes?: number, fs?: object}} options -
 *   `regions` are the folders the ledger may not lie in; `fs` replaces `node:fs`
 *   in tests.
 * @returns {Promise<object>} Result of the text, null when there is no file; or
 *   `ledger-path-refused`, `ledger-place-unsafe` (others can change the data root
 *   or the ledger directory), `ledger-untrusted` (link, special file, foreign
 *   owner, loose mode), `ledger-corrupt` (too large) or `io-error`, which says nothing
 *   about the content; a file that is replaced during every try is one.
 */
export function readLedger(path, { regions, maxBytes = DEFAULT_MAX_BYTES, fs: backend = fs } = {}) {
  return settle(async () => {
    const place = await locate(backend.promises, path, regions)
    if (place === undefined) return null
    for (let i = 0; i < MAX_READ_TRIES; i++) {
      const read = await tryRead(backend, join(place.dir, LEDGER_FILE), maxBytes)
      if (read !== undefined) return read.text
    }
    throw new Refusal('io-error', 'the ledger file changed while it was opened')
  })
}

/** Remove a temporary file of this module; what stays does no harm. */
const removeTemp = (api, temp) => api.unlink(temp).catch(() => {})

/** Remove the temporary files that crashed writes left. Best effort. */
async function removeStaleTemps(api, dir, nowMs) {
  const names = await api.readdir(dir).catch(() => [])
  for (const name of names.filter((candidate) => TEMP_RE.test(candidate))) {
    const temp = join(dir, name)
    const stats = await api.lstat(temp).catch(() => undefined)
    if (stats?.isFile() && isMine(stats) && nowMs - stats.mtimeMs > STALE_TEMP_MS) await removeTemp(api, temp)
  }
}

/**
 * Replace the ledger file: a crash leaves the old file or the new one. The
 * caller serializes its writes. A write that worked also removes temporary files
 * older than a day.
 * @param {string} path - of `ledgerPathFor`.
 * @param {string} text
 * @param {{regions: string[], nowMs?: number, fs?: object}} options - as for
 *   `readLedger`; without the time `nowMs` no temporary file counts as old.
 * @returns {Promise<object>} Result of null, or `ledger-path-refused`,
 *   `ledger-place-unsafe` or `io-error`.
 */
export function writeLedgerAtomic(path, text, { regions, nowMs = 0, fs: backend = fs } = {}) {
  const { promises: api, constants } = backend
  return settle(async () => {
    const place = await locate(api, path, regions, { create: true })
    const temp = join(place.dir, `${LEDGER_FILE}.${randomBytes(8).toString('hex')}.tmp`)
    const handle = await api.open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try {
      let written
      try {
        await handle.writeFile(text, 'utf8')
        await handle.sync()
        written = await handle.stat()
      } finally {
        await handle.close()
      }
      // The place may have changed while the file was written.
      const now = await locate(api, path, regions)
      if (now === undefined || now.dir !== place.dir || !isSameFile(now.stats, place.stats) || !isSameFile(await api.lstat(temp), written)) {
        throw refusePath('the ledger directory changed during the write')
      }
      await api.rename(temp, join(place.dir, LEDGER_FILE))
    } catch (error) {
      await removeTemp(api, temp)
      throw error
    }
    await removeStaleTemps(api, place.dir, nowMs)
    return null
  })
}

/** A rename that fails because of what stands at the target. */
const isInTheWay = (error) => ['EISDIR', 'ENOTDIR', 'ENOTEMPTY', 'EEXIST'].includes(error?.code)

/** Move the ledger file to `name`. Only a missing file is no error. */
async function moveAside(api, place, name) {
  await api.rename(join(place.dir, LEDGER_FILE), join(place.dir, name)).catch((error) => { if (error?.code !== 'ENOENT') throw error })
}

/**
 * Move a bad ledger file to `ledger.json.corrupt`, over an earlier one. A link is
 * moved itself; its target is not touched. When a directory is in the way (or the
 * bad "file" is one), the name gets a random end, so that nothing there can block
 * the ledger for good and nothing is deleted.
 * @param {string} path - of `ledgerPathFor`.
 * @param {{regions: string[], fs?: object}} options - as for `readLedger`.
 * @returns {Promise<object>} Result of null, also when there is no file.
 */
export function setAside(path, { regions, fs: backend = fs } = {}) {
  const api = backend.promises
  return settle(async () => {
    const place = await locate(api, path, regions)
    if (place === undefined) return null
    const name = `${LEDGER_FILE}.corrupt`
    await moveAside(api, place, name).catch((error) => {
      if (!isInTheWay(error)) throw error
      return moveAside(api, place, `${name}.${randomBytes(8).toString('hex')}`)
    })
    return null
  })
}
