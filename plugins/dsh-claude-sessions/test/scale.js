#!/usr/bin/env node
/**
 * Manual scale test (transcript-reader.md acceptance criterion 4): scan two
 * synthetic transcripts of 450 MB and print the peak memory and the time, so that
 * the limits of the reader can be checked.
 *
 * One file has short lines of about 500 bytes, many more than a real transcript of
 * that size; the other has lines like a real one. Each is read with the default
 * limits and, when it has too many nodes for them, without the node limit. Every
 * scan runs in a process of its own with a heap of 512 MiB, so that no figure holds
 * the memory of another one.
 *
 * Run: `node test/scale.js`. The files are written to a temporary directory and
 * removed afterwards. No real transcript is read.
 */

import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeConfig } from '../src/config.js'
import { createSeam } from '../src/store-fs.js'
import { createStore } from '../src/store.js'
import { REAL_LINE_BYTES, generateScale } from './fixtures/make-transcript.js'

const MiB = 1024 * 1024
const BYTES = 450 * MiB
const HEAP_MIB = 512

const inMiB = (bytes) => Math.round(bytes / MiB)

/** Scan one file in this process and give its figures. */
async function measure({ outDir, ref, limits }) {
  const { config } = normalizeConfig(limits)
  const store = createStore({ seam: createSeam({ store: outDir, userClaude: join(outDir, 'userClaude') }), config })
  globalThis.gc()
  const heapBefore = process.memoryUsage().heapUsed
  let heapPeak = 0
  const sampler = setInterval(() => { heapPeak = Math.max(heapPeak, process.memoryUsage().heapUsed) }, 10)
  const start = performance.now()
  const result = await store.scan(ref, {})
  const elapsedMs = Math.round(performance.now() - start)
  clearInterval(sampler)
  globalThis.gc()
  const held = process.memoryUsage().heapUsed - heapBefore
  return {
    code: result.ok ? 'ok' : result.code,
    nodes: result.ok ? result.value.nodes.length : null,
    elapsedMs,
    // The highest of the whole process, as the system counted it.
    peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024),
    peakHeapMiB: inMiB(heapPeak),
    // What the index keeps; the import gate charges 320 bytes for a node.
    indexMiB: result.ok ? inMiB(held) : null,
    bytesPerNode: result.ok ? Math.round(held / result.value.nodes.length) : null,
  }
}

const measureApart = (options) => JSON.parse(execFileSync(process.execPath, [`--max-old-space-size=${HEAP_MIB}`, '--expose-gc', fileURLToPath(import.meta.url), JSON.stringify(options)], { encoding: 'utf8' }))

async function main() {
  const { config } = normalizeConfig({})
  const shown = ['limits.maxNodes', 'limits.lineCapBytes', 'limits.readChunkBytes', 'limits.scanTimeMs']
  const report = { node: process.version, heapLimitMiB: HEAP_MIB, defaults: Object.fromEntries(shown.map((key) => [key, config[key]])), files: {} }
  for (const [name, lineBytes] of Object.entries({ 'short lines': undefined, 'real lines': REAL_LINE_BYTES })) {
    const outDir = mkdtempSync(join(tmpdir(), 'claude-sessions-scale-'))
    try {
      const { folderKey, transcriptId, bytes, lines } = await generateScale({ outDir, bytes: BYTES, lineBytes })
      const options = { outDir, ref: { folderKey, transcriptId } }
      const defaults = measureApart({ ...options, limits: {} })
      report.files[name] = {
        sizeMiB: inMiB(bytes), lines, meanLineBytes: Math.round(bytes / lines), defaults,
        ...(defaults.code === 'too-many-nodes' && { withoutNodeLimit: measureApart({ ...options, limits: { 'limits.maxNodes': 5_000_000 } }) }),
      }
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  }
  console.log(JSON.stringify(report, null, 2))
}

// `node --test` loads every file under `test/`, and this one must then do nothing.
if (process.env.NODE_TEST_CONTEXT === undefined) {
  if (process.argv[2] === undefined) await main()
  else console.log(JSON.stringify(await measure(JSON.parse(process.argv[2]))))
}
