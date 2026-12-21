/**
 * Static source scanner shared by the invariant tests (INV-1 no subprocess,
 * INV-6 no network). It works on source text and on the `src/` tree so the
 * tests do not need a live harness.
 *
 * Pure; no dependencies. The runtime permission run (WP-46) complements it.
 */

/** Import specifiers that create a subprocess or worker. */
const SPAWN_SPECIFIERS = new Set([
  'child_process', 'node:child_process',
  'worker_threads', 'node:worker_threads',
])

/** Import specifiers that reach the network. */
const NETWORK_SPECIFIERS = new Set([
  'http', 'node:http', 'https', 'node:https',
  'net', 'node:net', 'tls', 'node:tls',
  'dgram', 'node:dgram', 'dns', 'node:dns', 'node:dns/promises',
  'undici', 'node-fetch',
])

/** Globals that reach the network. */
const NETWORK_GLOBALS = ['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource']

/**
 * Scan one source text for forbidden imports and globals.
 * @param {string} text - module source.
 * @returns {{spawn: string[], network: string[]}} offending names, deduplicated.
 */
export function scanSource(text) {
  const spawn = []
  const network = []
  const importRe = /(?:import\s+(?:[^'"`]*?\s+from\s+)?|require\s*\(\s*)['"`]([^'"`]+)['"`]/g
  for (const m of text.matchAll(importRe)) {
    const spec = m[1]
    const bare = spec.split('/')[0]
    if (SPAWN_SPECIFIERS.has(spec) || SPAWN_SPECIFIERS.has(bare)) spawn.push(spec)
    if (NETWORK_SPECIFIERS.has(spec) || NETWORK_SPECIFIERS.has(bare)) network.push(spec)
  }
  for (const g of NETWORK_GLOBALS) {
    if (new RegExp(`\\b${g}\\s*\\(`).test(text)) network.push(g)
  }
  return { spawn: [...new Set(spawn)], network: [...new Set(network)] }
}

/**
 * Scan the plugin `src/` tree for forbidden imports.
 * @param {string} srcDir - absolute path of the `src/` directory.
 * @param {{readdirSync: Function, readFileSync: Function, statSync: Function}} fs - injectable filesystem.
 * @returns {{spawn: {file: string, spec: string}[], network: {file: string, spec: string}[]}}
 */
export function scanTree(srcDir, fs) {
  const spawn = []
  const network = []
  let entries
  try { entries = fs.readdirSync(srcDir) } catch { return { spawn, network } }
  for (const entry of entries) {
    if (!entry.endsWith('.js')) continue
    const path = `${srcDir}/${entry}`
    if (!fs.statSync(path).isFile()) continue
    const text = fs.readFileSync(path, 'utf8')
    const found = scanSource(text)
    for (const spec of found.spawn) spawn.push({ file: entry, spec })
    for (const spec of found.network) network.push({ file: entry, spec })
  }
  return { spawn, network }
}
