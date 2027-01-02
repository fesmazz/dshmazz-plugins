/**
 * The document of a stored version (page-and-tab.md, PG-10). Route, download and preview
 * server use this one function, so they give the same bytes.
 */

import { buildPage } from './page.js'
import { shelf as ownShelf } from './shelf.js'

/**
 * @param {object} [shelf] - another one of `createShelf`, for tests.
 * @returns {(version: object) => string} for what `store.read` gives with `withImages`. A
 *   library that cannot be used is left out, and the page says so (AS-8).
 */
export function createDocumentOf(shelf = ownShelf) {
  return (version) => {
    const found = version.libraries.map((library) => shelf.load(library))
    return buildPage({ ...version, libraries: found.filter(({ ok }) => ok), notes: found.filter(({ ok }) => !ok).map(({ message }) => message) })
  }
}
