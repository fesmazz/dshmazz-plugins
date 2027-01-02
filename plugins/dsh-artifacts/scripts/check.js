#!/usr/bin/env node
/**
 * Gates of this plugin that are no tests (plan.md, section 11):
 * links and headings in the documents, ids of the `Verify` list, public hygiene of
 * files and commit messages, and the static scan of the code.
 *
 * Usage: node scripts/check.js
 *
 * An optional list of further words that must not appear, one in each line, is read
 * from the file that DSH_ARTIFACTS_DENYLIST names; it stays outside the repository.
 * The hygiene shapes come from `plugins/dsh-claude-sessions/scripts/check-hygiene.js`.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scanPackage } from './static-scan.js'

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPOSITORY = resolve(PACKAGE, '../..')
const TEXT_FILE = /\.(js|mjs|cjs|json|md|yml|yaml|svg|puml|iuml|py|sh)$/
const ATTRIBUTION = /^Co-Authored-By: .*<noreply@[^>]*>$/gim

const HYGIENE = {
  // The one exception is the constant of the WebSocket handshake (RFC 6455).
  uuid: /\b(?!258EAFA5-E914-47DA-95CA-C5AB0DC85B11)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
  token: /\b(?:sk|pk|ghp|gho|xox[baprs]|AIza)[-_][A-Za-z0-9]{10,}\b/g,
  email: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  'home path': /\/home\/[A-Za-z0-9._-]+|\/Users\/(?!example\/)[A-Za-z0-9._-]+/g,
}

/** Every file below `folder` whose name matches. */
export function filesBelow(folder, pattern) {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && pattern.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => !file.includes('node_modules'))
    .sort()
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

/** Relative links of one Markdown file that lead nowhere. */
export function brokenLinks(file) {
  const bad = []
  for (const [, link] of readFileSync(file, 'utf8').replace(/^```[^]*?^```/gm, '').matchAll(/\]\(([^)\s]+)\)/g)) {
    const [path, anchor] = link.split('#')
    if (/^[a-z]+:/i.test(path)) continue
    const target = path === '' ? file : resolve(dirname(file), path)
    if (!existsSync(target) || (anchor && target.endsWith('.md') && !anchorsOf(readFileSync(target, 'utf8')).has(anchor))) bad.push(link)
  }
  return bad
}

/** Ids such as V4 that a text uses and the list in section 13 of the plan lacks. */
export function unknownMarkers(text, plan) {
  const start = plan.search(/^## 13\. /m)
  const list = start === -1 ? '' : plan.slice(start).split(/\n## /)[0]
  const known = new Set([...list.matchAll(/^\| (V\d+) \|/gm)].map(([, id]) => id))
  return [...new Set([...text.matchAll(/(?<![\w-])V\d+(?![\w.])/g)].map(([id]) => id))].filter((id) => !known.has(id))
}

/** Shapes that must not be in a public repository. */
export function hygieneProblems(text, denylist = []) {
  const problems = []
  for (const [index, line] of text.split('\n').entries()) {
    for (const [kind, shape] of Object.entries(HYGIENE)) if (line.search(shape) !== -1) problems.push(`line ${index + 1}: ${kind}`)
    if (denylist.some((word) => line.includes(word))) problems.push(`line ${index + 1}: word of the private list`)
  }
  return problems
}

/** Messages of the commits that `main` does not have, or nothing without git. */
function commitMessages() {
  try {
    return execFileSync('git', ['log', '--format=%B', 'main..HEAD'], { cwd: REPOSITORY, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).replace(ATTRIBUTION, '')
  } catch {
    return undefined
  }
}

/** All checks. @returns {{problems: string[], notes: string[]}} */
export function runChecks() {
  const problems = []
  const notes = []
  const nameOf = (file) => relative(REPOSITORY, file)
  const docs = join(REPOSITORY, 'docs/artifacts')
  const plan = readFileSync(join(docs, 'plan.md'), 'utf8')
  const guide = join(REPOSITORY, 'docs/artifacts.md')
  const documents = [guide, ...filesBelow(docs, /\.md$/), ...filesBelow(PACKAGE, /\.md$/)]
  for (const file of documents) {
    for (const link of brokenLinks(file)) problems.push(`${nameOf(file)}: broken link ${link}`)
    for (const id of unknownMarkers(readFileSync(file, 'utf8'), plan)) problems.push(`${nameOf(file)}: ${id} is not in the list of the plan`)
  }
  const denyFile = process.env.DSH_ARTIFACTS_DENYLIST
  const denylist = denyFile ? readFileSync(denyFile, 'utf8').split('\n').map((word) => word.trim()).filter(Boolean) : []
  const texts = [guide, ...filesBelow(docs, TEXT_FILE), ...filesBelow(PACKAGE, TEXT_FILE)]
  for (const file of texts) for (const problem of hygieneProblems(readFileSync(file, 'utf8'), denylist)) problems.push(`${nameOf(file)}: ${problem}`)
  const messages = commitMessages()
  if (messages === undefined) notes.push('commit messages were not checked: no git history with a branch main')
  else for (const problem of hygieneProblems(messages, denylist)) problems.push(`commit messages: ${problem}`)
  problems.push(...scanPackage(PACKAGE))
  return { problems, notes }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { problems, notes } = runChecks()
  for (const note of notes) console.log(`Note: ${note}.`)
  for (const problem of problems) console.error(problem)
  console.log(problems.length === 0 ? 'Check clean.' : `Check failed: ${problems.length} problem(s).`)
  if (problems.length > 0) process.exitCode = 1
}
