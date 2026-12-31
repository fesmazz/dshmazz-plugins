/**
 * Stand-ins for two reads that the seam does not serve yet, although the
 * specification of C3 needs them: listing the fixed `rules` directories, and
 * opening a top-level `~/.claude/<name>.md` that an import names. With the real
 * seam both end as a counted `denied`; these stubs prove the module's own side.
 * Remove them when `store-fs.js` serves both.
 */

import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { ok } from '../../src/result.js'
import { createSeam } from '../../src/store-fs.js'

/** The seam of `tree`, able to list a fixed directory below a root. */
export function withListing(tree) {
  return {
    ...tree.seam,
    readdir: async (root, segments) => ok(readdirSync(join(root === 'userClaude' ? tree.userClaude : root.projectRoot, ...segments))),
  }
}

/**
 * The seam of `tree`, able to open a top-level file of the user Claude folder.
 * It goes through a second real seam that sees the folder as a project, so
 * links, FIFOs and swaps are still refused.
 */
export function withUserImports(tree) {
  const other = createSeam({ store: tree.project, userClaude: tree.nested })
  return {
    ...tree.seam,
    async open(root, segments) {
      if (root !== 'userClaude' || segments.length !== 1 || segments[0] === 'CLAUDE.md') return tree.seam.open(root, segments)
      const handle = await other.registerProject({ projectRoot: tree.userClaude, floor: tree.userClaude })
      return other.open(handle.value, segments)
    },
  }
}
