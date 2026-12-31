/**
 * Synthetic project generator (instructions-and-settings.md, Testing).
 *
 * The project-side sibling of `make-transcript.js`, under the same rules:
 * deterministic, neutral invented text, no real path, test-only. It writes one
 * tree under the caller's `outDir` and never anywhere else:
 *
 *   <outDir>/owner/            a home directory
 *   <outDir>/owner/.claude/    the user Claude folder, with `projects/` as store
 *   <outDir>/work/             the allowed root (the floor)
 *   <outDir>/work/app/         the project, marked by `.git/`
 *   <outDir>/work/app/pkg/     a directory inside the project
 *
 * API:
 *   generateProject({outDir, files?, links?, git?}) ->
 *     { root, home, userClaude, store, floor, project, nested }
 *
 * `files` maps a path relative to `outDir` to its content (string or Buffer),
 * `links` maps a path relative to `outDir` to the target of a symbolic link.
 */

import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function generateProject({ outDir, files = {}, links = {}, git = true }) {
  // The real path, because a temporary folder may itself be behind a link.
  const root = realpathSync(outDir)
  const tree = {
    root,
    home: join(root, 'owner'),
    userClaude: join(root, 'owner', '.claude'),
    store: join(root, 'owner', '.claude', 'projects'),
    floor: join(root, 'work'),
    project: join(root, 'work', 'app'),
    nested: join(root, 'work', 'app', 'pkg'),
  }
  for (const dir of [tree.store, tree.nested]) mkdirSync(dir, { recursive: true })
  if (git) mkdirSync(join(tree.project, '.git'), { recursive: true })
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  for (const [path, target] of Object.entries(links)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    symlinkSync(target, join(root, path))
  }
  return tree
}
