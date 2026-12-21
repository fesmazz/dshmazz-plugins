#!/usr/bin/env node
/**
 * Requirement-to-test traceability gate (plan section 10.1, "Traceability").
 *
 * The test file names in the threat model's acceptance (AC) and invariant
 * (INV) rows are frozen. This gate fails when one of them is in no spec's
 * acceptance table, or in more than one. A `--files` mode (used only from
 * WP-46, when every package has landed) additionally fails when a test file
 * named in an acceptance table does not exist under `test/`.
 *
 * - AC/INV rows are read wherever they sit in the document (AC-47 to AC-59
 *   follow T-52 in section 4, not section 8).
 * - Names are matched as whole file names: a name that is only a suffix of
 *   another (e.g. `budget.test.js` inside `links-tree-budget.test.js`) does
 *   not count.
 * - Names are accepted with or without the `test/` prefix.
 *
 * Usage: node scripts/check-traceability.js [--files]
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const PLUGIN_ROOT = new URL('..', import.meta.url).pathname
const DOCS_ROOT = new URL('../../../docs/claude-sessions', import.meta.url).pathname
const SPECS_ROOT = join(DOCS_ROOT, 'specs')
const TEST_ROOT = join(PLUGIN_ROOT, 'test')

// A whole file name: a maximal run of filename characters ending in `.test.js`.
// The look-behind excludes filename characters (but not `/`), so a name is never
// matched inside a longer name (`budget.test.js` inside `links-tree-budget.test.js`
// does not count) and a `test/` prefix is dropped.
const NAME_RE = /(?<![A-Za-z0-9_.\-])([A-Za-z0-9][A-Za-z0-9_.\-]*\.test\.js)/g

/** All test file names in `text`, bare (no `test/` prefix), as a Set. */
export function collectTestNames(text) {
  const names = new Set()
  for (const m of text.matchAll(NAME_RE)) names.add(m[1])
  return names
}

/** The test names in every table row whose first cell is an `AC-` or `INV-` id. */
export function threatModelRequirements(text) {
  const names = new Set()
  for (const line of text.split('\n')) {
    if (!line.startsWith('|')) continue
    const first = (line.split('|')[1] ?? '').trim()
    if (!/^(AC|INV)-\d+$/.test(first)) continue
    for (const n of collectTestNames(line)) names.add(n)
  }
  return names
}

/** The test names in a spec's "Acceptance criteria" table. */
export function acceptanceNames(specText) {
  const names = new Set()
  let inTable = false
  for (const line of specText.split('\n')) {
    if (/^#+\s+.*acceptance criteria/i.test(line)) {
      inTable = true
      continue
    }
    if (inTable && /^#/.test(line)) break
    if (inTable && line.startsWith('|')) {
      for (const n of collectTestNames(line)) names.add(n)
    }
  }
  return names
}

/**
 * Run the gate over document text (so tests can drive it with fixtures).
 *
 * @param {object} opts
 * @param {string} opts.threatModel - the threat model markdown.
 * @param {Array<{file: string, text: string}>} opts.specs - the specs.
 * @param {boolean} [opts.filesMode] - also require every acceptance-table name
 *   to exist under `test/`.
 * @param {string} [opts.testRoot] - test directory for `filesMode`.
 * @param {(p: string) => boolean} [opts.exists] - existence probe for `filesMode`.
 * @returns {{ok: boolean, requirements: Set<string>, nameSpecs: Map<string, string[]>, errors: string[], missingFiles: string[]}}
 */
export function check(opts) {
  const {
    threatModel,
    specs,
    filesMode = false,
    testRoot = TEST_ROOT,
    exists = (p) => existsSync(p),
  } = opts

  const requirements = threatModelRequirements(threatModel)

  // name -> spec files whose acceptance table names it.
  const nameSpecs = new Map()
  for (const s of specs) {
    for (const n of acceptanceNames(s.text)) {
      if (!nameSpecs.has(n)) nameSpecs.set(n, [])
      nameSpecs.get(n).push(s.file)
    }
  }

  const errors = []
  for (const n of [...requirements].sort()) {
    const files = nameSpecs.get(n) ?? []
    if (files.length === 0) {
      errors.push(`${n}: named in a threat-model AC/INV row but in no spec acceptance table`)
    } else if (files.length > 1) {
      errors.push(`${n}: named in ${files.length} spec acceptance tables (${files.join(', ')})`)
    }
  }

  const missingFiles = []
  if (filesMode) {
    const all = new Set([...nameSpecs.keys()])
    for (const n of [...all].sort()) {
      if (!exists(join(testRoot, n))) {
        missingFiles.push(`${n}: named in an acceptance table but test/${n} is missing`)
      }
    }
  }

  return {
    ok: errors.length === 0 && missingFiles.length === 0,
    requirements,
    nameSpecs,
    errors,
    missingFiles,
  }
}

function main() {
  const filesMode = process.argv.includes('--files')
  const specs = readdirSync(SPECS_ROOT)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => ({ file: f, text: readFileSync(join(SPECS_ROOT, f), 'utf8') }))
  const threatModel = readFileSync(join(DOCS_ROOT, 'threat-model.md'), 'utf8')

  const result = check({ threatModel, specs, filesMode })

  console.log(`Threat-model AC/INV test names: ${result.requirements.size}.`)
  for (const n of [...result.requirements].sort()) {
    const files = result.nameSpecs.get(n) ?? []
    console.log(`  ${n} -> ${files.length ? files.join(', ') : '(none)'}`)
  }

  for (const e of result.errors) console.error(`traceability: ${e}`)
  for (const e of result.missingFiles) console.error(`traceability: ${e}`)

  if (result.ok) {
    console.log('Traceability check clean.')
  } else {
    console.error(
      `Traceability check failed: ${result.errors.length} traceability problem(s), ${result.missingFiles.length} missing file(s).`,
    )
    process.exitCode = 1
  }
}

if (process.argv[1] === new URL(import.meta.url).pathname || process.argv[1]?.endsWith('check-traceability.js')) {
  main()
}
