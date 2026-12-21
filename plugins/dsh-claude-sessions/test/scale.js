#!/usr/bin/env node
/**
 * Manual scale test (transcript-reader.md acceptance criterion 4): generate a
 * 450 MB synthetic transcript, stream-scan it and print the peak RSS, heap peak
 * and elapsed time so the `Verify` limits of the reader spec can be confirmed.
 *
 * Run once: `node --max-old-space-size=512 test/scale.js`. The synthetic file
 * is written to a temporary directory and removed afterwards (no large fixture
 * is ever committed). This script performs no real-transcript read.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSeam } from '../src/store-fs.js'
import { createStore } from '../src/store.js'
import { normalizeConfig } from '../src/config.js'
import { generateScale } from './fixtures/make-transcript.js'

// This is a manual script, not a test: `node --test` discovers every file under
// `test/` and must see no side effects here. Node sets NODE_TEST_CONTEXT when it
// runs a file as a test, so exit quietly in that case.
if (process.env.NODE_TEST_CONTEXT) process.exit(0)

const BYTES = 450 * 1024 * 1024

const outDir = mkdtempSync(join(tmpdir(), 'claude-sessions-scale-'))
const { config } = normalizeConfig({})
const seam = createSeam({ store: outDir, userClaude: join(outDir, 'userClaude') })

const { folderKey, transcriptId, bytes } = await generateScale({ outDir, bytes: BYTES })
const ref = { folderKey, transcriptId }

// A flat limits object for an explicit second pass (the store builds the same
// shape from `config` for the default pass).
const flatLimits = (overrides = {}) => ({
  lineCapBytes: config['limits.lineCapBytes'],
  fileCapBytes: config['limits.fileCapBytes'],
  maxNodes: config['limits.maxNodes'],
  readChunkBytes: config['limits.readChunkBytes'],
  scanTimeMs: config['limits.scanTimeMs'],
  probeHeadBytes: config['limits.probeHeadBytes'],
  probeTailBytes: config['limits.probeTailBytes'],
  maxFolders: config['limits.maxFolders'],
  maxCandidates: config['limits.maxCandidates'],
  maxSidecarBytes: config['limits.maxSidecarBytes'],
  maxLinkHints: config['limits.maxLinkHints'],
  maxLinkProbes: config['limits.maxLinkProbes'],
  linkProbeTimeMs: config['limits.linkProbeTimeMs'],
  ...overrides,
})

function measure(limits) {
  const store = createStore({ seam, config })
  const start = process.hrtime.bigint()
  let peakRss = 0
  let peakHeap = 0
  const sampler = setInterval(() => {
    const m = process.memoryUsage()
    if (m.rss > peakRss) peakRss = m.rss
    if (m.heapUsed > peakHeap) peakHeap = m.heapUsed
  }, 10)
  return store.scan(ref, { limits }).then((result) => {
    clearInterval(sampler)
    return {
      result,
      elapsedMs: Number(process.hrtime.bigint() - start) / 1e6,
      peakRssMiB: peakRss / 1024 / 1024,
      peakHeapMiB: peakHeap / 1024 / 1024,
    }
  })
}

// First pass with the shipped limits (the ones the `Verify` markers guard).
const shipped = await measure(undefined)
const report = {
  fileBytes: bytes,
  shippedLimits: {
    maxNodes: config['limits.maxNodes'],
    lineCapBytes: config['limits.lineCapBytes'],
    readChunkBytes: config['limits.readChunkBytes'],
    scanTimeMs: config['limits.scanTimeMs'],
  },
  shipped: {
    ok: shipped.result.ok,
    code: shipped.result.ok ? null : shipped.result.code,
    nodes: shipped.result.ok ? shipped.result.value.nodes.length : null,
    linesRead: shipped.result.ok ? shipped.result.value.counts.linesRead : null,
    elapsedMs: Math.round(shipped.elapsedMs),
    peakRssMiB: Math.round(shipped.peakRssMiB * 10) / 10,
    peakHeapMiB: Math.round(shipped.peakHeapMiB * 10) / 10,
  },
}

// A second pass with the node cap lifted, to record the memory and time figures
// for a full 450 MB scan even when the shipped cap is exceeded.
const relaxed = await measure(flatLimits({ maxNodes: 5000000 }))
report.relaxedMaxNodes = {
  ok: relaxed.result.ok,
  code: relaxed.result.ok ? null : relaxed.result.code,
  nodes: relaxed.result.ok ? relaxed.result.value.nodes.length : null,
  linesRead: relaxed.result.ok ? relaxed.result.value.counts.linesRead : null,
  elapsedMs: Math.round(relaxed.elapsedMs),
  peakRssMiB: Math.round(relaxed.peakRssMiB * 10) / 10,
  peakHeapMiB: Math.round(relaxed.peakHeapMiB * 10) / 10,
}

console.log(JSON.stringify(report, null, 2))
rmSync(outDir, { recursive: true, force: true })
