import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'

// WP-62: docs/artifacts/acceptance.md names a test for each acceptance row of the
// specifications and for each threat, and says openly which have none.

const DOCS = new URL('../../../docs/artifacts/', import.meta.url)
const PACKAGE = new URL('../', import.meta.url)
const SPECS = { 1: 'store-and-tool', 2: 'page-and-tab', 3: 'browser-testing' }
/** The computer part is not built (WP-52). */
const LATER = new Set(['T15', 'T16'])
const FILE_RE = /(?:live\/)?[a-z][a-z-]*\.(?:test|live)\.js/g

const read = (name) => fs.readFileSync(new URL(name, DOCS), 'utf8')
/** The section `## <number>. …` of a document, or the one with a title. */
const sectionOf = (text, start) => text.split(/^## /m).find((part) => part.startsWith(start)) ?? ''
/** The cells of each table row, without headers. A `\|` stays in its cell. */
const rowsOf = (text) => [...text.matchAll(/^\|(.*)\|$/gm)].map(([, row]) => row.split(/(?<!\\)\|/).map((cell) => cell.trim())).filter(([first]) => first !== 'Row' && !/^-+$/.test(first))
const filesIn = (text) => text.match(FILE_RE) ?? []

const ACCEPTANCE = read('acceptance.md')
const mapped = (number) => rowsOf(sectionOf(ACCEPTANCE, `${number}. `)).map(([row, file, name, runs]) => ({ row: row.replaceAll('`', ''), file: file.replaceAll('`', ''), name, runs }))
const missing = rowsOf(sectionOf(ACCEPTANCE, '6. ')).map(([row]) => row.replaceAll('`', ''))
const sourceOf = (file) => fs.readFileSync(new URL(file.startsWith('live/') ? file : `test/${file}`, PACKAGE), 'utf8')

/** Whether a case begins with `name`: a `test(…)`, perhaps made for each version, or a name in the live suite. */
function hasCase(file, name) {
  const source = sourceOf(file)
  if (file.startsWith('live/')) return [`'${name}`, `\`${name}`].some((text) => source.includes(text))
  return ["test('", 'test(`', 'test(`${version}: ', 'test(`${version}: ${name}: '].some((start) => source.includes(start + name))
}

test('every acceptance row of the specifications has a test, or stands among those without', () => {
  for (const [number, spec] of Object.entries(SPECS)) {
    const here = new Set(mapped(number).map(({ row }) => row))
    const wanted = [...read(`specs/${spec}.md`).matchAll(/^## \d+\. Acceptance$[^]*?(?=^## )/gm)].flatMap(([text]) => rowsOf(text)).map(([first]) => first).filter((first) => first !== 'Test')
    assert.ok(wanted.length > 10, spec)
    for (const row of wanted) {
      const files = filesIn(row)
      if (files.length === 0) assert.ok(missing.includes(row), `${spec}: ${row}`)
      for (const file of files) assert.ok(here.has(file) !== missing.includes(file), `${spec}: ${file} must stand in one of the two places`)
    }
  }
})

test('every threat but those of the computer part has the tests that the threat model names', () => {
  const rows = mapped(4)
  const threats = rowsOf(sectionOf(read('threat-model.md'), '4. Threats')).filter(([id]) => /^T\d+$/.test(id))
  assert.equal(threats.length, 28)
  for (const [id, , , , verifiedBy] of threats) {
    if (LATER.has(id)) continue
    const own = new Set(rows.filter(({ row }) => row === id).map(({ file }) => file))
    assert.ok(own.size > 0 || missing.includes(id), `${id} has no test and is not among those without`)
    for (const file of filesIn(verifiedBy)) assert.ok(own.has(file) || missing.includes(file), `${id}: ${file}`)
  }
})

test('every rule is named by a test, mapped by hand, or said to have none', () => {
  const folders = ['test', 'live'].map((folder) => new URL(`${folder}/`, PACKAGE))
  const texts = folders.flatMap((folder) => fs.readdirSync(folder).filter((file) => /\.(?:test|live)\.js$/.test(file) && file !== 'acceptance.test.js').map((file) => fs.readFileSync(new URL(file, folder), 'utf8'))).join('\n')
  const named = new Set(texts.match(/\b[A-Z]{2}-\d+\b/g))
  const byHand = new Set(mapped(5).map(({ row }) => row))
  const rules = Object.values(SPECS).flatMap((spec) => [...read(`specs/${spec}.md`).matchAll(/^\| ((?:ST|TL|AS|PG|EN|RT|TB|ER|PV|BT)-\d+)\b/gm)].map(([, id]) => id))
  assert.ok(rules.length > 120)
  for (const id of rules) assert.ok(named.has(id) !== byHand.has(id) || missing.includes(id), `${id}: ${named.has(id) ? 'a test names it, so it needs no row in section 5' : 'no test and no row'}`)
  for (const id of byHand) assert.ok(rules.includes(id), `${id} is no rule`)
})

test('each named file and case exists and runs where the table says', () => {
  const rows = [1, 2, 3, 4, 5].flatMap(mapped)
  assert.ok(rows.length > 130)
  for (const { row, file, name, runs } of rows) {
    assert.equal(runs, file.startsWith('live/') ? 'GitHub' : 'local', `${row}: ${file}`)
    assert.ok(hasCase(file, name), `${row}: ${file} has no case "${name}"`)
  }
})

test('the live files that the document calls missing are missing', () => {
  for (const file of missing.flatMap(filesIn)) assert.ok(!fs.existsSync(new URL(file, PACKAGE)), file)
})
