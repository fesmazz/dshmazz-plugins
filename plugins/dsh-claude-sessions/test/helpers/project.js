/**
 * Shared set-up of the instruction tests: a synthetic project in a temporary
 * directory that is removed when the test ends, the real read seam over it and
 * a normalized configuration.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConfig } from '../../src/config.js'
import { loadSections, locateProject } from '../../src/instructions.js'
import { createSeam } from '../../src/store-fs.js'
import { generateProject } from '../fixtures/make-project.js'
import './umask.js'

export function makeProject(t, options = {}) {
  const outDir = mkdtempSync(join(tmpdir(), 'claude-project-'))
  t.after(() => rmSync(outDir, { recursive: true, force: true }))
  const tree = generateProject({ ...options, outDir })
  const { config } = normalizeConfig({
    'roots.allowedCwd': [tree.floor],
    'instructions.userClaudeDir': tree.userClaude,
    'store.dir': tree.store,
    ...options.config,
  }, { home: tree.home })
  return { ...tree, config, seam: createSeam({ store: tree.store, userClaude: tree.userClaude, toolResults: config['reader.readSidecars'] }) }
}

/** Locate the project of `cwd` and load its sections. */
export async function load(tree, { cwd = tree.project, seam = tree.seam } = {}) {
  const located = await locateProject(cwd, tree.config['roots.allowedCwd'], seam)
  const loaded = await loadSections({ cwdLocal: cwd, ...located.value, config: tree.config }, seam)
  const { sections, skippedDsh, warnings } = loaded.value
  return {
    sections,
    skipped: skippedDsh.map((file) => file.relPath),
    counts: Object.fromEntries(warnings.map(({ code, count }) => [code, count])),
    ofKind: (kind) => sections.filter((section) => section.kind === kind).map((section) => section.relPath),
  }
}
