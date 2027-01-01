import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { uuidOf } from './fixtures/make-links.js'
import { buildWorld, inEnvironment, startPlugin, travel } from './helpers/journey.js'
import { plain, writeTranscript } from './helpers/service.js'
import './helpers/umask.js'

// AC-32, T-41: the plugin keeps no cache and no index. The name of this file is
// from the time when a cache was planned; it now checks that there is none.

function makeWorld(t) {
  const outDir = mkdtempSync(join(tmpdir(), 'claude-cache-'))
  t.after(() => rmSync(outDir, { recursive: true, force: true }))
  return buildWorld(outDir)
}

/** Everything below `root`: path to kind, mode, times and content. */
function snapshot(root) {
  const found = {}
  const look = (path) => {
    const stats = lstatSync(path)
    const entry = { inode: stats.ino, mode: stats.mode, changed: stats.ctimeMs, modified: stats.mtimeMs }
    if (stats.isSymbolicLink()) entry.target = readlinkSync(path)
    if (stats.isFile()) entry.content = readFileSync(path, 'utf8')
    found[relative(root, path)] = entry
    if (stats.isDirectory()) readdirSync(path).forEach((name) => look(join(path, name)))
  }
  look(root)
  return found
}

/** The paths that are new, gone or different. */
function differences(before, after) {
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])]
  return paths.filter((path) => JSON.stringify(before[path]) !== JSON.stringify(after[path])).sort()
}

test('the whole way leaves the ledger and nothing else', async (t) => {
  const world = makeWorld(t)
  const before = snapshot(world.root)
  await inEnvironment(world, () => travel(world))
  // The data root itself changed, because it got a new entry.
  assert.deepEqual(differences(before, snapshot(world.root)), ['dsh', 'dsh/claude-sessions', 'dsh/claude-sessions/ledger.json'])
})

test('a list, a links report and a preview leave nothing, also when they are refused', async (t) => {
  const world = makeWorld(t)
  const before = snapshot(world.root)
  await inEnvironment(world, async () => {
    const { openPlain, call } = startPlugin(world)
    const agent = await openPlain()
    const { value: { candidates } } = await call(agent, 'list')
    for (const { reference } of candidates) {
      assert.equal((await call(agent, 'links', { session: reference })).value.ok, true)
      assert.equal((await call(agent, 'preview', { session: reference })).value.ok, true)
    }
    const session = candidates[0].reference
    assert.equal((await call(agent, 'preview', { session, cwd: join(world.floor, 'missing') })).value.previewToken, null)
    assert.equal((await call(agent, 'import', { session, previewToken: 'x'.repeat(22) })).value.code, 'stale-preview')
  })
  assert.deepEqual(differences(before, snapshot(world.root)), [])
})

test('nothing is remembered of the store: each list reads it again', async (t) => {
  const world = makeWorld(t)
  await inEnvironment(world, async () => {
    const { openPlain, call } = startPlugin(world)
    const agent = await openPlain()
    const ids = async () => (await call(agent, 'list')).value.candidates.map(({ transcriptId }) => transcriptId).sort()
    assert.deepEqual(await ids(), [0, 1, 2].map(uuidOf).sort())
    const added = writeTranscript(world.store, plain(world.project, 3))
    assert.deepEqual(await ids(), [0, 1, 2, 3].map(uuidOf).sort())
    rmSync(added)
    assert.deepEqual(await ids(), [0, 1, 2].map(uuidOf).sort())
  })
})

test('negative control: the snapshot shows a new file, a changed one and a removed one', (t) => {
  const world = makeWorld(t)
  const before = snapshot(world.root)
  writeFileSync(join(world.store, 'index.json'), '{}')
  writeFileSync(join(world.project, 'CLAUDE.md'), 'changed')
  rmSync(join(world.project, 'docs', 'style.md'))
  const changed = differences(before, snapshot(world.root))
  for (const path of ['owner/.claude/projects/index.json', 'work/app/CLAUDE.md', 'work/app/docs/style.md']) assert.ok(changed.includes(path), path)
})
