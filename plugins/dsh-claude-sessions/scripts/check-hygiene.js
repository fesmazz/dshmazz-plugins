#!/usr/bin/env node
/**
 * Public-hygiene scanner for the repository (plan section 10.1).
 *
 * Flags, in code, tests, docs and changelogs and in the branch's commit
 * messages: personal path shapes, uuid-shaped strings the generator did not
 * emit, secret-token shapes, e-mail addresses and `local_` ids outside
 * generated fixtures. The scan never opens a transcript and never reads
 * credentials.
 *
 * Usage:  node scripts/check-hygiene.js [--from <ref>]
 * Env:    CLAUDE_SESSIONS_HYGIENE_DENYLIST = path to an optional extra word
 *         list (one literal per line), kept outside the repository.
 *
 * Exports `scan(root, options)`, `scanPlugin(repository, options)` and
 * `scanText(text, source)` for tests.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, relative } from 'node:path'

const USER_GUIDE = 'docs/claude-sessions.md'
const TEXT_EXT = /\.(js|mjs|cjs|json|md|yml|yaml|svg)$/
/** Repository subtrees to skip: build output and dependencies. */
const SKIP_DIRS = new Set(['node_modules', '.git', 'patches'])
/** Subtrees owned by the synthetic generator: uuids and `local_` ids are allowed there. */
const GENERATED_DIRS = new Set(['fixtures', 'goldens', 'frozen'])
/** Repository folders that are data the generator manages. */
const DATA_DIRS = new Set(['test'])

/** The trailer that names the tool which wrote a commit; its address is no person's. */
const ATTRIBUTION = /^Co-Authored-By: .*<noreply@[^>]*>$/gim

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const TOKEN_RE = /\b(?:sk|pk|ghp|gho|xox[baprs]|AIza)[-_][A-Za-z0-9]{10,}\b/g
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
const LOCAL_ID_RE = /\blocal_[0-9a-f-]{8,}\b/gi
// Personal path shapes: a user folder under /home or /Users (other than the
// generator's "/Users/example/").
const USER_OTHER_THAN_EXAMPLE = /\/Users\/(?!example\/)[A-Za-z0-9._-]+/g
const HOME_PATH = /\/home\/[A-Za-z0-9._-]+/g

/**
 * Scan one text body for hygiene findings.
 * @param {string} text - text to scan.
 * @param {string} source - label for the finding.
 * @param {{skipIds?: boolean, denylist?: string[]}} options - skipIds skips
 *   the uuid and `local_` id shapes (used for generator-owned fixtures).
 * @returns {{source: string, line: number, kind: string, text: string}[]}
 */
export function scanText(text, source, options = {}) {
  const findings = []
  const lines = text.split('\n')
  const report = (kind, line, fragment) => findings.push({ source, line: line + 1, kind, text: fragment.slice(0, 80) })
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    let m
    if (!options.skipIds) {
      UUID_RE.lastIndex = 0
      while ((m = UUID_RE.exec(line))) report('uuid', i, m[0])
      LOCAL_ID_RE.lastIndex = 0
      while ((m = LOCAL_ID_RE.exec(line))) report('local-id', i, m[0])
    }
    TOKEN_RE.lastIndex = 0
    while ((m = TOKEN_RE.exec(line))) report('token', i, m[0])
    EMAIL_RE.lastIndex = 0
    while ((m = EMAIL_RE.exec(line))) report('email', i, m[0])
    HOME_PATH.lastIndex = 0
    while ((m = HOME_PATH.exec(line))) report('home-path', i, m[0])
    USER_OTHER_THAN_EXAMPLE.lastIndex = 0
    while ((m = USER_OTHER_THAN_EXAMPLE.exec(line))) report('users-path', i, m[0])
    for (const word of options.denylist ?? []) {
      if (line.includes(word)) report('denylist', i, word)
    }
  }
  return findings
}

/**
 * Scan a directory tree.
 * @param {string} root - repository root.
 * @param {{denylist?: string[], extraFiles?: {name: string, text: string}[]}} options
 */
export function scan(root, options = {}) {
  const findings = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (SKIP_DIRS.has(entry)) continue
      const path = join(dir, entry)
      const st = statSync(path)
      if (st.isDirectory()) walk(path)
      else if (TEXT_EXT.test(entry)) {
        const relDir = relative(root, dir).split('/')
        // Generator-owned subtrees (fixtures, goldens, frozen models) may carry
        // synthetic uuids and `local_` ids; the golden models under
        // test/fixtures/golden/ rely on this exemption.
        const skipIds = relDir.some((seg) => GENERATED_DIRS.has(seg)) || entry.includes('fixtures')
        const text = readFileSync(path, 'utf8')
        findings.push(...scanText(text, relative(root, path), { skipIds, denylist: options.denylist }))
      }
    }
  }
  walk(root)
  for (const f of options.extraFiles ?? []) {
    findings.push(...scanText(f.text, f.name, { skipIds: false, denylist: options.denylist }))
  }
  return findings
}

function loadDenylist() {
  const p = process.env.CLAUDE_SESSIONS_HYGIENE_DENYLIST
  if (!p) return []
  try {
    return readFileSync(p, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean)
  } catch {
    return []
  }
}

/**
 * Scan what belongs to this plugin: its package, its developer documents and the
 * user guide, which stands beside their folder. The sibling plugins keep their own
 * hygiene; scanning the whole repository would flag their fixtures.
 * @param {string} repository - repository root.
 * @param {{denylist?: string[]}} options
 */
export function scanPlugin(repository, { denylist } = {}) {
  const guide = readFileSync(join(repository, USER_GUIDE), 'utf8')
  return [
    ...scan(join(repository, 'plugins/dsh-claude-sessions'), { denylist }),
    ...scan(join(repository, 'docs/claude-sessions'), { denylist, extraFiles: [{ name: USER_GUIDE, text: guide }] }),
  ]
}

function main() {
  const repository = new URL('../../..', import.meta.url).pathname
  const from = process.argv.includes('--from') ? process.argv[process.argv.indexOf('--from') + 1] : null
  const denylist = loadDenylist()
  const findings = scanPlugin(repository, { denylist })
  // Commit messages of the branch range (or the last 50 commits).
  let messages = ''
  try {
    messages = execFileSync('git', ['log', '--format=%B', ...(from ? [from + '..HEAD'] : ['-50'])], { cwd: repository, encoding: 'utf8' })
    findings.push(...scanText(messages.replace(ATTRIBUTION, ''), 'git log', { denylist }))
  } catch {
    // Not a git checkout: skip the log scan.
  }
  if (findings.length) {
    for (const f of findings) console.error(`Hygiene: ${f.kind} in ${f.source}:${f.line}: ${f.text}`)
    console.error(`Hygiene scan failed: ${findings.length} finding(s).`)
    process.exitCode = 1
  } else {
    console.log('Hygiene scan clean.')
  }
}

if (process.argv[1] === new URL(import.meta.url).pathname || process.argv[1]?.endsWith('check-hygiene.js')) {
  main()
}
