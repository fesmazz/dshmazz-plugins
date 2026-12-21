import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { scanSource, scanTree } from './helpers/static-scan.js'

// INV-1 (threat model): the plugin never spawns a subprocess or worker, so it
// can never launch the `claude` binary. Concrete method for W1: a static import
// scan over src/; the runtime `--permission` run lands in WP-46 and the
// write-path spy in WP-10.
const SRC = new URL('../src', import.meta.url).pathname

test('src/ imports no subprocess or worker module', () => {
  const fs = { readdirSync, readFileSync, statSync: (p) => ({ isFile: () => p.endsWith('.js') }) }
  const result = scanTree(SRC, fs)
  assert.deepEqual(result.spawn, [], `spawn imports found: ${JSON.stringify(result.spawn)}`)
})

test('scanSource has a negative control that flags a forbidden import', () => {
  const bad = "import { spawn } from 'node:child_process'\nimport { Worker } from 'node:worker_threads'\nimport cluster from 'node:cluster'\neval('x')\nnew Function('x')\nprocess.binding('natives')\nawait import('node:child_process')\n"
  const result = scanSource(bad)
  assert.ok(result.spawn.includes('node:child_process'))
  assert.ok(result.spawn.includes('node:worker_threads'))
  assert.ok(result.spawn.includes('node:cluster'))
  assert.ok(result.spawn.includes('eval'))
  assert.ok(result.spawn.includes('process.binding'))
  assert.ok(result.spawn.includes('import'))
})
