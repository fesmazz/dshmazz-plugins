/**
 * store-fs.js — the single read seam (transcript-reader.md 1, INV-2/INV-3).
 *
 * The only module under `src/` that imports `node:fs` for reading (the second
 * importer, `ledger-fs.js`, serves the continuation ledger alone).
 * It is read-only and rooted: fixed roots `store` and `userClaude`, a `project`
 * root registered only after its working directory was mapped and allowed, and
 * a stat/realpath-only `candidate` handle. Every call takes a root and a
 * relative segment array, never a path; the platform is reached through the
 * injectable default `fs` object (never destructured named imports) so a test
 * spy or the permission-model run of WP-46 sees every call.
 *
 * Hard limits honored here: no write, no directory creation, no path escaping
 * a root, no credential-named segment, and an `open` that passes only
 * `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` after refusing a symbolic link, FIFO,
 * socket, device, directory, hard-linked file and world-writable file.
 */

import fs from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import {
  isCredentialName, isValidFolderKey, isValidId, isValidName, isUserClaudeAllowed, isUserClaudeListable,
} from './paths.js'
import { err, isErr, ok } from './result.js'
import { registerCodes } from './codes.js'

registerCodes('reader', {
  'bad-ref': 'error',
  'denied': 'error',
  'not-found': 'error',
  'io-error': 'error',
  'changed-during-read': 'error',
  'foreign-owner': 'warning',
  'group-writable': 'warning',
})

const IMPORT_EXTENSIONS = ['.md', '.markdown', '.txt']
const MAX_PROJECT_HANDLES = 64

/** True when `target` equals `base` or lies under it (POSIX, case-sensitive). */
function isInside(base, target) {
  const rel = relative(base, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** True when `name` is a `*.md` file whose base is a valid segment name. */
function isMdFile(name) {
  return typeof name === 'string' && name.endsWith('.md') && isValidName(name.slice(0, -3))
}

/** True when `name` is a project `@import` target (allowed extension). */
function isImportFile(name) {
  if (typeof name !== 'string') return false
  return IMPORT_EXTENSIONS.some((ext) => name.endsWith(ext) && isValidName(name.slice(0, -ext.length)))
}

/** Map a caught filesystem error to a fixed code, discarding the message. */
function mapFsError(error) {
  if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return err('not-found', 'path not found')
  if (error && error.code === 'ELOOP') return err('denied', 'not allowed')
  return err('io-error', 'filesystem error')
}

/**
 * The store-root allowlist (transcript-reader.md 1, roots table). Credential
 * patterns apply to the names below the folder key only, because a folder key
 * is a working-directory-derived name (`token-service` is legitimate).
 */
function isStoreAllowed(segments, toolResults) {
  if (!Array.isArray(segments)) return false
  const n = segments.length
  if (n === 0) return true // the store root itself (readdir/stat only)
  if (n === 1) return isValidFolderKey(segments[0]) // a folder (listing)
  for (const segment of segments.slice(1)) {
    if (isCredentialName(segment)) return false
  }
  const folderKey = segments[0]
  if (!isValidFolderKey(folderKey)) return false
  if (n === 2) {
    const file = segments[1]
    return file.endsWith('.jsonl') && isValidId(file.slice(0, -'.jsonl'.length))
  }
  if (n === 3) {
    const id = segments[1]
    const name = segments[2]
    if (!isValidId(id)) return false
    return name === 'custom-title.json' || name === 'subagents'
  }
  if (n === 4) {
    const id = segments[1]
    const dir = segments[2]
    const file = segments[3]
    if (!isValidId(id) || dir !== 'tool-results' || !toolResults) return false
    return file.endsWith('.txt') && isValidName(file.slice(0, -'.txt'.length))
  }
  return false
}

/**
 * The project-root allowlist: the exact instruction and settings names of
 * instructions-and-settings 1 and 5 plus `@import` targets, inside the floor
 * subtree. C3 (WP-22) applies the finer gate (`.git`/`.ssh`/`.aws`/`.kube`
 * segments, NUL, size) on top of this seam.
 */
function isProjectAllowed(segments) {
  if (!Array.isArray(segments) || segments.length === 0) return false
  // Credential-named segments are refused; the settings files are exempt
  // because they hold permissions, not credentials (reader spec 1).
  for (const segment of segments) {
    if (segment === 'settings.json' || segment === 'settings.local.json') continue
    if (isCredentialName(segment)) return false
  }
  // Intermediate segments are directory names: hidden names refused except `.claude`.
  for (const segment of segments.slice(0, -1)) {
    if (segment === '.claude') continue
    if (segment.startsWith('.')) return false
    if (!isValidName(segment)) return false
  }
  const last = segments[segments.length - 1]
  if (segments.length === 1 && (last === 'CLAUDE.md' || last === 'AGENTS.md')) return true
  if (segments.length === 2 && segments[0] === 'agents' && isMdFile(last)) return true
  if (segments.length === 3 && segments[0] === 'skills' && isValidName(segments[1]) && last === 'SKILL.md') return true
  if (segments.length === 2 && segments[0] === '.claude' && (last === 'settings.json' || last === 'settings.local.json')) return true
  return isImportFile(last)
}

/** The project directories whose entry names may be listed (instructions-and-settings 3 and 6). */
function isProjectListable(segments) {
  return Array.isArray(segments) && segments.length === 2 && segments[0] === '.claude'
    && ['rules', 'agents', 'skills'].includes(segments[1])
}

/** True when a listed directory may really be at `segments`: its own place or a plain folder of the project. */
function isProjectListingTarget(segments) {
  return isProjectListable(segments)
    || segments.every((segment) => !isCredentialName(segment) && !segment.startsWith('.'))
}

/**
 * Build the read seam. `store` and `userClaude` are absolute root directories;
 * `toolResults` mirrors `reader.readSidecars` (default false). `fs` is the
 * injectable platform object (defaults to `node:fs`).
 */
export function createSeam({ store, userClaude, toolResults = false, fs: backend = fs } = {}) {
  if (typeof store !== 'string' || !isAbsolute(store) || typeof userClaude !== 'string' || !isAbsolute(userClaude)) {
    throw new TypeError('createSeam: store and userClaude must be absolute paths')
  }
  const constants = backend.constants ?? {}
  const READ_FLAGS = (constants.O_RDONLY ?? 0) | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  const promises = backend.promises ?? backend

  // Descriptor operations go through the callback forms of the platform object
  // (`fs.open`/`read`/`fstat`/`close` take a numeric fd), while path operations
  // use the promise forms. Both are reached through the injectable `backend`.
  const openFd = (path, flags) => new Promise((resolve, reject) => {
    backend.open(path, flags, (error, fd) => (error ? reject(error) : resolve(fd)))
  })
  const readFd = (fd, buffer, offset, length, position) => new Promise((resolve, reject) => {
    backend.read(fd, buffer, offset, length, position, (error, bytesRead, buf) => (error ? reject(error) : resolve({ bytesRead, buffer: buf })))
  })
  const closeFd = (fd) => new Promise((resolve, reject) => {
    backend.close(fd, (error) => (error ? reject(error) : resolve()))
  })
  const fstatFd = (fd) => new Promise((resolve, reject) => {
    backend.fstat(fd, (error, stats) => (error ? reject(error) : resolve(stats)))
  })

  // Real path of a fixed root, resolved once per seam instance.
  const realRoots = new Map()
  const realRoot = (root) => {
    const raw = root === 'store' ? store : userClaude
    if (!realRoots.has(root)) realRoots.set(root, promises.realpath(raw))
    return realRoots.get(root)
  }

  // Home directory for the always-refused registration checks (process.env, not
  // node:os, so the seam imports no built-in beyond node:fs/node:path).
  let homeReal
  async function getHomeReal() {
    const raw = process.env.HOME || process.env.USERPROFILE
    if (!raw) return null
    if (homeReal === undefined) {
      try { homeReal = await promises.realpath(raw) } catch { homeReal = raw }
    }
    return homeReal
  }

  // Project roots, keyed by real path, idempotent, oldest dropped at the cap.
  const projects = new Map() // realProjectRoot -> handle
  const projectOrder = [] // least-recently-used order

  function isProjectHandle(root) {
    return root !== null && typeof root === 'object' && root.__projectRoot === true
  }

  /** Validate a relative segment array: no traversal, absolute, NUL or separator. */
  function checkSegments(segments) {
    if (!Array.isArray(segments)) return err('bad-ref', 'bad reference')
    for (const segment of segments) {
      if (typeof segment !== 'string' || segment.length === 0) return err('bad-ref', 'bad reference')
      if (segment === '.' || segment === '..') return err('bad-ref', 'bad reference')
      if (segment.includes('/') || segment.includes('\\') || segment.includes('\0')) return err('bad-ref', 'bad reference')
    }
    return ok(segments)
  }

  /**
   * Allowlist for a root and segment array; returns ok/denied. `listing` asks
   * for the directory shapes of `readdir`; `topLevelMd` is the opt-in of `open`.
   */
  function checkAllowlist(root, segments, { listing = false, topLevelMd = false }) {
    const answer = (allowed) => (allowed ? ok(true) : err('denied', 'not allowed'))
    if (root === 'store') return answer(isStoreAllowed(segments, toolResults))
    if (root === 'userClaude') return answer(listing ? isUserClaudeListable(segments) : isUserClaudeAllowed(segments, { topLevelMd }))
    if (isProjectHandle(root)) return answer(listing ? isProjectListable(segments) : isProjectAllowed(segments))
    return err('bad-ref', 'bad reference')
  }

  /**
   * Listings and the top-level opt-in are checked on the real path too, so a
   * link inside the root cannot turn them on another directory or file.
   */
  function isRealPlaceAllowed(root, base, resolved, access) {
    if (root === 'store' || !(access.listing || access.topLevelMd)) return true
    if (!isInside(base, resolved)) return !access.listing
    const segments = relative(base, resolved).split('/').filter(Boolean)
    if (root === 'userClaude') return checkAllowlist(root, segments, access).ok
    return !access.listing || isProjectListingTarget(segments)
  }

  /**
   * Resolve a root and segment array to its real path, enforcing the allowlist
   * and containment. Returns `{ resolved, bound }` on success.
   */
  async function resolvePath(root, segments, access = {}) {
    const checked = checkSegments(segments)
    if (isErr(checked)) return checked
    const allowed = checkAllowlist(root, checked.value, access)
    if (isErr(allowed)) return allowed

    let base
    let bound
    if (isProjectHandle(root)) {
      base = root.projectRoot
      bound = root.floor // reads may address ancestors up to the floor
    } else if (root === 'store' || root === 'userClaude') {
      try {
        base = await realRoot(root)
      } catch (error) {
        return mapFsError(error)
      }
      bound = base
    } else {
      return err('bad-ref', 'bad reference')
    }

    const full = join(base, ...checked.value)
    let resolved
    try {
      resolved = await promises.realpath(full)
    } catch (error) {
      return mapFsError(error)
    }
    if (!isInside(bound, resolved)) return err('denied', 'not allowed')
    if (!isRealPlaceAllowed(root, base, resolved, access)) return err('denied', 'not allowed')
    return ok({ resolved, bound })
  }

  /**
   * Open one file. `topLevelMd` is the explicit opt-in for a top-level
   * `<name>.md` of the user Claude folder; only the import path of the
   * instruction loader sets it (transcript-reader.md 1, roots table).
   */
  async function open(root, segments, { topLevelMd = false } = {}) {
    const target = await resolvePath(root, segments, { topLevelMd: topLevelMd === true })
    if (isErr(target)) return target
    const { resolved, bound } = target.value

    // lstat first: refuse a symbolic link, FIFO, socket, device, directory and
    // a hard-linked file, and a world-writable file, before any open.
    let entry
    try {
      entry = await promises.lstat(resolved)
    } catch (error) {
      return mapFsError(error)
    }
    if (entry.isSymbolicLink() || entry.isFIFO() || entry.isSocket() || entry.isCharacterDevice() || entry.isBlockDevice() || entry.isDirectory()) {
      return err('denied', 'not allowed')
    }
    if (typeof entry.nlink === 'number' && entry.nlink > 1) return err('denied', 'not allowed')
    if ((entry.mode & 0o002) !== 0) return err('denied', 'not allowed') // world-writable

    let fd
    try {
      fd = await openFd(resolved, READ_FLAGS)
    } catch (error) {
      return mapFsError(error)
    }

    let opened
    try {
      opened = await fstatFd(fd)
    } catch (error) {
      await closeFd(fd).catch(() => {})
      return mapFsError(error)
    }
    if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) {
      await closeFd(fd).catch(() => {})
      return err('changed-during-read', 'file changed during read')
    }

    // Re-resolve and re-check containment to catch a swap between lstat and open.
    let rechecked
    try {
      rechecked = await promises.realpath(resolved)
    } catch (error) {
      await closeFd(fd).catch(() => {})
      return mapFsError(error)
    }
    if (!isInside(bound, rechecked)) {
      await closeFd(fd).catch(() => {})
      return err('denied', 'not allowed')
    }

    const warnings = []
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
    if (uid !== undefined && opened.uid !== uid) warnings.push('foreign-owner')
    if ((opened.mode & 0o020) !== 0) warnings.push('group-writable')

    return ok({ fd, stat: opened, warnings })
  }

  async function read(fd, buffer, offset, length, position) {
    try {
      return ok(await readFd(fd, buffer, offset, length, position))
    } catch (error) {
      return mapFsError(error)
    }
  }

  async function close(fd) {
    try {
      await closeFd(fd)
      return ok(null)
    } catch (error) {
      return mapFsError(error)
    }
  }

  async function stat(root, segments) {
    const target = await resolvePath(root, segments)
    if (isErr(target)) return target
    try {
      return ok(await promises.stat(target.value.resolved))
    } catch (error) {
      return mapFsError(error)
    }
  }

  async function lstat(root, segments) {
    const target = await resolvePath(root, segments)
    if (isErr(target)) return target
    try {
      return ok(await promises.lstat(target.value.resolved))
    } catch (error) {
      return mapFsError(error)
    }
  }

  async function fstat(fd) {
    try {
      return ok(await fstatFd(fd))
    } catch (error) {
      return mapFsError(error)
    }
  }

  /** Entry names of a store folder or of one of the fixed `rules`, `agents` and `skills` folders. */
  async function readdir(root, segments) {
    const target = await resolvePath(root, segments, { listing: true })
    if (isErr(target)) return target
    try {
      return ok(await promises.readdir(target.value.resolved))
    } catch (error) {
      return mapFsError(error)
    }
  }

  async function realpath(root, segments) {
    const target = await resolvePath(root, segments)
    if (isErr(target)) return target
    return ok(target.value.resolved)
  }

  async function registerProject({ projectRoot, floor } = {}) {
    if (typeof projectRoot !== 'string' || !isAbsolute(projectRoot) || typeof floor !== 'string' || !isAbsolute(floor)) {
      return err('bad-ref', 'bad reference')
    }
    let realProject
    let realFloor
    try {
      realProject = await promises.realpath(projectRoot)
      realFloor = await promises.realpath(floor)
    } catch (error) {
      return mapFsError(error)
    }
    if (!isInside(realFloor, realProject)) return err('denied', 'not allowed')
    if (await isAlwaysRefused(realProject)) return err('denied', 'not allowed')

    if (projects.has(realProject)) {
      // Touch the handle so it is treated as recently used.
      const index = projectOrder.indexOf(realProject)
      if (index !== -1) projectOrder.splice(index, 1)
      projectOrder.push(realProject)
      return ok(projects.get(realProject))
    }

    const handle = Object.freeze({ __projectRoot: true, projectRoot: realProject, floor: realFloor })
    projects.set(realProject, handle)
    projectOrder.push(realProject)
    if (projectOrder.length > MAX_PROJECT_HANDLES) {
      const dropped = projectOrder.shift()
      projects.delete(dropped)
    }
    return ok(handle)
  }

  /**
   * True when `path` lies in a fixed root. A root that does not exist contains
   * nothing, and it is looked up again the next time, because it can appear later.
   * One that exists and cannot be resolved could contain the path.
   */
  async function isInFixedRoot(root, path) {
    try {
      return isInside(await realRoot(root), path)
    } catch (error) {
      realRoots.delete(root)
      return mapFsError(error).code !== 'not-found'
    }
  }

  async function isAlwaysRefused(realProject) {
    if (dirname(realProject) === realProject) return true // the filesystem root
    const home = await getHomeReal()
    if (home !== null && realProject === home) return true // the home directory itself
    const found = await Promise.all(['store', 'userClaude'].map((root) => isInFixedRoot(root, realProject)))
    return found.includes(true)
  }

  const candidate = {
    async stat(absPath) {
      try { return ok(await promises.stat(absPath)) } catch (error) { return mapFsError(error) }
    },
    async lstat(absPath) {
      try { return ok(await promises.lstat(absPath)) } catch (error) { return mapFsError(error) }
    },
    async realpath(absPath) {
      try { return ok(await promises.realpath(absPath)) } catch (error) { return mapFsError(error) }
    },
  }

  return Object.freeze({
    open, read, close, stat, lstat, fstat, readdir, realpath, registerProject, candidate,
  })
}
