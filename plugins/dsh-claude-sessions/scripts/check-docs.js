#!/usr/bin/env node
/**
 * Documentation gate (plan section 10.1, "Docs lint").
 *
 * - every relative Markdown link in `docs/claude-sessions/` and in the user guide
 *   `docs/claude-sessions.md` resolves, and so does the heading it names;
 * - every Verify-marker id referenced in the documents is listed in the
 *   architecture's register (section 15);
 * - every document carries a parseable status marker (a `Status:` line or a
 *   `| Status |` row with a value among Draft, Reviewed, Approved, Implemented).
 *   The user guide says its status in words.
 *
 * Usage: node scripts/check-docs.js
 *
 * Exports `checkDocs(folder)` for tests.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, dirname, relative, resolve } from 'node:path'

const DOCS = new URL('../../../docs', import.meta.url).pathname
const STATUS_VALUES = new Set(['Draft', 'Reviewed', 'Approved', 'Implemented'])
const MARKER_ID = /(?:^|[^A-Za-z0-9])((?:V\d+|SI-V\d+|TV\d+|TM-V\d+|HP-V\d+|LS-V\d+|UI-V\d+))(?![A-Za-z0-9])/g

function walk(dir, out = []) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (e.endsWith('.md')) out.push(p)
  }
  return out
}

/** The anchors of the headings of a Markdown text, as GitHub builds them. */
function anchorsOf(text) {
  const anchors = new Set()
  for (const [, heading] of text.replace(/^```[^]*?^```/gm, '').matchAll(/^#{1,6}\s+(.+?)\s*$/gm)) {
    const base = heading.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, '').replaceAll(' ', '-')
    let anchor = base
    for (let n = 1; anchors.has(anchor); n++) anchor = `${base}-${n}`
    anchors.add(anchor)
  }
  return anchors
}

function brokenLinks(file) {
  const text = readFileSync(file, 'utf8')
  const dir = dirname(file)
  const bad = []
  for (const m of text.matchAll(/\]\(([^)]+)\)/g)) {
    const [path, anchor] = m[1].trim().split('#')
    if (/^[a-z]+:/i.test(path) || path.startsWith('<')) continue
    const target = path === '' ? file : resolve(dir, path)
    try {
      statSync(target)
    } catch {
      bad.push(path)
      continue
    }
    if (anchor && target.endsWith('.md') && !anchorsOf(readFileSync(target, 'utf8')).has(anchor)) bad.push(m[1])
  }
  return bad
}

function registerIds(root) {
  const arch = join(root, 'architecture.md')
  const text = readFileSync(arch, 'utf8')
  // Section 15 is the register table; rows begin with "| V" or "| SI-V" etc.
  const ids = new Set()
  const section = text.slice(text.indexOf('## 15. Register'))
  for (const m of section.matchAll(/(?:^|[^A-Za-z0-9])((?:V\d+|SI-V\d+|TV\d+|TM-V\d+|HP-V\d+|LS-V\d+|UI-V\d+))(?![A-Za-z0-9])/g)) ids.add(m[1])
  return ids
}

function statusMarkers(file) {
  const text = readFileSync(file, 'utf8')
  const found = []
  for (const m of text.matchAll(/^\|\s*Status\s*\|\s*([A-Za-z]+)\s*\|/gm)) found.push(m[1])
  for (const m of text.matchAll(/^Status:\s*([A-Za-z]+)/gm)) found.push(m[1])
  return found
}

/**
 * Check the documents of this plugin.
 * @param {string} folder - the `docs` folder: it holds `claude-sessions/` and the
 *   user guide `claude-sessions.md`.
 * @returns {string[]} one line for each problem.
 */
export function checkDocs(folder) {
  const root = join(folder, 'claude-sessions')
  const guide = join(folder, 'claude-sessions.md')
  const errors = []
  const registered = registerIds(root)
  for (const file of [guide, ...walk(root)]) {
    const rel = file === guide ? 'the user guide' : relative(root, file)
    for (const l of brokenLinks(file)) errors.push(`broken link in ${rel}: ${l}`)
    const statuses = statusMarkers(file)
    if (statuses.length === 0 && rel !== 'decisions.md' && file !== guide) errors.push(`no status marker in ${rel}`)
    for (const s of statuses) if (!STATUS_VALUES.has(s)) errors.push(`unknown status "${s}" in ${rel}`)
    // Verify-marker references (skip the register file's own table section).
    const text = readFileSync(file, 'utf8')
    const body = rel === 'architecture.md' ? text.slice(0, text.indexOf('## 15. Register')) : text
    for (const m of body.matchAll(MARKER_ID)) {
      const id = m[1]
      if (!registered.has(id)) errors.push(`Verify marker ${id} in ${rel} is not in the register`)
    }
  }
  return errors
}

function main() {
  const errors = checkDocs(DOCS)
  if (errors.length) {
    for (const e of errors) console.error(`docs: ${e}`)
    console.error(`Docs check failed: ${errors.length} problem(s).`)
    process.exitCode = 1
  } else {
    console.log('Docs check clean.')
  }
}

if (process.argv[1] === new URL(import.meta.url).pathname || process.argv[1]?.endsWith('check-docs.js')) {
  main()
}
