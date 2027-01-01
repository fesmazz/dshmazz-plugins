import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { buildWorld, environmentOf } from './helpers/journey.js'
import './helpers/umask.js'

// AC-57, INV-1, INV-2, INV-3: the runtime itself refuses a process, a worker, a read
// outside the synthetic folders and a write outside the ledger directory, and the
// whole way of a user still works. Checked with Node 22.24.0 (TV11).

const PLUGIN = fileURLToPath(new URL('..', import.meta.url))
const SCRIPT = fileURLToPath(new URL('./helpers/permission-run.js', import.meta.url))
const FLAG = ['--permission', '--experimental-permission'].find((flag) => process.allowedNodeEnvironmentFlags.has(flag))
const skip = FLAG === undefined && `Node ${process.version} has no permission model, so AC-57 was NOT checked`

function makeWorld(t) {
  const outDir = mkdtempSync(join(tmpdir(), 'claude-permission-'))
  t.after(() => rmSync(outDir, { recursive: true, force: true }))
  mkdirSync(join(outDir, 'world'))
  const world = buildWorld(join(outDir, 'world'))
  const outside = join(dirname(world.root), 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'file'), 'x')
  return { world, outside }
}

const withAncestors = (dir) => (dirname(dir) === dir ? [dir] : [dir, ...withAncestors(dirname(dir))])

/** Run the script with these rights, in an environment with the world only. */
async function runWith(flags, { world, outside }) {
  const above = Object.fromEntries(withAncestors(dirname(world.root)).map((dir) => [dir, statSync(dir)]).map(([dir, { dev, ino }]) => [dir, { dev, ino }]))
  const { stdout } = await promisify(execFile)(process.execPath, [...flags, SCRIPT, JSON.stringify({ world, above, outside })], { env: environmentOf(world), timeout: 30_000 })
  return { above, ...JSON.parse(stdout) }
}

/** Read the code and the world, and the name `.git` in the folders above it; write the ledger directory. */
const rightsFor = ({ root, ledger }) => [
  FLAG,
  ...[PLUGIN, root, ...withAncestors(dirname(root)).map((dir) => join(dir, '.git'))].map((path) => `--allow-fs-read=${path}`),
  ...[ledger, join(ledger, '*')].map((path) => `--allow-fs-write=${path}`),
]

test('the whole way works with a right to read the world and to write the ledger directory only', { skip }, async (t) => {
  const places = makeWorld(t)
  const { steps, sessions, asked, above, refusals } = await runWith(rightsFor(places.world), places)
  assert.deepEqual(steps, ['list', 'links', 'preview', 'import', 'list', 'links', 'restore_links', 'links_read', 'links_read', 'rebuild'])
  assert.equal(sessions, 3, 'the imported Session and two restored ones')
  assert.ok(existsSync(join(places.world.ledger, 'ledger.json')))
  assert.ok(asked >= Object.keys(above).length, 'the ledger looked at every folder above it')
  for (const [what, code] of Object.entries(refusals)) assert.equal(code, 'ERR_ACCESS_DENIED', what)
  assert.deepEqual([existsSync(join(places.outside, 'new')), existsSync(join(places.world.store, 'new'))], [false, false])
})

test('negative control: without the permission model every one of these calls is allowed', async (t) => {
  const places = makeWorld(t)
  const { refusals } = await runWith([], places)
  assert.equal(Object.keys(refusals).length, 8)
  for (const [what, code] of Object.entries(refusals)) assert.equal(code, 'allowed', what)
})

test('negative control: the whole way fails where the ledger directory may not be written', { skip }, async (t) => {
  const places = makeWorld(t)
  const rights = rightsFor(places.world).filter((flag) => !flag.startsWith('--allow-fs-write'))
  await assert.rejects(runWith(rights, places), /Ledger written/)
  assert.equal(existsSync(places.world.ledger), false)
})
