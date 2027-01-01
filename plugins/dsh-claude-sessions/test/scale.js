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
 * Then the calls on long sessions are measured, from the scan to the model, the linked
 * sessions, the seed and its checks: a preview, a links report, an import and the
 * restore of a linked session, with small calls, with results of 0.2 to 12 KB in several
 * languages, with texts of 4 MB and with text that is made to be slow. The longest block
 * is the time in which the Host could do nothing else. Four times the calls should take
 * about four times the processor time.
 *
 * Run: `node test/scale.js`, or `node test/scale.js calls` for the second part only. The files are written to a temporary directory and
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
import { localOf, makeRestore } from './helpers/restore.js'
import { family, makeService, plain } from './helpers/service.js'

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

/** Text of a length in UTF-16 units, in the writing of `sample`. */
const textOf = (sample, length) => sample.repeat(Math.ceil(length / sample.length)).slice(0, length)
const ENGLISH = 'The build of Package-7 failed at line 42: expected `value` but got null.\n'
const ACCENTS = 'A constru\u00E7\u00E3o n\u00E3o passou: o valor \u00E9 inv\u00E1lido \u2014 veja a se\u00E7\u00E3o 4.\n'
const CHINESE = '\u6784\u5EFA\u5931\u8D25\uFF1A\u7B2C\u56DB\u5341\u4E8C\u884C\u7684\u503C\u65E0\u6548\uFF0C\u8BF7\u68C0\u67E5 token\uFF1A\u5982\u679C\u8FC7\u671F\u5C31\u5237\u65B0\u3002\n'
const KB = 1000
const SIZES = [200, 800, 2 * KB, 3 * KB, 5 * KB, 8 * KB, 10 * KB, 12 * KB]
const mixed = (sample) => (i) => textOf(sample, SIZES[i % SIZES.length])

/**
 * The shapes of a long session: `result` gives the text of a call, `large` more texts at
 * the end. A call of the tiny one is far below the budget.
 */
const SHAPES = {
  'one turn of small calls': { command: 400, result: () => 'y'.repeat(200) },
  'many turns of small calls': { isTurn: true, command: 400, result: () => 'y'.repeat(200) },
  'one turn of tiny calls': { result: () => 'y' },
  'many turns of tiny calls': { isTurn: true, result: () => 'y' },
  'results of 10 KB': { result: () => textOf(ENGLISH, 10 * KB) },
  'mixed results': { result: mixed(ENGLISH) },
  'mixed results with accents': { result: mixed(ACCENTS) },
  'mixed results in Chinese': { result: mixed(CHINESE) },
  'mixed results of a tool without an equivalent': { tool: 'WeirdTool', result: mixed(ACCENTS) },
  // Results below the cut, in one turn that is never dropped: all of their text is kept.
  'kept results of 2 KB of a tool without an equivalent': { tool: 'WeirdTool', result: () => textOf(ACCENTS, 1700) },
  'two results of 4 MB': { result: mixed(ENGLISH), large: [textOf(ENGLISH, 3.8 * MiB), textOf(ENGLISH, 3.8 * MiB)] },
  'two results of 4 MB with accents': { result: mixed(ENGLISH), large: [textOf(ACCENTS, 3.2 * MiB), textOf(ACCENTS, 3.2 * MiB)] },
  'two results of 4 MB in Chinese': { result: mixed(CHINESE), large: [textOf(CHINESE, 1.4 * MiB), textOf(CHINESE, 1.4 * MiB)] },
  'results that start a token without end': { result: () => 'eyJ'.repeat(128 * 1024) },
}
const STEPS = ['preview', 'links', 'import', 'restore']

/** Add the calls of a shape to a transcript of `make-links.js`. */
function addCalls(made, { isTurn = false, tool = 'Bash', command = 2, result, large = [] }, calls) {
  for (let i = 0; i < calls; i++) {
    if (isTurn) made.prompt(`go ${i}`)
    made.call(tool, { command: 'x'.repeat(command) }, result(i))
  }
  for (const text of large) made.call(tool, { command: 'ls' }, text)
  return made
}

/** Run `work` and give its figures with the longest time in which no timer could run. */
async function watched(work) {
  let longestBlockMs = 0
  let last = performance.now()
  const beat = () => {
    const now = performance.now()
    longestBlockMs = Math.max(longestBlockMs, now - last)
    last = now
  }
  const timer = setInterval(beat, 1)
  const cpu = process.cpuUsage()
  const done = await work()
  const { user, system } = process.cpuUsage(cpu)
  beat()
  clearInterval(timer)
  return { code: done.ok ? done.children?.[0].status ?? 'ok' : done.code, cpuMs: Math.round((user + system) / 1000), longestBlockMs: Math.round(longestBlockMs) }
}

/** Do everything before the measured step, and give the step. */
async function prepare(step, t, shape, calls) {
  if (step === 'restore') {
    const setup = await makeRestore(t, { children: [1], transcripts: (at) => {
      const { root, children: [one] } = family(at.project, 1)
      return [root, addCalls(one, shape, calls)]
    } })
    return () => setup.restore({ linkedIds: [localOf(1)] })
  }
  const setup = makeService(t, { transcripts: ({ project }) => [addCalls(plain(project), shape, calls)] })
  if (step === 'preview') return () => setup.preview()
  if (step === 'links') {
    const { candidates: [{ reference }] } = await setup.call('list')
    return () => setup.call('links', { session: reference })
  }
  const { reference, previewToken } = await setup.preview()
  setup.ctx.approval.enqueue('allowed-once')
  return () => setup.call('import', { session: reference, previewToken })
}

/** Measure one call on one session in this process. */
async function measureCall({ shape, calls, step }) {
  const cleanups = []
  try {
    const work = await prepare(step, { after: (undo) => cleanups.push(undo) }, SHAPES[shape], calls)
    return { shape, calls, step, ...await watched(work), peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024) }
  } finally {
    for (const undo of cleanups.reverse()) await undo()
  }
}

const measureApart = (options) => JSON.parse(execFileSync(process.execPath, [`--max-old-space-size=${HEAP_MIB}`, '--expose-gc', fileURLToPath(import.meta.url), JSON.stringify(options)], { encoding: 'utf8' }))

/** More calls of 0.4 MB would need more than `import.budgetBytes`. */
const countsOf = (shape) => (/small|tiny/.test(shape) ? [5000, 20_000] : /without end/.test(shape) ? [100] : /kept/.test(shape) ? [2500, 10_000] : [300, 1250, 5000])
const callFigures = () => Object.keys(SHAPES).flatMap((shape) => countsOf(shape).flatMap((calls) => STEPS.map((step) => measureApart({ shape, calls, step }))))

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
  report.calls = callFigures()
  console.log(JSON.stringify(report, null, 2))
}

// `node --test` loads every file under `test/`, and this one must then do nothing.
if (process.env.NODE_TEST_CONTEXT === undefined) {
  const [, , request] = process.argv
  if (request === undefined) await main()
  else if (request === 'calls') console.log(JSON.stringify({ node: process.version, calls: callFigures() }, null, 2))
  else {
    const options = JSON.parse(request)
    console.log(JSON.stringify(await (options.shape === undefined ? measure(options) : measureCall(options))))
  }
}
