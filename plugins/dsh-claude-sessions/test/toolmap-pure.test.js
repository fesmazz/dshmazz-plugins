import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { scanSource } from './helpers/static-scan.js'

// Tool-mapping criteria 7 and 8: the module that sees transcript calls has no
// way to run one. It imports the fence and its own table, and nothing else.

const source = (file) => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
const IMPORT_RE = /\bimport\b[^'"`]*['"`]([^'"`]+)['"`]|\bfrom\s*['"`]([^'"`]+)['"`]/g
const IMPURE_RE = /\b(?:Date|Math\.random|process|globalThis|setTimeout|setInterval|setImmediate|queueMicrotask|performance|crypto)\b/

const importsOf = (text) => [...new Set([...text.matchAll(IMPORT_RE)].map((m) => m[1] ?? m[2]))].sort()
/** Comments may name what the code may not use. */
const codeOf = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')

test('toolmap.js imports only the fence and the table', () => {
  assert.deepEqual(importsOf(codeOf(source('toolmap.js'))), ['./fence.js', './toolmap-table.js'])
})

test('the table imports only the code registry', () => {
  assert.deepEqual(importsOf(codeOf(source('toolmap-table.js'))), ['./codes.js'])
})

test('neither file uses a clock, randomness, the process, timers or dynamic code', () => {
  for (const file of ['toolmap.js', 'toolmap-table.js']) {
    const code = codeOf(source(file))
    assert.doesNotMatch(code, IMPURE_RE, file)
    assert.deepEqual(scanSource(code), { spawn: [], network: [] }, file)
  }
})

test('the checks have negative controls', () => {
  assert.deepEqual(importsOf("import a from './a.js'\nimport './b.js'\nexport { c } from './c.js'\nawait import('./d.js')"), ['./a.js', './b.js', './c.js', './d.js'])
  for (const bad of ['Date.now()', 'new Date()', 'Math.random()', 'process.env', 'setTimeout(f)']) assert.match(bad, IMPURE_RE)
})
