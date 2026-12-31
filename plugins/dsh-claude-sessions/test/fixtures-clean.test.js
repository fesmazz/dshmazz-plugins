import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generate, SCENARIO_IDS } from './fixtures/make-transcript.js'
import { scan, scanText } from '../scripts/check-hygiene.js'
import './helpers/umask.js'

// AC-34: the generator's text and ids are neutral, and the repository tree
// holds no personal path shape, no foreign uuid and no token shape.

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g
const LOCAL_RE = /\blocal_[0-9a-f]{6,64}\b/g

function readAll(dir) {
  const out = []
  const walk = (d) => {
    for (const entry of readdirSync(d)) {
      const p = join(d, entry)
      if (statSync(p).isDirectory()) walk(p)
      else out.push({ rel: relative(dir, p), text: readFileSync(p, 'utf8') })
    }
  }
  walk(dir)
  return out
}

test('generator text is neutral and every id is in the manifest (AC-34)', () => {
  const out = mkdtempSync(join(tmpdir(), 'claude-fixtures-'))
  try {
    for (const id of SCENARIO_IDS) {
      const dir = join(out, id)
      const res = generate({ scenario: id, seed: 7, outDir: dir })
      assert.ok(res.files.length > 0, `${id} wrote no files`)
      const manifestIds = new Set(res.manifest.ids)
      const neutral = id !== 'G25' // G25 deliberately builds token shapes at run time
      for (const { rel, text } of readAll(dir)) {
        if (neutral) {
          assert.ok(!text.includes('/home/'), `${id}: /home/ in ${rel}`)
          assert.ok(!/\/Users\/(?!example\/)/.test(text), `${id}: personal path in ${rel}`)
          assert.ok(!text.includes('@'), `${id}: @ in ${rel}`)
          // Token, e-mail, /home/ and /Users/ shapes are all checked by the
          // shared scanner; a literal "sk-" would falsely match "task-notification".
          assert.deepEqual(scanText(text, rel, { skipIds: true }), [], `${id}: shape finding in ${rel}`)
        }
        for (const m of text.matchAll(UUID_RE)) {
          assert.ok(manifestIds.has(m[0]), `${id}: uuid not in manifest: ${m[0]}`)
        }
        for (const m of text.matchAll(LOCAL_RE)) {
          assert.ok(manifestIds.has(m[0]), `${id}: local id not in manifest: ${m[0]}`)
        }
      }
    }
    // G25 proves token shapes are built at run time, in the temp store only.
    const g25 = readAll(join(out, 'G25')).map((f) => f.text).join('\n')
    assert.match(g25, /(?:sk|pk|ghp|gho|xox[baprs]|AIza)[-_][A-Za-z0-9]{10,}/)
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})

test('the scanner has a negative control that flags planted ids and shapes', () => {
  const planted = [
    'uuid ' + '123e4567-e89b-12d3-a456-42661417' + '4000',
    'token ' + 'sk' + '-' + 'a'.repeat(16),
    'home ' + '/' + 'home' + '/' + 'user',
    'mail ' + 'a' + '@' + 'b' + '.com',
  ].join(' ')
  const kinds = new Set(scanText(planted, 'planted').map((f) => f.kind))
  for (const kind of ['uuid', 'token', 'home-path', 'email']) {
    assert.ok(kinds.has(kind), `negative control missed ${kind}`)
  }
})

test('the repository tree scan finds no personal path, foreign uuid or token shape (AC-34)', () => {
  const DOCS_ROOT = fileURLToPath(new URL('../../../docs/claude-sessions', import.meta.url))
  assert.deepEqual([...scan(PLUGIN_ROOT), ...scan(DOCS_ROOT)], [])
})
