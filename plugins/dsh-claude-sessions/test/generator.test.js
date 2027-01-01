import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { generate, generateScale, REAL_LINE_BYTES, SCENARIO_IDS, TYPE_NAMES } from './fixtures/make-transcript.js'
import './helpers/umask.js'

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

function snapshot(dir) {
  return readAll(dir).map((f) => ({ rel: f.rel, text: f.text })).sort((a, b) => a.rel.localeCompare(b.rel))
}

function idsIn(text) {
  const ids = new Set()
  for (const m of text.matchAll(UUID_RE)) ids.add(m[0])
  for (const m of text.matchAll(LOCAL_RE)) ids.add(m[0])
  return ids
}

test('the generator is byte-identical for the same seed', () => {
  const a = mkdtempSync(join(tmpdir(), 'claude-gen-a-'))
  const b = mkdtempSync(join(tmpdir(), 'claude-gen-b-'))
  try {
    for (const id of SCENARIO_IDS) {
      const ra = generate({ scenario: id, seed: 42, outDir: join(a, id) })
      const rb = generate({ scenario: id, seed: 42, outDir: join(b, id) })
      assert.deepEqual(ra.files, rb.files, `${id}: file list differs`)
      assert.deepEqual(ra.manifest, rb.manifest, `${id}: manifest differs`)
      assert.deepEqual(snapshot(join(a, id)), snapshot(join(b, id)), `${id}: content differs`)
    }
  } finally {
    rmSync(a, { recursive: true, force: true })
    rmSync(b, { recursive: true, force: true })
  }
})

test('every scenario writes at least one file', () => {
  const out = mkdtempSync(join(tmpdir(), 'claude-gen-writes-'))
  try {
    for (const id of SCENARIO_IDS) {
      const res = generate({ scenario: id, seed: 1, outDir: join(out, id) })
      assert.ok(res.files.length > 0, `${id}: no files written`)
      assert.ok(res.manifest.ids.includes(res.transcriptId), `${id}: transcript id not in manifest`)
    }
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})

test('the manifest lists exactly every id the generator made', () => {
  const out = mkdtempSync(join(tmpdir(), 'claude-gen-manifest-'))
  try {
    for (const id of SCENARIO_IDS) {
      const res = generate({ scenario: id, seed: 3, outDir: join(out, id) })
      const fileIds = new Set()
      for (const f of readAll(join(out, id))) {
        for (const x of idsIn(f.text)) fileIds.add(x)
      }
      assert.deepEqual([...fileIds].sort(), [...res.manifest.ids].sort(), `${id}: manifest does not match emitted ids`)
      assert.equal(new Set(res.manifest.ids).size, res.manifest.ids.length, `${id}: duplicate ids in manifest`)
    }
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})

test('a full run emits all 29 line types', () => {
  const out = mkdtempSync(join(tmpdir(), 'claude-gen-types-'))
  try {
    for (const id of SCENARIO_IDS) {
      generate({ scenario: id, seed: 5, outDir: join(out, id) })
    }
    const seen = new Set()
    for (const f of readAll(out)) {
      for (const line of f.text.split('\n')) {
        if (!line.trim()) continue
        try {
          const obj = JSON.parse(line)
          if (obj && typeof obj.type === 'string') seen.add(obj.type)
        } catch { /* invalid-JSON lines are expected fixtures */ }
      }
    }
    for (const t of TYPE_NAMES) assert.ok(seen.has(t), `type "${t}" was never emitted`)
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})

test('--bytes scale mode streams a deterministic, neutral large file', async () => {
  const out = mkdtempSync(join(tmpdir(), 'claude-gen-scale-'))
  try {
    const r1 = await generateScale({ outDir: join(out, 'a'), seed: 9, bytes: 3000 })
    const r2 = await generateScale({ outDir: join(out, 'b'), seed: 9, bytes: 3000 })
    assert.deepEqual(r1.files, r2.files)
    assert.deepEqual(r1.manifest, r2.manifest)
    assert.deepEqual(snapshot(join(out, 'a')), snapshot(join(out, 'b')))
    assert.ok(r1.bytes >= 3000, `scale file too small: ${r1.bytes}`)
    const text = snapshot(join(out, 'a')).map((f) => f.text).join('\n')
    assert.ok(!text.includes('/home/'))
    assert.ok(!/\/Users\/(?!example\/)/.test(text))
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})

test('--line-bytes gives lines of that length on average, with a few long ones', async () => {
  const out = mkdtempSync(join(tmpdir(), 'claude-gen-lines-'))
  try {
    const options = { seed: 9, bytes: 4 * 1024 * 1024, lineBytes: REAL_LINE_BYTES }
    const [one, other] = [await generateScale({ outDir: join(out, 'a'), ...options }), await generateScale({ outDir: join(out, 'b'), ...options })]
    assert.deepEqual(one, other)
    const [{ text }] = snapshot(join(out, 'a'))
    assert.ok(text === snapshot(join(out, 'b'))[0].text)
    const lengths = text.split('\n').slice(0, -1).map((line) => JSON.parse(line) && line.length).sort((a, b) => a - b)
    const mean = one.bytes / lengths.length
    assert.ok(mean > REAL_LINE_BYTES * 0.8 && mean < REAL_LINE_BYTES * 1.2, `mean ${Math.round(mean)}`)
    assert.ok(lengths[lengths.length >> 1] < REAL_LINE_BYTES / 2, 'most lines are short')
    assert.ok(lengths.at(-1) > REAL_LINE_BYTES * 8)
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})
