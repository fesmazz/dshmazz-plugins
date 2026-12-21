#!/usr/bin/env node
/**
 * Documentation gate (plan section 10.1, "Docs lint").
 *
 * - every relative Markdown link under `docs/claude-sessions/` resolves;
 * - every Verify-marker id referenced in the documents is listed in the
 *   architecture's register (section 15);
 * - every document carries a parseable status marker (a `Status:` line or a
 *   `| Status |` row with a value among Draft, Reviewed, Approved, Implemented).
 *
 * Usage: node scripts/check-docs.js
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, dirname, relative, resolve } from 'node:path'

const DOCS_ROOT = new URL('../../../docs/claude-sessions', import.meta.url).pathname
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

function relativeLinks(file) {
  const text = readFileSync(file, 'utf8')
  const dir = dirname(file)
  const bad = []
  for (const m of text.matchAll(/\]\(([^)]+)\)/g)) {
    const target = m[1].split('#')[0].trim()
    if (!target || /^[a-z]+:/i.test(target) || target.startsWith('<')) continue
    const resolved = resolve(dir, target)
    try {
      statSync(resolved)
    } catch {
      bad.push(target)
    }
  }
  return bad
}

function registerIds() {
  const arch = join(DOCS_ROOT, 'architecture.md')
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

function main() {
  const files = walk(DOCS_ROOT)
  const errors = []
  const registered = registerIds()
  for (const file of files) {
    const rel = relative(DOCS_ROOT, file)
    for (const l of relativeLinks(file)) errors.push(`broken link in ${rel}: ${l}`)
    const statuses = statusMarkers(file)
    if (statuses.length === 0 && rel !== 'decisions.md') errors.push(`no status marker in ${rel}`)
    for (const s of statuses) if (!STATUS_VALUES.has(s)) errors.push(`unknown status "${s}" in ${rel}`)
    // Verify-marker references (skip the register file's own table section).
    const text = readFileSync(file, 'utf8')
    const body = rel === 'architecture.md' ? text.slice(0, text.indexOf('## 15. Register')) : text
    for (const m of body.matchAll(MARKER_ID)) {
      const id = m[1]
      if (!registered.has(id)) errors.push(`Verify marker ${id} in ${rel} is not in the register`)
    }
  }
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
