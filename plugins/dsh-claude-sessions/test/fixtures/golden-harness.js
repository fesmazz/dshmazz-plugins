/**
 * Golden harness for the normalized-session goldens (plan section 4 "Golden
 * normalized models"; context-reconstruction.md 9 rule 7).
 *
 * `buildModelForScenario` runs the whole pipeline (generator → read seam →
 * store → scan → `selectChain` → `buildModel`) for one synthetic scenario and
 * returns the `NormalizedSession`, with `source.mtimeMs` normalized to 0 so the
 * golden stays byte-stable across runs (the plan's goldens carry "no mtimeMs").
 * `updateGoldens` rewrites `test/fixtures/golden/<scenario>.model.json`.
 *
 * This is test-only code (it may use `node:fs`). Nothing here runs `claude`,
 * reads credentials or touches a real transcript.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generate } from './make-transcript.js'
import { createSeam } from '../../src/store-fs.js'
import { createStore } from '../../src/store.js'
import { normalizeConfig } from '../../src/config.js'
import { selectChain } from '../../src/context.js'
import { buildModel } from '../../src/normalize.js'

/** The scenarios WP-13 owns golden models for; WP-14 adds the budget, title,
 * sidecar, image and redaction scenarios. */
export const GOLDEN_SCENARIOS = [
  'G01', 'G02', 'G03', 'G04', 'G05', 'G06', 'G07', 'G08', 'G09', 'G10', 'G11',
  'G12', 'G13', 'G14', 'G15', 'G16', 'G17', 'G18', 'G19', 'G20', 'G21', 'G22',
  'G23', 'G24', 'G25', 'G26', 'G27',
]

export const GOLDEN_DIR = join(dirname(fileURLToPath(import.meta.url)), 'golden')

/**
 * Build the normalized model for one scenario with the default config and
 * default `import.noticeKinds`. `mtimeMs` is normalized to 0 for determinism.
 * @returns {Promise<object>}
 */
export async function buildModelForScenario(scenario, { seed = 1, opts = {}, config = {} } = {}) {
  const out = mkdtempSync(join(tmpdir(), 'claude-golden-'))
  try {
    const g = generate({ scenario, seed, outDir: out })
    const seam = createSeam({ store: out, userClaude: join(out, '..', 'uc'), toolResults: normalizeConfig(config).config['reader.readSidecars'] === true })
    const normalized = normalizeConfig(config).config
    const store = createStore({ seam, config: normalized })
    const ref = { folderKey: g.folderKey, transcriptId: g.transcriptId }
    const scan = await store.scan(ref, {})
    if (!scan.ok) throw new Error(`${scenario}: scan failed: ${scan.code}`)
    const selection = selectChain(scan.value, {})
    if (!selection.ok) throw new Error(`${scenario}: selectChain failed: ${selection.code}`)
    const model = await buildModel(store, ref, scan.value, selection.value, opts)
    if (!model.ok) throw new Error(`${scenario}: buildModel failed: ${model.code}: ${model.message}`)
    model.value.source.mtimeMs = 0
    return model.value
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}

/** Write one golden model (stable key order comes from insertion order). */
export function writeGolden(scenario, model) {
  mkdirSync(GOLDEN_DIR, { recursive: true })
  writeFileSync(join(GOLDEN_DIR, `${scenario}.model.json`), `${JSON.stringify(model, null, 2)}\n`, 'utf8')
}

/** Read a committed golden model. */
export function readGolden(scenario) {
  return JSON.parse(readFileSync(join(GOLDEN_DIR, `${scenario}.model.json`), 'utf8'))
}

/** Rewrite every WP-13 golden model. */
export async function updateGoldens() {
  for (const scenario of GOLDEN_SCENARIOS) {
    const model = await buildModelForScenario(scenario)
    writeGolden(scenario, model)
  }
}

/**
 * Run the pipeline over hand-written transcript lines (for unit tests). Writes
 * the lines to a temp store, scans, selects and normalizes, then cleans up.
 * @param {object[]} lines - transcript line objects (JSONL rows).
 * @param {{transcriptId?: string, opts?: object, config?: object, sidecars?: object}} [opts]
 *   `sidecars` maps a store-relative name (e.g. `tool-results/out.txt`) to file
 *   content; `config` overrides the normalized plugin config (e.g. the
 *   `reader.readSidecars` flag).
 * @returns {Promise<object>} a `Result<NormalizedSession>`.
 */
export async function runLines(lines, { transcriptId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', opts = {}, config = {}, sidecars = {} } = {}) {
  const out = mkdtempSync(join(tmpdir(), 'claude-lines-'))
  try {
    const folderKey = 'demo'
    mkdirSync(join(out, folderKey), { recursive: true })
    writeFileSync(join(out, folderKey, `${transcriptId}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8')
    for (const [sub, content] of Object.entries(sidecars)) {
      const abs = join(out, folderKey, transcriptId, sub)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, content, 'utf8')
    }
    const seam = createSeam({ store: out, userClaude: join(out, '..', 'uc'), toolResults: normalizeConfig(config).config['reader.readSidecars'] === true })
    const normalized = normalizeConfig(config).config
    const store = createStore({ seam, config: normalized })
    const ref = { folderKey, transcriptId }
    const scan = await store.scan(ref, {})
    if (!scan.ok) return scan
    const selection = selectChain(scan.value, {})
    if (!selection.ok) return selection
    return await buildModel(store, ref, scan.value, selection.value, opts)
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}
