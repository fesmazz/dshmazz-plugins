/**
 * The store: artifacts and their versions (store-and-tool.md, section 4). It holds the
 * rules; `store-fs.js` does all file work. It knows no tool and no route.
 *
 * Every function answers `{ok: true, ...}` or `{ok: false, code, message}` and never
 * throws. An id or a version is checked before it becomes part of a path.
 */

import { randomBytes, randomInt } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { failure } from './codes.js'
import {
  artifactBytes, FORMAT, formatMeta, IMAGE_TYPES, imageTypeOf, isArtifactId, isImageName, isLibraryList, isSameContent, isSessionId, isNewTitle, isStorableText, isWorkspace, KINDS, versionBytes,
} from './model.js'
import { ok } from './result.js'
import { createStoreFiles, Refusal, sha256 } from './store-fs.js'

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'

/** ST-2: 10 random bytes are 80 bits, which are 16 characters of 5 bits. */
function newId() {
  let bits = BigInt(`0x${randomBytes(10).toString('hex')}`)
  let id = ''
  for (let i = 0; i < 16; i++) {
    id += ID_ALPHABET[Number(bits & 31n)]
    bits >>= 5n
  }
  return id
}

/** The DSH data folder by DSH's own rule: `$DSH_HOME` unless it is blank, else `~/.dsh`. */
export function dataRootOf(env = process.env, home = undefined) {
  const configured = env.DSH_HOME
  // Asked for only when it is needed: a user without a home folder makes `homedir` throw.
  const inHome = (path) => join(home ?? homedir(), path)
  if (typeof configured !== 'string' || configured.trim() === '') return inHome('.dsh')
  if (configured === '~') return inHome('')
  return configured.startsWith('~/') ? inHome(configured.slice(2)) : configured
}

// ---- input ----

const badInput = (field, expected) => new Refusal('bad-input', { field, expected })

function assertField(isValid, field, expected) {
  if (!isValid) throw badInput(field, expected)
}

function assertInput(input) {
  assertField(input !== null && typeof input === 'object', 'input', 'an object')
}

/** A text that is no id names nothing that exists; anything else is a mistake. */
function assertId(id) {
  assertField(typeof id === 'string', 'id', 'the id of an artifact')
  if (!isArtifactId(id)) throw new Refusal('not-found')
}

const TITLE_RULE = 'one line of 1 to 120 characters without hidden ones, such as U+200D, which joins some emoji'
const TEXT_RULE = 'text without a NUL character and without broken characters'

/** What a caller gives for a version, checked and with sizes and hashes. */
function readContent({ html, libraries, assets }) {
  assertField(html === undefined || isStorableText(html), 'html', TEXT_RULE)
  assertField(libraries === undefined || isLibraryList(libraries), 'libraries', 'a list of names and versions')
  assertField(assets === undefined || Array.isArray(assets), 'assets', 'a list of images')
  const images = (assets ?? []).map((image) => {
    assertField(isImageName(image?.name) && IMAGE_TYPES.includes(image.type) && image.data instanceof Uint8Array, 'assets', 'a list of images with name, type and data')
    // A copy: the caller can change its bytes while the call waits for the lock.
    const data = Buffer.from(image.data)
    return { name: image.name, type: image.type, bytes: data.length, sha256: sha256(data), data }
  })
  assertField(new Set(images.map(({ name }) => name)).size === images.length, 'assets', 'a list in which each name is used once')
  return { page: html === undefined ? undefined : Buffer.from(html, 'utf8'), libraries: libraries?.map(({ name, version }) => ({ name, version })), images }
}

const entryOf = ({ name, type, bytes, sha256: hash }) => ({ name, type, bytes, sha256: hash })
const fileOf = ({ name, type }) => `${name}.${type}`

// ---- store ----

/**
 * @param {object} options
 * @param {string} options.dataRoot - of `dataRootOf`.
 * @param {object} options.limits - of `storeLimits` in `config.js`.
 * @param {() => number} [options.now]
 * @param {object} [options.backend] - replaces `node:fs` in tests.
 * @param {number} [options.lockWaitMs]
 */
export function createStore({ dataRoot, limits, now = Date.now, backend, lockWaitMs }) {
  const files = createStoreFiles({ dataRoot, backend, lockWaitMs })
  /** ST-18: counts for this start of DSH, from a random value. */
  let changes = randomInt(2 ** 40)

  /** Turn what `work` throws into an answer. Other errors than refusals come from the disk. */
  async function answer(work, otherwise) {
    try {
      return ok(await work())
    } catch (error) {
      return error instanceof Refusal ? failure(error.code, error.details) : failure(otherwise)
    }
  }
  const write = (work) => answer(work, 'write-failed')
  const look = (work) => answer(work, 'damaged')

  /**
   * Run a change: take the lock, clean up, then `work` with the bytes of each artifact.
   * No other writer can commit after the cleanup, so what `work` reads then is the latest.
   * `assertGoOn` is for the moment before a commit: the lock is still ours and the
   * caller has not stopped the call.
   */
  async function change(root, signal, work) {
    return files.withLock(root, async (assertHeld) => {
      const sizes = await files.cleanUp(root, assertHeld)
      const assertGoOn = async () => {
        await assertHeld()
        if (signal?.aborted) throw new Refusal('cancelled')
      }
      return work(sizes, assertGoOn)
    }, { signal })
  }

  /** The `meta.json` of an artifact that can be used, or the reason why it cannot. */
  function usable(artifact) {
    if (artifact === undefined) throw new Refusal('not-found')
    if (artifact.state === 'newer') throw new Refusal('newer-format')
    if (artifact.state === 'damaged') throw new Refusal('damaged')
    return artifact.meta
  }

  async function existingRoot() {
    const root = await files.openRoot()
    if (root === undefined) throw new Refusal('not-found')
    return root
  }

  /** ST-10, ST-11: refuse a change after which `meta` is the state, if it would not fit. */
  function assertRoom(sizes, meta) {
    const before = sizes.get(meta.id) ?? 0
    const after = artifactBytes(meta) + Buffer.byteLength(formatMeta(meta))
    let used = after - before
    for (const bytes of sizes.values()) used += bytes
    if (after > before && used > limits.storeBytes) throw new Refusal('store-full', { what: `at most ${limits.storeBytes} bytes` })
  }

  function assertVersionSize(version) {
    if (version.assets.length > limits.images) throw new Refusal('asset-refused', { name: version.assets[limits.images].name, why: `a version can hold ${limits.images} images` })
    const size = versionBytes(version)
    if (size > limits.versionBytes) throw new Refusal('too-large', { size, limit: limits.versionBytes })
  }

  const describe = (meta) => {
    const latest = meta.versions.at(-1)
    return { id: meta.id, kind: meta.kind, title: meta.title, version: latest.n, bytes: versionBytes(latest) }
  }

  /** What a write answers: also the libraries and images, because an update keeps those of its base. */
  const describeWritten = (meta) => {
    const { libraries, assets } = meta.versions.at(-1)
    return { ...describe(meta), libraries, assets: assets.map(({ name, type, bytes }) => ({ name, type, bytes })) }
  }

  /** The bytes of an image that a version already has. */
  const loadImage = async (root, id, n, image) => ({ file: fileOf(image), data: await files.readVersionFile(root, id, n, image, fileOf(image)) })
  const loadPage = (root, id, { n, bytes, sha256: hash }) => files.readVersionFile(root, id, n, { bytes, sha256: hash })

  /** True when the page and all images of a version are on the disk as `meta.json` says. */
  async function isIntact(root, id, version) {
    try {
      await loadPage(root, id, version)
      for (const image of version.assets) await loadImage(root, id, version.n, image)
      return true
    } catch (error) {
      if (error instanceof Refusal && error.code === 'damaged') return false
      throw error
    }
  }

  /**
   * Add `next` as the latest version of `meta`, unless it equals the latest one (ST-16)
   * and that one is whole. Without `next` only the title changes.
   * `load` gives the bytes of the page and the images and runs only when they are needed.
   */
  async function addVersion(root, sizes, meta, { next, title = meta.title, load }, assertGoOn) {
    const latest = meta.versions.at(-1)
    const isNew = next !== undefined && !(isSameContent(next, latest) && await isIntact(root, meta.id, latest))
    if (!isNew && title === meta.title) return { ...describeWritten(meta), unchanged: true }
    const time = new Date(now()).toISOString()
    const changed = { ...meta, title, updatedAt: time }
    if (isNew) {
      assertVersionSize(next)
      if (meta.versions.length >= limits.versions) throw new Refusal('too-many-versions', { limit: limits.versions })
      changed.versions = [...meta.versions, { n: meta.versions.length + 1, ...next, createdAt: time }]
      assertRoom(sizes, changed)
      await files.commitVersion(root, changed, await load(), assertGoOn)
    } else {
      assertRoom(sizes, changed)
      await files.commitMeta(root, changed, assertGoOn)
    }
    changes += 1
    return describeWritten(changed)
  }

  function assertBase(meta, baseVersion) {
    const latest = meta.versions.length
    if (baseVersion !== latest) throw new Refusal('version-conflict', { latest })
  }

  return {
    /**
     * Make a new artifact with version 1.
     * @param {{title: string, html: string, workspace: string, sessionId: string, kind?: string, libraries?: object[], assets?: object[]}} input -
     *   `assets` are `{name, type, data}`; whoever calls has checked the bytes.
     * @param {{signal?: AbortSignal}} [options]
     * @returns {Promise<object>} `id`, `kind`, `title`, `version`, `bytes`, `libraries` and `assets` (name, type, bytes).
     */
    create(input, { signal } = {}) {
      return write(async () => {
        assertInput(input)
        const { title, html, workspace, sessionId, kind = 'page' } = input
        assertField(isNewTitle(title), 'title', TITLE_RULE)
        assertField(html !== undefined, 'html', TEXT_RULE)
        assertField(isWorkspace(workspace), 'workspace', 'the full path of a folder')
        assertField(isSessionId(sessionId), 'sessionId', 'the id of a Session')
        assertField(KINDS.includes(kind), 'kind', KINDS.join(' or '))
        const { page, libraries = [], images } = readContent(input)
        const version = { n: 1, bytes: page.length, sha256: sha256(page), by: 'agent', libraries, assets: images.map(entryOf) }
        assertVersionSize(version)
        const root = await files.openRoot({ create: true })
        return change(root, signal, async (sizes, assertGoOn) => {
          if (sizes.size >= limits.artifacts) throw new Refusal('store-full', { what: `at most ${limits.artifacts} artifacts` })
          const time = new Date(now()).toISOString()
          const meta = { format: FORMAT, id: newId(), title, kind, workspace, sessionId, createdAt: time, updatedAt: time, versions: [{ ...version, createdAt: time }] }
          assertRoom(sizes, meta)
          await files.commitArtifact(root, meta, { page, images: images.map((image) => ({ file: fileOf(image), data: image.data })) }, assertGoOn)
          changes += 1
          return describeWritten(meta)
        })
      })
    },

    /**
     * Add a version on `baseVersion`, which must be the latest. What is not given stays:
     * the page, the title, the libraries and every image; an image given again replaces
     * the one of its name, and `libraries` replaces the whole list.
     * @param {{id: string, baseVersion: number, html?: string, title?: string, libraries?: object[], assets?: object[]}} input
     * @param {{signal?: AbortSignal}} [options]
     * @returns {Promise<object>} as `create`, with `unchanged: true` when nothing was written.
     */
    update(input, { signal } = {}) {
      return write(async () => {
        assertInput(input)
        const { id, baseVersion, title, html, libraries, assets } = input
        assertId(id)
        assertField(typeof baseVersion === 'number', 'baseVersion', 'the number of the latest version')
        assertField(title === undefined || isNewTitle(title), 'title', TITLE_RULE)
        assertField([title, html, libraries, assets].some((value) => value !== undefined), 'html', 'given, or a title, libraries or images')
        const given = readContent(input)
        const root = await existingRoot()
        return change(root, signal, async (sizes, assertGoOn) => {
          const meta = usable(await files.readArtifact(root, id))
          assertBase(meta, baseVersion)
          const base = meta.versions.at(-1)
          const kept = base.assets.filter(({ name }) => !given.images.some((image) => image.name === name))
          const page = given.page === undefined ? base : { bytes: given.page.length, sha256: sha256(given.page) }
          const next = { bytes: page.bytes, sha256: page.sha256, by: 'agent', libraries: given.libraries ?? base.libraries, assets: [...kept, ...given.images.map(entryOf)] }
          const load = async () => ({
            page: given.page ?? await loadPage(root, id, base),
            images: [...await Promise.all(kept.map((image) => loadImage(root, id, base.n, image))), ...given.images.map((image) => ({ file: fileOf(image), data: image.data }))],
          })
          const isTitleOnly = [html, libraries, assets].every((value) => value === undefined)
          return addVersion(root, sizes, meta, { next: isTitleOnly ? undefined : next, title, load }, assertGoOn)
        })
      })
    },

    /**
     * Make an old version the latest one again, as a new version (ST-15).
     * @param {{id: string, version: number, baseVersion: number}} input
     * @param {{signal?: AbortSignal}} [options]
     */
    restore(input, { signal } = {}) {
      return write(async () => {
        assertInput(input)
        const { id, version, baseVersion } = input
        assertId(id)
        assertField(typeof version === 'number', 'version', 'the number of a version')
        assertField(typeof baseVersion === 'number', 'baseVersion', 'the number of the latest version')
        const root = await existingRoot()
        return change(root, signal, async (sizes, assertGoOn) => {
          const meta = usable(await files.readArtifact(root, id))
          assertBase(meta, baseVersion)
          const old = meta.versions.find(({ n }) => n === version)
          if (old === undefined) throw new Refusal('not-found')
          const next = { bytes: old.bytes, sha256: old.sha256, by: 'user', restoredFrom: old.n, libraries: old.libraries, assets: old.assets }
          const load = async () => ({ page: await loadPage(root, id, old), images: await Promise.all(old.assets.map((image) => loadImage(root, id, old.n, image))) })
          return addVersion(root, sizes, meta, { next, load }, assertGoOn)
        })
      })
    },

    /** Delete an artifact with all versions. A damaged one too, but none of a newer format. */
    remove(input, { signal } = {}) {
      return write(async () => {
        assertInput(input)
        const { id } = input
        assertId(id)
        const root = await existingRoot()
        return change(root, signal, async (sizes, assertGoOn) => {
          const artifact = await files.readArtifact(root, id)
          if (artifact?.state !== 'damaged') usable(artifact)
          await files.discard(root, id, assertGoOn)
          changes += 1
          return { id }
        })
      })
    },

    /**
     * The page of one version, the latest without `version`.
     * @param {{id: string, version?: number, withImages?: boolean}} input - `withImages` adds
     *   `images` (name, type, data), which makes a version with a damaged image unreadable.
     * @returns {Promise<object>} `id`, `kind`, `title`, `version`, `latest`, `html`,
     *   `bytes` of page and images, `libraries` and `assets` (name, type, bytes, sha256).
     */
    read(input) {
      return look(async () => {
        assertInput(input)
        const { id, version, withImages = false } = input
        assertId(id)
        assertField(version === undefined || typeof version === 'number', 'version', 'the number of a version')
        const root = await existingRoot()
        const meta = usable(await files.readArtifact(root, id))
        const entry = version === undefined ? meta.versions.at(-1) : meta.versions.find(({ n }) => n === version)
        if (entry === undefined) throw new Refusal('not-found')
        const html = (await loadPage(root, id, entry)).toString('utf8')
        const { kind, title, versions } = meta
        const images = []
        if (withImages) for (const image of entry.assets) images.push({ name: image.name, type: image.type, data: (await loadImage(root, id, entry.n, image)).data })
        return { ...(withImages && { images }), id, kind, title, version: entry.n, latest: versions.length, html, bytes: versionBytes(entry), libraries: entry.libraries, assets: entry.assets }
      })
    },

    /** What `meta.json` says about one artifact: `meta`. */
    meta(input) {
      return look(async () => {
        assertInput(input)
        assertId(input.id)
        return { meta: usable(await files.readArtifact(await existingRoot(), input.id)) }
      })
    },

    /**
     * All artifacts, the last changed first, then those that cannot be used.
     * @param {{workspace?: string}} [input] - only this workspace; a damaged artifact and
     *   one of a newer format have no known workspace and are left out then.
     * @returns {Promise<object>} `rows`: `id`, `kind`, `title`, `workspace`, `sessionId`,
     *   `createdAt`, `updatedAt`, `version` (the latest), `bytes` of it and `totalBytes` with `meta.json`; or
     *   `id`, `totalBytes` and `damaged: true` or `newerFormat: true`.
     */
    list(input = {}) {
      return answer(async () => {
        assertInput(input)
        const { workspace } = input
        assertField(workspace === undefined || isWorkspace(workspace), 'workspace', 'the full path of a folder')
        const root = await files.openRoot()
        const rows = root === undefined ? [] : await files.readAll(root, async (id, artifact) => {
          const { state, meta } = artifact
          if (workspace !== undefined && meta?.workspace !== workspace) return undefined
          const totalBytes = await files.bytesOf(root, id, artifact)
          if (state !== 'ok') return { id, totalBytes, [state === 'newer' ? 'newerFormat' : 'damaged']: true }
          const { sessionId, createdAt, updatedAt } = meta
          return { ...describe(meta), workspace: meta.workspace, sessionId, createdAt, updatedAt, totalBytes }
        })
        // A row that cannot be used has no time and comes last.
        const rank = ({ updatedAt = '' }) => updatedAt
        return { rows: rows.sort((a, b) => (rank(a) === rank(b) ? (a.id < b.id ? -1 : 1) : (rank(a) > rank(b) ? -1 : 1))) }
      }, 'store-place-unsafe')
    },

    /** Whether the store folder can be used now; one that does not exist yet can. */
    place() {
      return answer(async () => {
        await files.openRoot()
        return {}
      }, 'store-place-unsafe')
    },

    /**
     * The real path of a Session's folder, by which artifacts know their workspace (TL-1).
     * @param {unknown} folder - the `cwd` of the Session header.
     * @returns {Promise<object>} `workspace`, or `no-workspace`.
     */
    workspaceOf(folder) {
      return answer(async () => {
        const workspace = isWorkspace(folder) ? await files.realFolder(folder) : undefined
        if (!isWorkspace(workspace)) throw new Refusal('no-workspace')
        return { workspace }
      }, 'no-workspace')
    },

    /**
     * Images of a workspace as `create` and `update` take them (AS-1 to AS-4). It stops as
     * soon as they are together more than a version can hold, so a long list fills no memory.
     * @param {string} workspace - of `workspaceOf`.
     * @param {Array<{name: string, path: string}>} list
     * @param {{signal?: AbortSignal}} [options]
     * @returns {Promise<object>} `assets`: name, type and data, or the refusal of the first one that cannot be taken.
     */
    takeImages(workspace, list, { signal } = {}) {
      return answer(async () => {
        const assets = []
        let size = 0
        for (const { name, path } of list) {
          if (signal?.aborted) throw new Refusal('cancelled')
          const data = await files.readWorkspaceImage(workspace, path, name)
          const type = imageTypeOf(data)
          if (type === undefined) throw new Refusal('asset-refused', { name, why: 'its content is no PNG, JPEG, WebP or GIF' })
          size += data.length
          if (size > limits.versionBytes) throw new Refusal('too-large', { what: 'The list of images', size, limit: limits.versionBytes })
          assets.push({ name, type, data })
        }
        return { assets }
      }, 'write-failed')
    },

    /** The change number of this start (ST-18). */
    revision: () => ok({ revision: changes }),

    /**
     * For the start of the plugin: clean up once. It does not wait for the lock; when
     * that is busy, the next write cleans up (ST-8).
     * @returns {Promise<object>} `cleaned`: false when there is no store or the lock is busy.
     */
    async cleanUp() {
      const result = await write(async () => {
        const root = await files.openRoot()
        if (root === undefined) return { cleaned: false }
        await files.withLock(root, (assertHeld) => files.cleanUp(root, assertHeld), { waitMs: 0 })
        return { cleaned: true }
      })
      return result.code === 'store-busy' ? ok({ cleaned: false }) : result
    },
  }
}
