/**
 * store-fs.js: the only module that opens, writes or removes artifact files
 * (store-and-tool.md, ST-1 to ST-8). `store.js` holds the rules and calls it.
 *
 * Names in the store folder: `lock`, `<id>/meta.json`, `<id>/v/<n>/`, and temporary
 * names that end in 16 random hex digits. A cleanup removes only names of that form.
 *
 * Node has no `openat`, so a folder could change between its check and its use. The
 * store folder is private and belongs to the DSH user, which leaves only programs of
 * that user, who can write the files anyway.
 *
 * Checks of a path and of the lock come from `plugins/dsh-claude-sessions/src/ledger-fs.js`.
 * `lib/store.js` of `dsh-artifact` 0.8.1 was read first; no code was taken from it.
 *
 * A function throws a `Refusal` with a code of `codes.js`, or the error of the disk.
 */

import fs from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { FIXED_LIMITS } from './config.js'
import { artifactBytes, formatMeta, isArtifactId, parseMeta } from './model.js'

const STORE_FOLDER = 'dsh-artifacts'
const LOCK = 'lock'
const META = 'meta.json'
const PAGE = 'index.html'
const IMAGES = 'assets'

const LOCK_WAIT_MS = 5_000
const STALE_LOCK_MS = 60_000
const LOCK_POLL_MS = 20
/** 200 versions with 20 images and 50 libraries each stay below this. */
const MAX_META_BYTES = 8 * 1024 * 1024
/** Artifacts read at the same time. */
const PARALLEL = 16

const TEMP_IN_STORE_RE = /^\.(?:new|lock|trash-[a-z2-7]{16})-[0-9a-f]{16}$/
const TEMP_IN_ARTIFACT_RE = /^\.(?:new|meta)-[0-9a-f]{16}$/
/** A version folder that a cleanup has taken out of `v/`, with its number. */
const TAKEN_VERSION_RE = /^\.old-([1-9]\d{0,8})-[0-9a-f]{16}$/
const VERSION_FOLDER_RE = /^[1-9]\d{0,8}$/

/** Ends an operation with a code; `details` fill the message. */
export class Refusal extends Error {
  constructor(code, details = {}) {
    super(code)
    this.code = code
    this.details = details
  }
}

const unsafePlace = (fix) => new Refusal('store-place-unsafe', { fix })
const randomEnd = () => randomBytes(8).toString('hex')
const isAbsent = (error) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR'

/** The value of a file call, or undefined when nothing is there. */
async function ifPresent(promise) {
  try {
    return await promise
  } catch (error) {
    if (isAbsent(error)) return undefined
    throw error
  }
}

/** Like `Promise.all(items.map(work))`, with a few at a time. */
async function mapSome(items, work) {
  const results = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await work(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, worker))
  return results
}

/** The hash by which `meta.json` knows a page or an image. */
export const sha256 = (data) => createHash('sha256').update(data).digest('hex')

/**
 * The files of one store.
 * @param {object} options
 * @param {string|undefined} options.dataRoot - the DSH data folder; it must exist.
 * @param {object} [options.backend] - replaces `node:fs` in tests.
 * @param {number} [options.lockWaitMs]
 */
export function createStoreFiles({ dataRoot, backend = fs, lockWaitMs = LOCK_WAIT_MS }) {
  const { promises: api, constants } = backend

  // ---- place ----

  const isMine = (stats) => stats.uid === process.getuid?.()

  /**
   * Find and check the store folder, before every operation (ST-4).
   * @returns {Promise<string|undefined>} undefined when it does not exist and
   *   `create` is not set.
   */
  async function openRoot({ create = false } = {}) {
    if (typeof dataRoot !== 'string' || !isAbsolute(dataRoot) || dataRoot.includes('\0')) throw unsafePlace('DSH has no data folder with a full path')
    let root
    let stats
    try {
      const home = await ifPresent(api.realpath(dataRoot))
      if (home === undefined) throw unsafePlace('the data folder of DSH does not exist')
      const homeStats = await api.stat(home)
      // Who may rename in the data folder can put a folder of their own in our place.
      const isOpen = (homeStats.mode & 0o002) !== 0 && (homeStats.mode & 0o1000) === 0
      if (!homeStats.isDirectory() || isOpen || !(isMine(homeStats) || homeStats.uid === 0)) throw unsafePlace('another user can change the data folder of DSH')
      root = join(home, STORE_FOLDER)
      stats = await ifPresent(api.lstat(root))
    } catch (error) {
      throw error instanceof Refusal ? error : unsafePlace('the data folder of DSH cannot be read')
    }
    if (stats === undefined) {
      if (!create) return undefined
      // Another DSH process may make it first; the checks below judge the result.
      await api.mkdir(root, { mode: 0o700 }).catch((error) => { if (error?.code !== 'EEXIST') throw error })
      await syncFolder(dataRoot)
      stats = await api.lstat(root)
    }
    if (!stats.isDirectory()) throw unsafePlace('it is a link or no folder')
    if (!isMine(stats)) throw unsafePlace('it belongs to another user')
    if ((stats.mode & 0o077) !== 0) throw unsafePlace('other users can open it; set its mode to 0700')
    return root
  }

  /** True for a real folder; a link to one is none. */
  async function isFolder(path) {
    return (await ifPresent(api.lstat(path)))?.isDirectory() === true
  }

  /** The real path of a folder outside the store, or undefined when there is none. */
  async function realFolder(path) {
    const real = await ifPresent(api.realpath(path))
    return real !== undefined && await isFolder(real) ? real : undefined
  }

  // ---- reading ----

  /**
   * Read a regular file of at most `maxBytes` without following a link.
   * @param {(stats: object) => any} [isExpected] - asked about the open file before it is read.
   * @returns {Promise<Buffer|undefined>} undefined when it is absent, a link, no
   *   regular file, larger or not the expected one.
   */
  async function readRegular(path, maxBytes, isExpected = () => true) {
    let handle
    try {
      // Without O_NONBLOCK a named pipe would hold the call.
      handle = await api.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    } catch (error) {
      if (isAbsent(error) || error?.code === 'ELOOP') return undefined
      throw error
    }
    try {
      const stats = await handle.stat()
      if (!stats.isFile() || stats.size > maxBytes || !await isExpected(stats)) return undefined
      const data = Buffer.alloc(stats.size)
      let length = 0
      while (length < data.length) {
        const { bytesRead } = await handle.read(data, length, data.length - length, length)
        if (bytesRead === 0) break
        length += bytesRead
      }
      return data.subarray(0, length)
    } finally {
      await handle.close()
    }
  }

  /**
   * An image of the workspace, for a copy into a version (AS-2, AS-3).
   *
   * Only the last step of a path may be no link; a folder before it may be one that stays
   * in the workspace. A folder can be exchanged for a link at any moment, and back again.
   * So after the file is open, its real path has to be the checked one, and the file that
   * then stands there has to be the open one.
   * @param {string} workspace - a real path.
   * @param {string} path - of the agent, relative to the workspace.
   * @returns {Promise<Buffer>} or a refusal `asset-refused` that says why, without a path.
   */
  async function readWorkspaceImage(workspace, path, name) {
    const refuse = (why) => { throw new Refusal('asset-refused', { name, why }) }
    const isInside = (place) => place === workspace || place.startsWith(workspace.endsWith('/') ? workspace : `${workspace}/`)
    const named = resolve(workspace, path)
    const real = (place) => api.realpath(place).catch(() => undefined)
    // Before the disk is asked, so that a path outside does not tell what exists there.
    if (named === workspace || !isInside(named)) refuse('its path leaves the folder of the Session')
    const folder = await real(dirname(named))
    if (folder === undefined) refuse('there is no such file')
    if (!isInside(folder)) refuse('its path leaves the folder of the Session')
    const file = join(folder, basename(named))
    const seen = await api.lstat(file).catch(() => undefined)
    if (seen === undefined) refuse('there is no such file')
    if (seen.isSymbolicLink()) refuse('it is a link; give the path of the file itself')
    if (!seen.isFile()) refuse('it is no regular file')
    if (seen.size > FIXED_LIMITS.imageBytes) refuse(`it has ${seen.size} bytes and an image can have ${FIXED_LIMITS.imageBytes}`)
    const isSame = (stats) => stats.dev === seen.dev && stats.ino === seen.ino && stats.size === seen.size
    const data = await readRegular(file, FIXED_LIMITS.imageBytes, async (stats) => isSame(stats) && await real(file) === file && isSame(await api.lstat(file))).catch(() => undefined)
    if (data?.length !== seen.size) refuse('it cannot be read, or it changed meanwhile')
    return data
  }

  /**
   * The state of one artifact.
   * @returns {Promise<{state: 'ok', meta: object, metaBytes: number}|{state: 'damaged'|'newer'}|undefined>}
   *   undefined when there is none; `metaBytes` is the size of the file `meta.json`.
   */
  async function readArtifact(root, id) {
    const folder = join(root, id)
    let data
    try {
      if (await isFolder(folder)) data = await readRegular(join(folder, META), MAX_META_BYTES)
    } catch {
      data = undefined
    }
    if (data !== undefined) {
      const parsed = parseMeta(data.toString('utf8'), id)
      return parsed.state === 'ok' ? { ...parsed, metaBytes: data.length } : parsed
    }
    // Nothing to read: deleted meanwhile, or a folder (or link) without a usable file.
    return await ifPresent(api.lstat(folder)) === undefined ? undefined : { state: 'damaged' }
  }

  /**
   * All artifacts. Names that are no ids are skipped (ST-12).
   * @param {(id: string, artifact: object) => any} pick - gives what to keep of each, or
   *   undefined; a thousand whole `meta.json` can be too much for the memory.
   */
  async function readAll(root, pick) {
    const ids = (await api.readdir(root)).filter(isArtifactId)
    const found = await mapSome(ids, async (id) => {
      const artifact = await readArtifact(root, id)
      return artifact === undefined ? undefined : pick(id, artifact)
    })
    return found.filter((item) => item !== undefined)
  }

  /** The bytes of all files below a path. Links count as they are and are not followed. */
  async function treeBytes(path) {
    const stats = await api.lstat(path).catch(() => undefined)
    if (stats === undefined) return 0
    if (!stats.isDirectory()) return stats.size
    let sum = 0
    for (const name of await api.readdir(path).catch(() => [])) sum += await treeBytes(join(path, name))
    return sum
  }

  /** What an artifact takes in the store (ST-11). */
  async function bytesOf(root, id, { state, meta, metaBytes }) {
    return state === 'ok' ? artifactBytes(meta) + metaBytes : treeBytes(join(root, id))
  }

  /**
   * One file of a version, checked against `meta.json`.
   * @param {{bytes: number, sha256: string}} expected
   * @param {string} [image] - `<name>.<type>`; the page without it.
   * @returns {Promise<Buffer>} or the refusal `damaged`, or `not-found` when the
   *   artifact was deleted meanwhile.
   */
  async function readVersionFile(root, id, n, expected, image) {
    const folders = [join(root, id), join(root, id, 'v'), join(root, id, 'v', String(n))]
    if (image !== undefined) folders.push(join(folders[2], IMAGES))
    let data
    try {
      const areFolders = await mapSome(folders, isFolder)
      if (areFolders.every(Boolean)) data = await readRegular(join(folders.at(-1), image ?? PAGE), expected.bytes)
    } catch {
      data = undefined
    }
    if (data !== undefined && data.length === expected.bytes && sha256(data) === expected.sha256) return data
    throw new Refusal(await ifPresent(api.lstat(folders[0])) === undefined ? 'not-found' : 'damaged', { version: n })
  }

  // ---- writing ----

  async function writeNew(path, data) {
    const handle = await api.open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try {
      await handle.writeFile(data)
      await handle.sync()
    } finally {
      await handle.close()
    }
  }

  /** Make the names in a folder last. Some file systems cannot flush a folder. */
  async function syncFolder(path) {
    const handle = await api.open(path, constants.O_RDONLY)
    try {
      await handle.sync()
    } catch (error) {
      if (!['EINVAL', 'ENOTSUP', 'EPERM', 'EISDIR', 'EBADF'].includes(error?.code)) throw error
    } finally {
      await handle.close()
    }
  }

  /** After the commit point a failed flush changes nothing that the caller can use. */
  const syncCommitted = (path) => syncFolder(path).catch(() => {})
  const removeTree = (path) => api.rm(path, { recursive: true, force: true })
  const tryRemove = (path) => removeTree(path).catch(() => {})

  /** Write page and images into a new folder and flush them. */
  async function writeVersion(folder, { page, images }) {
    await api.mkdir(folder, { mode: 0o700 })
    await writeNew(join(folder, PAGE), page)
    if (images.length > 0) {
      await api.mkdir(join(folder, IMAGES), { mode: 0o700 })
      for (const { file, data } of images) await writeNew(join(folder, IMAGES, file), data)
      await syncFolder(join(folder, IMAGES))
    }
    await syncFolder(folder)
  }

  /**
   * ST-6, `create`: build everything in a folder that is no artifact, then rename it.
   * `assertGoOn` runs right before the commit and throws to stop it.
   */
  async function commitArtifact(root, meta, content, assertGoOn) {
    const temp = join(root, `.new-${randomEnd()}`)
    try {
      await api.mkdir(temp, { mode: 0o700 })
      await api.mkdir(join(temp, 'v'), { mode: 0o700 })
      await writeVersion(join(temp, 'v', '1'), content)
      await syncFolder(join(temp, 'v'))
      await writeNew(join(temp, META), formatMeta(meta))
      await syncFolder(temp)
      await assertGoOn()
      await api.rename(temp, join(root, meta.id))
    } catch (error) {
      await tryRemove(temp)
      throw error
    }
    await syncCommitted(root)
  }

  /** ST-6: replace `meta.json`. The rename is the commit point. */
  async function commitMeta(root, meta, assertGoOn) {
    const folder = join(root, meta.id)
    const temp = join(folder, `.meta-${randomEnd()}`)
    try {
      await writeNew(temp, formatMeta(meta))
      await assertGoOn()
      await api.rename(temp, join(folder, META))
    } catch (error) {
      await tryRemove(temp)
      throw error
    }
    await syncCommitted(folder)
  }

  /**
   * ST-6, `update` and `restore`: the version first, then `meta.json`. When the second
   * part fails, the version folder stays for the next cleanup, which holds the lock.
   */
  async function commitVersion(root, meta, content, assertGoOn) {
    const folder = join(root, meta.id)
    const versions = join(folder, 'v')
    if (!await isFolder(versions)) throw new Refusal('damaged')
    const temp = join(folder, `.new-${randomEnd()}`)
    try {
      await writeVersion(temp, content)
      await assertGoOn()
      await api.rename(temp, join(versions, String(meta.versions.length)))
    } catch (error) {
      await tryRemove(temp)
      throw error
    }
    await syncFolder(versions)
    await commitMeta(root, meta, assertGoOn)
  }

  /** ST-14: after the rename the artifact is gone; what is left of it a cleanup removes. */
  async function discard(root, id, assertGoOn) {
    const trash = join(root, `.trash-${id}-${randomEnd()}`)
    await assertGoOn()
    await api.rename(join(root, id), trash)
    await syncCommitted(root)
    await tryRemove(trash)
  }

  // ---- lock ----

  /** True when `lock` holds this token. */
  async function holds(root, token) {
    const text = await readRegular(join(root, LOCK), 256).catch(() => undefined)
    return text?.toString('utf8') === token
  }

  /** Make the lock file, or answer false when there is one. */
  async function tryLock(root, token) {
    let handle
    try {
      handle = await api.open(join(root, LOCK), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    } catch (error) {
      if (error?.code === 'EEXIST') return false
      throw error
    }
    try {
      await handle.writeFile(token)
    } catch (error) {
      await tryRemove(join(root, LOCK))
      throw error
    } finally {
      await handle.close()
    }
    return true
  }

  /**
   * Take away a lock that its owner left. It is moved first and looked at again: when
   * another process was faster, the moved file is its new lock and goes back.
   * @returns {Promise<boolean>} false when the lock is not old.
   */
  async function removeStaleLock(root) {
    const path = join(root, LOCK)
    const seen = await ifPresent(api.lstat(path))
    if (seen === undefined) return true
    // A time far in the future is as wrong as one long past: the clock was changed.
    if (Math.abs(Date.now() - seen.mtimeMs) <= STALE_LOCK_MS) return false
    const aside = join(root, `.lock-${randomEnd()}`)
    await ifPresent(api.rename(path, aside))
    const moved = await ifPresent(api.lstat(aside))
    // A new file can have the same inode number, so the time counts too.
    if (moved !== undefined && (moved.ino !== seen.ino || moved.mtimeMs !== seen.mtimeMs)) await api.link(aside, path).catch(() => {})
    await tryRemove(aside)
    return true
  }

  /**
   * Run `work` with the write lock (ST-8).
   * @param {string} root
   * @param {(assertHeld: () => Promise<void>) => Promise<any>} work - `assertHeld`
   *   throws `store-busy` when the lock was lost.
   * @param {{signal?: AbortSignal, waitMs?: number}} [options]
   */
  async function withLock(root, work, { signal, waitMs = lockWaitMs } = {}) {
    const token = randomBytes(16).toString('hex')
    const end = performance.now() + waitMs
    while (!await tryLock(root, token)) {
      if (await removeStaleLock(root)) continue
      if (signal?.aborted) throw new Refusal('cancelled')
      if (performance.now() >= end) throw new Refusal('store-busy')
      // Uneven steps, so that two waiting processes do not stay in step.
      await sleep(LOCK_POLL_MS * (0.5 + Math.random()))
    }
    const assertHeld = async () => { if (!await holds(root, token)) throw new Refusal('store-busy') }
    try {
      return await work(assertHeld)
    } finally {
      if (await holds(root, token)) await api.unlink(join(root, LOCK)).catch(() => {})
    }
  }

  // ---- cleanup ----

  const namesIn = (folder) => api.readdir(folder).catch(() => [])

  /**
   * Remove a temporary name. It is renamed first: a late writer then finds all of it or
   * nothing, and can never commit a folder that is half removed.
   */
  async function removeLeft(folder, name, assertHeld) {
    await assertHeld()
    const aside = join(folder, `.new-${randomEnd()}`)
    await api.rename(join(folder, name), aside).then(() => removeTree(aside)).catch(() => {})
  }

  /**
   * Decide about version folder `n` that was taken out of `v/`: remove it, or put it
   * back when `meta.json` lists it or the lock is no longer ours.
   */
  async function settleTaken(root, id, name, assertHeld) {
    const taken = join(root, id, name)
    const n = Number(TAKEN_VERSION_RE.exec(name)[1])
    const place = join(root, id, 'v', String(n))
    const lost = await assertHeld().then(() => undefined, (error) => error)
    const now = await readArtifact(root, id)
    if (lost === undefined && now?.state === 'ok' && now.meta.versions.length < n) return tryRemove(taken)
    // This fails when a folder with files is there; then that one counts.
    await api.rename(taken, place).catch(() => {})
    if (lost !== undefined) throw lost
    if (await isFolder(place)) await tryRemove(taken)
  }

  /** Clean one artifact and give its state after that, or undefined when it is gone. */
  async function cleanArtifact(root, id, assertHeld) {
    const folder = join(root, id)
    // The names come before `meta.json`. A late writer that is not seen here has either
    // committed, and `meta.json` shows it, or it will find that its lock is gone.
    const names = await isFolder(folder) ? await namesIn(folder) : []
    const temps = names.filter((name) => TEMP_IN_ARTIFACT_RE.test(name))
    const artifact = await readArtifact(root, id)
    if (artifact?.state !== 'ok') return artifact
    for (const name of temps) await removeLeft(folder, name, assertHeld)
    const now = temps.length === 0 ? artifact : await readArtifact(root, id)
    const versions = join(folder, 'v')
    if (now?.state !== 'ok' || !await isFolder(versions)) return now
    for (const name of names) if (TAKEN_VERSION_RE.test(name)) await settleTaken(root, id, name, assertHeld)
    for (const name of await namesIn(versions)) {
      if (!VERSION_FOLDER_RE.test(name) || Number(name) <= now.meta.versions.length) continue
      const aside = `.old-${name}-${randomEnd()}`
      await assertHeld()
      // What cannot be moved stays. A version folder that nobody lists does no harm.
      if (await api.rename(join(versions, name), join(folder, aside)).then(() => true, () => false)) await settleTaken(root, id, aside, assertHeld)
    }
    return now
  }

  /**
   * Remove what stopped writes left (ST-7, ST-14). Only under the lock, and never
   * inside an artifact that is damaged or of a newer format. What cannot be removed
   * stays for the next time.
   *
   * A process can be suspended between any two steps and lose its lock meanwhile, and no
   * file system call says "only if the lock is still mine". So:
   * - a late writer: its temporary names go first and `meta.json` is read after that. It
   *   has then committed, and its version counts, or it can commit no more;
   * - a late cleanup: it never removes a version folder in place. It takes it out of
   *   `v/`, looks at the lock and at `meta.json` again, and removes it or puts it back.
   *
   * One window is left. If this process is suspended right before it takes version `n`
   * out, and another one writes a real version `n` in that time, readers find version `n`
   * damaged from the move until it is put back. If this process ends in between, the next
   * cleanup puts it back. The version is not lost,
   * unless two cleanups are late at once while a third process writes: accepted.
   * @returns {Promise<Map<string, number>>} the bytes that each artifact takes after that.
   */
  async function cleanUp(root, assertHeld) {
    for (const name of await api.readdir(root)) if (TEMP_IN_STORE_RE.test(name)) await removeLeft(root, name, assertHeld)
    // Read again: a late writer can have committed a new artifact until now.
    const ids = (await api.readdir(root)).filter(isArtifactId)
    const sizes = await mapSome(ids, async (id) => {
      const artifact = await cleanArtifact(root, id, assertHeld)
      return artifact === undefined ? undefined : [id, await bytesOf(root, id, artifact)]
    })
    return new Map(sizes.filter((entry) => entry !== undefined))
  }

  return { openRoot, realFolder, readWorkspaceImage, readArtifact, readAll, bytesOf, readVersionFile, commitArtifact, commitVersion, commitMeta, discard, withLock, cleanUp }
}
