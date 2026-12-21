import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { scanSource, scanTree } from './helpers/static-scan.js'

// INV-6 and AC-35 (threat model): the plugin performs no network access, so it
// cannot call the Anthropic API or any provider on Claude's behalf.
const SRC = new URL('../src', import.meta.url).pathname

test('src/ imports no network module and uses no network global', () => {
  const fs = { readdirSync, readFileSync, statSync: (p) => ({ isFile: () => p.endsWith('.js') }) }
  const result = scanTree(SRC, fs)
  assert.deepEqual(result.network, [], `network imports found: ${JSON.stringify(result.network)}`)
})

test('scanSource has a negative control that flags network access', () => {
  const bad = "import https from 'node:https'\nimport http2 from 'node:http2'\nconst r = await fetch('https://example.invalid')\nnew WebSocket('ws://x')\ngetBuiltinModule('http')\n"
  const result = scanSource(bad)
  assert.ok(result.network.includes('node:https'))
  assert.ok(result.network.includes('node:http2'))
  assert.ok(result.network.includes('fetch'))
  assert.ok(result.network.includes('WebSocket'))
  assert.ok(result.network.includes('getBuiltinModule'))
})
