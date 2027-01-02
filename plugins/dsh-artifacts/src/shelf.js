/**
 * The shelf: libraries that a page can name (store-and-tool.md, AS-7 and AS-8). Only
 * `shelf/manifest.json` says what is there. Nothing is fetched, and a file whose bytes are
 * not the ones of the manifest is never used.
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { failure } from './codes.js'
import { isLibraryList } from './model.js'
import { ok } from './result.js'

const FOLDER = fileURLToPath(new URL('../shelf/', import.meta.url))
/** A file name and no path. */
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const GLOBAL_RE = /^[A-Za-z_$][\w$]*$/
const HASH_RE = /^[0-9a-f]{64}$/

const isEntry = ({ name, version, title, global, file, sha256 }) => isLibraryList([{ name, version }]) && typeof title === 'string'
  && GLOBAL_RE.test(global) && FILE_RE.test(file) && HASH_RE.test(sha256)

function readManifest(folder) {
  try {
    return JSON.parse(readFileSync(join(folder, 'manifest.json'), 'utf8')).libraries.filter(isEntry)
  } catch {
    // Without a shelf every page still works, only no library does.
    return []
  }
}

/**
 * @param {string} [folder] - another shelf, for tests.
 * @returns {{libraries: ReadonlyArray<{name: string, version: string, title: string, global: string}>, find: Function, load: Function}}
 */
export function createShelf(folder = FOLDER) {
  const entries = readManifest(folder)
  /** Texts whose hash was right, so each file is read once. */
  const loaded = new Map()

  function textOf(entry) {
    if (!loaded.has(entry)) {
      const data = readFileSync(join(folder, entry.file))
      if (createHash('sha256').update(data).digest('hex') !== entry.sha256) throw new Error('another file')
      loaded.set(entry, data.toString('utf8'))
    }
    return loaded.get(entry)
  }

  /**
   * The code of one library in the version that an artifact keeps.
   * @returns {object} `name`, `version` and `code`, or the failure `library-unknown`.
   */
  function load({ name, version }) {
    const entry = entries.find((one) => one.name === name && one.version === version)
    if (entry === undefined) return failure('library-unknown', { name, why: `version ${version} is not on the shelf of this plugin` })
    try {
      return ok({ name, version, code: textOf(entry) })
    } catch {
      return failure('library-unknown', { name, why: 'its file on the shelf is not the one of the release; install the plugin again' })
    }
  }

  return {
    libraries: Object.freeze(entries.map(({ name, version, title, global }) => Object.freeze({ name, version, title, global }))),
    /**
     * The version that a new use of a name gets, after a check of its file.
     * @returns {object} `name` and `version`, or the failure `library-unknown`.
     */
    find(name) {
      const entry = entries.find((one) => one.name === name)
      if (entry === undefined) return failure('library-unknown', { name, why: `the shelf has ${entries.map((one) => one.name).join(', ') || 'no library'}` })
      const result = load(entry)
      return result.ok ? ok({ name, version: entry.version }) : result
    },
    load,
  }
}

/** The shelf of this package. */
export const shelf = createShelf()
