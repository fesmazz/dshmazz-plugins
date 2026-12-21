#!/usr/bin/env node
/**
 * Config-table gate (plan section 10.1, "Config table").
 *
 * The union table in `docs/claude-sessions/specs/ui.md` section 5 is the single
 * source of truth for the plugin's configuration. This script parses the rows
 * between the `<!-- config-table:start -->` and `<!-- config-table:end -->`
 * markers, then:
 *
 * - without `--check` (or with `--write`): writes the parsed golden list to
 *   `test/fixtures/config-keys.json`;
 * - with `--check`: fails unless the committed fixture and `CONFIG_KEYS` both
 *   equal the table at the revision under test.
 *
 * Exports `parseConfigTable(markdown)` for `test/config.test.js`.
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { CONFIG_KEYS } from '../src/config.js'

export const CONFIG_TABLE_PATH = fileURLToPath(new URL('../../../docs/claude-sessions/specs/ui.md', import.meta.url))
export const CONFIG_FIXTURE_PATH = fileURLToPath(new URL('../test/fixtures/config-keys.json', import.meta.url))

const START_MARKER = '<!-- config-table:start -->'
const END_MARKER = '<!-- config-table:end -->'

/** Strip the inline-code backticks from one table cell. */
function stripBackticks(cell) {
  return cell.replaceAll('`', '').trim()
}

/**
 * Split one table row on unescaped `|` separators, so a `\|` inside a cell
 * (the enum types) stays in the cell as a literal pipe.
 */
function splitRow(line) {
  const cells = []
  let current = ''
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '\\' && line[i + 1] === '|') {
      current += '|'
      i++
    } else if (ch === '|') {
      cells.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  cells.push(current)
  return cells
}

/** Map a table Type cell to the canonical type tag shared with `config.js`. */
function mapType(cell) {
  const t = stripBackticks(cell)
  if (t.includes('|') || t.startsWith('"')) return 'enum'
  if (t === 'absolute path') return 'path'
  if (t === 'absolute paths') return 'paths'
  if (t === 'absolute path or null') return 'pathOrNull'
  if (t === 'absolute path or empty') return 'pathOrEmpty'
  if (t === 'boolean') return 'bool'
  if (t === 'int') return 'int'
  if (t.startsWith('string[]')) return 'strings'
  if (t.startsWith('{from, to}')) return 'pathMap'
  if (t.startsWith('string')) return 'string'
  throw new Error(`unknown config type "${cell}"`)
}

/** Parse a table Default cell to its JS value (`<home>` stays symbolic). */
function parseDefault(cell) {
  let d = stripBackticks(cell)
  if (d.startsWith('empty:')) return ''
  const note = d.indexOf(' (')
  if (note !== -1) d = d.slice(0, note).trim()
  if (d === 'true') return true
  if (d === 'false') return false
  if (d === 'null') return null
  if (d.startsWith('"') || d.startsWith('[')) return JSON.parse(d)
  if (d.startsWith('<')) return d
  const number = d.match(/^(\d[\d,]*)\s*(.*)$/)
  if (number) {
    const value = Number(number[1].replaceAll(',', ''))
    const unit = number[2]
    if (unit === 'GiB') return value * 1024 ** 3
    if (unit === 'MiB') return value * 1024 ** 2
    if (unit === 'KiB') return value * 1024
    return value
  }
  throw new Error(`unknown config default "${cell}"`)
}

/**
 * Parse the union table's rows into the golden `{key, type, default}` list.
 * @param {string} markdown - the whole ui.md text.
 * @returns {{key: string, type: string, default: unknown}[]}
 */
export function parseConfigTable(markdown) {
  const start = markdown.indexOf(START_MARKER)
  const end = markdown.indexOf(END_MARKER)
  if (start === -1 || end === -1 || end < start) {
    throw new Error('config table markers not found in ui.md')
  }
  const rows = []
  for (const line of markdown.slice(start + START_MARKER.length, end).split('\n')) {
    if (!line.trim().startsWith('|')) continue
    const cells = splitRow(line)
    // The table has four columns; split yields ['', key, type, default, owner, ''].
    if (cells.length < 5) continue
    const key = stripBackticks(cells[1])
    if (key === 'Key' || key === '' || key === '---') continue
    rows.push({ key, type: mapType(cells[2]), default: parseDefault(cells[3]) })
  }
  return rows
}

function readTable() {
  return parseConfigTable(readFileSync(CONFIG_TABLE_PATH, 'utf8'))
}

function writeFixture(rows) {
  mkdirSync(dirname(CONFIG_FIXTURE_PATH), { recursive: true })
  writeFileSync(CONFIG_FIXTURE_PATH, JSON.stringify(rows, null, 2) + '\n')
}

function describeDiff(expected, actual, label) {
  const lines = [`${label}: ${actual.length} keys, expected ${expected.length}`]
  const actualByKey = new Map(actual.map((e) => [e.key, e]))
  for (const entry of expected) {
    const found = actualByKey.get(entry.key)
    if (found === undefined) lines.push(`  missing key "${entry.key}"`)
    else if (found.type !== entry.type || JSON.stringify(found.default) !== JSON.stringify(entry.default)) {
      lines.push(`  key "${entry.key}" differs: table ${JSON.stringify(entry)}, got ${JSON.stringify(found)}`)
    }
  }
  for (const entry of actual) {
    if (!expected.some((e) => e.key === entry.key)) lines.push(`  extra key "${entry.key}"`)
  }
  return lines
}

function check() {
  const table = readTable()
  const errors = []
  let fixture = null
  try {
    fixture = JSON.parse(readFileSync(CONFIG_FIXTURE_PATH, 'utf8'))
  } catch {
    errors.push('fixture is missing or not valid JSON')
  }
  if (fixture !== null) {
    if (JSON.stringify(fixture) !== JSON.stringify(table)) errors.push(...describeDiff(table, fixture, 'fixture vs table'))
    if (JSON.stringify(CONFIG_KEYS) !== JSON.stringify(fixture)) errors.push(...describeDiff(fixture, CONFIG_KEYS, 'CONFIG_KEYS vs fixture'))
  }
  if (errors.length) {
    for (const e of errors) console.error(`config: ${e}`)
    console.error(`Config table check failed: ${errors.length} problem(s).`)
    process.exitCode = 1
  } else {
    console.log(`Config table check clean: ${table.length} keys.`)
  }
}

function main() {
  if (process.argv.includes('--check')) {
    check()
  } else {
    const rows = readTable()
    writeFixture(rows)
    console.log(`Wrote ${rows.length} config keys to ${CONFIG_FIXTURE_PATH}`)
  }
}

const invoked = process.argv[1] && (process.argv[1] === fileURLToPath(import.meta.url) || process.argv[1].endsWith('check-config-table.js'))
if (invoked) main()
