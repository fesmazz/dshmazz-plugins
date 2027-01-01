import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { chmodSync, readFileSync, readdirSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSeam } from '../src/store-fs.js'
import { buildWorld, inEnvironment, travel } from './helpers/journey.js'
import { watchWrites } from './helpers/write-watch.js'
import './helpers/umask.js'

// INV-2 / INV-3 / AC-07 (threat model) and transcript-reader.md criterion 1:
// `store-fs.js` is the only `src/` module importing `node:fs` for reading, it
// exposes only the listed read functions and passes no write flag. The second
// importer, `ledger-fs.js`, writes the ledger and creates its directory, and
// nothing else under `src/` creates one. The runtime part watches the seam's own
// operations, and the whole way of a user from the list to a restore.

const SRC = new URL('../src', import.meta.url).pathname
// Built at run time so the source carries no uuid-shaped literal (AC-34).
const id = `${'a'.repeat(8)}-${'b'.repeat(4)}-${'c'.repeat(4)}-${'d'.repeat(4)}-${'e'.repeat(12)}`

// ---------------------------------------------------------------------------
// Static helpers
// ---------------------------------------------------------------------------

function srcFiles() {
  return readdirSync(SRC).filter((entry) => entry.endsWith('.js'))
}

function importSpecifiers(text) {
  const re = /(?:import\s+(?:[^'"`]*?\s+from\s+)?|require\s*\(\s*)['"`]([^'"`]+)['"`]/g
  return [...text.matchAll(re)].map((match) => match[1])
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
}

const FORBIDDEN_WRITE = [
  'writeFile', 'writeFileSync', 'writev', 'writevSync', 'write', 'writeSync',
  'appendFile', 'appendFileSync', 'rename', 'renameSync', 'unlink', 'unlinkSync',
  'rm', 'rmSync', 'rmdir', 'rmdirSync', 'mkdir', 'mkdirSync',
  'copyFile', 'copyFileSync', 'symlink', 'symlinkSync', 'link', 'linkSync',
  'truncate', 'truncateSync', 'chmod', 'chmodSync', 'chown', 'chownSync',
  'utimes', 'utimesSync', 'createWriteStream', 'openSync',
  'O_WRONLY', 'O_RDWR', 'O_APPEND', 'O_CREAT', 'O_TRUNC', 'O_EXCL',
]

const SEAM_KEYS = ['open', 'read', 'close', 'stat', 'lstat', 'fstat', 'readdir', 'realpath', 'registerProject', 'candidate']

// ---------------------------------------------------------------------------
// Static checks
// ---------------------------------------------------------------------------

test('exactly store-fs.js and ledger-fs.js import node:fs in src/', () => {
  const importers = srcFiles().filter((file) => {
    const specifiers = importSpecifiers(readFileSync(join(SRC, file), 'utf8'))
    return specifiers.some((spec) => /^(node:)?fs(\/promises)?$/.test(spec))
  })
  assert.deepEqual(importers.sort(), ['ledger-fs.js', 'store-fs.js'])
})

test('store-fs.js references no write-capable identifier or write flag', () => {
  const code = stripComments(readFileSync(join(SRC, 'store-fs.js'), 'utf8'))
  const found = FORBIDDEN_WRITE.filter((word) => new RegExp(`\\b${word}\\b`).test(code))
  assert.deepEqual(found, [], `forbidden write identifiers found: ${JSON.stringify(found)}`)
})

test('the only directory creation under src/ is the ledger directory', () => {
  const creators = srcFiles().filter((file) => {
    const code = stripComments(readFileSync(join(SRC, file), 'utf8'))
    return /\bmkdir(Sync)?\b/.test(code)
  })
  assert.deepEqual(creators, ['ledger-fs.js'], `unexpected directory creation in: ${JSON.stringify(creators)}`)
})

test('ledger-fs.js writes only to names built from the ledger directory', () => {
  const code = stripComments(readFileSync(join(SRC, 'ledger-fs.js'), 'utf8'))
  const calls = FORBIDDEN_WRITE.filter((word) => !word.startsWith('O_')).flatMap((word) => [...code.matchAll(new RegExp(`\\w+\\.${word}\\(.*`, 'g'))].map(([line]) => line))
  assert.deepEqual(calls.map((line) => line.slice(0, line.indexOf('(') + 1)).sort(), [
    'api.mkdir(', 'api.rename(', 'api.rename(', 'api.unlink(', 'handle.writeFile(',
  ])
  for (const line of calls) {
    assert.match(line, /^(api\.mkdir\(dir, \{ mode: 0o700 \}\)|api\.rename\((temp|join\(place\.dir, LEDGER_FILE\)), join\(place\.dir, |api\.unlink\(temp\)|handle\.writeFile\(text, 'utf8'\))/)
  }
  assert.ok(!/recursive|\bfs\.\w+\(/.test(code), 'a recursive or a direct call')
})

test('createSeam exposes exactly the listed read functions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'seam-static-'))
  try {
    const seam = createSeam({ store: dir, userClaude: join(dir, 'userClaude') })
    assert.deepEqual(Object.keys(seam).sort(), [...SEAM_KEYS].sort())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Runtime write-path spy
// ---------------------------------------------------------------------------

const WRITE_CAPABLE = [
  'writeFile', 'appendFile', 'rename', 'unlink', 'mkdir', 'rm', 'rmdir',
  'copyFile', 'symlink', 'link', 'truncate', 'utimes', 'chmod', 'chown', 'createWriteStream',
  'writeFileSync', 'appendFileSync', 'renameSync', 'unlinkSync', 'mkdirSync',
  'rmSync', 'rmdirSync', 'copyFileSync', 'symlinkSync', 'linkSync', 'truncateSync',
  'utimesSync', 'chmodSync', 'chownSync',
]

/** Wrap the real fs so every write-capable call is recorded (and refused). */
function makeWriteSpy() {
  const calls = []
  const backend = {
    constants: fs.constants,
    promises: { ...fs.promises },
  }
  // Descriptor ops the seam uses (callback forms) delegate to the real fs.
  backend.open = (path, flags, cb) => {
    calls.push({ name: 'open', path, flags })
    return fs.open(path, flags, cb)
  }
  backend.read = (fd, buffer, offset, length, position, cb) => fs.read(fd, buffer, offset, length, position, cb)
  backend.close = (fd, cb) => fs.close(fd, cb)
  backend.fstat = (fd, cb) => fs.fstat(fd, cb)

  const refuse = (name) => (...args) => {
    calls.push({ name, args })
    throw new Error(`refused write call ${name}`)
  }
  for (const name of WRITE_CAPABLE) {
    if (name.endsWith('Sync')) backend[name] = refuse(name)
    else {
      backend[name] = refuse(name)
      backend.promises[name] = refuse(name)
    }
  }
  return { backend, calls }
}

function writeCalls(calls) {
  return calls.filter((call) => WRITE_CAPABLE.includes(call.name))
}

test('the seam performs only read-only calls against a synthetic store', async () => {
  const root = mkdtempSync(join(tmpdir(), 'seam-ro-'))
  const store = join(root, 'store')
  const userClaude = join(root, 'userClaude')
  const folder = join(store, 'token-service')
  mkdirSync(join(folder, id), { recursive: true })
  mkdirSync(userClaude, { recursive: true })
  writeFileSync(join(folder, `${id}.jsonl`), '{"type":"summary"}\n')
  writeFileSync(join(folder, id, 'custom-title.json'), '{"customTitle":"t"}')
  writeFileSync(join(userClaude, 'CLAUDE.md'), '# readme\n')

  const { backend, calls } = makeWriteSpy()
  const seam = createSeam({ store, userClaude, toolResults: false, fs: backend })

  try {
    const listed = await seam.readdir('store', [])
    assert.ok(listed.ok && listed.value.includes('token-service'))
    const statRes = await seam.stat('store', ['token-service', `${id}.jsonl`])
    assert.ok(statRes.ok && statRes.value.isFile())
    const opened = await seam.open('store', ['token-service', `${id}.jsonl`])
    assert.ok(opened.ok)
    const buf = Buffer.alloc(64)
    const readRes = await seam.read(opened.value.fd, buf, 0, 64, 0)
    assert.ok(readRes.ok && readRes.value.bytesRead > 0)
    assert.ok((await seam.close(opened.value.fd)).ok)
    assert.ok((await seam.open('userClaude', ['CLAUDE.md'])).ok)
    assert.ok((await seam.realpath('store', ['token-service'])).ok)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  assert.deepEqual(writeCalls(calls), [], `write calls observed: ${JSON.stringify(writeCalls(calls))}`)

  const writeFlagMask = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_EXCL
  const opens = calls.filter((call) => call.name === 'open')
  assert.ok(opens.length > 0)
  for (const call of opens) {
    assert.equal(call.flags & writeFlagMask, 0, `open used a write flag: ${call.flags}`)
    assert.ok(call.flags & (fs.constants.O_NOFOLLOW ?? 0) || call.flags === 0, 'expected O_NOFOLLOW')
  }
})

test('negative control: a write into the store is reported', async () => {
  const root = mkdtempSync(join(tmpdir(), 'seam-ro-neg-'))
  const store = join(root, 'store')
  const folder = join(store, 'token-service')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, `${id}.jsonl`), '{"type":"summary"}\n')

  const { backend, calls } = makeWriteSpy()
  // A hostile test double that writes into the synthetic store during open.
  const hostile = {
    constants: backend.constants,
    promises: backend.promises,
    read: backend.read,
    close: backend.close,
    fstat: backend.fstat,
    open: (path, flags, cb) => {
      // Records (and refuses) a write, then would open: the write fails open.
      backend.promises.writeFile(join(store, 'planted.jsonl'), 'x')
      backend.open(path, flags, cb)
    },
  }
  const seam = createSeam({ store, userClaude: join(root, 'userClaude'), fs: hostile })
  try {
    const result = await seam.open('store', ['token-service', `${id}.jsonl`])
    assert.equal(result.ok, false) // the hostile write fails the open
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  assert.ok(writeCalls(calls).length > 0, 'expected the write-path spy to report the write')
})

// ---------------------------------------------------------------------------
// The whole plugin: list, preview, import, restore, read and rebuild
// ---------------------------------------------------------------------------

/** A world whose store and user Claude folder allow no write. */
function makeReadOnlyWorld(t) {
  const outDir = mkdtempSync(join(tmpdir(), 'claude-journey-'))
  const world = buildWorld(outDir)
  const setModes = (dir, fileMode, dirMode) => {
    chmodSync(dir, 0o755)
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) setModes(path, fileMode, dirMode)
      else chmodSync(path, fileMode)
    }
    chmodSync(dir, dirMode)
  }
  setModes(world.userClaude, 0o444, 0o555)
  t.after(() => {
    setModes(world.userClaude, 0o644, 0o755)
    rmSync(outDir, { recursive: true, force: true })
  })
  return world
}

const isBelow = (dir, path) => typeof path === 'string' && (path === dir || path.startsWith(`${dir}/`))

test('from the list to a restore the only writes and the only mkdir are those of the ledger', async (t) => {
  const world = makeReadOnlyWorld(t)
  const calls = watchWrites(t)
  await inEnvironment(world, () => travel(world))
  const places = calls.flatMap(({ name, paths }) => paths.map((path) => [name, path]))
  assert.deepEqual(places.filter(([, path]) => !isBelow(world.ledger, path)), [])
  assert.deepEqual(places.filter(([name]) => name === 'mkdir'), [['mkdir', world.ledger]])
  // The import and the rebuild: a file under a name of its own, then a rename.
  assert.deepEqual([...new Set(calls.map(({ name }) => name))].sort(), ['mkdir', 'open', 'rename'])
})

test('without the ledger the whole way writes nothing', async (t) => {
  const world = makeReadOnlyWorld(t)
  const calls = watchWrites(t)
  const { steps } = await inEnvironment(world, () => travel(world, { config: { 'ledger.enabled': false } }))
  assert.ok(steps.some(({ name }) => name === 'restore_links'))
  assert.deepEqual(calls, [])
})

test('negative control: the watch sees a write by every way to import it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-watch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const calls = watchWrites(t)
  const file = join(dir, 'planted')
  const promises = await import('node:fs/promises')
  const named = await import('node:fs')
  const writes = {
    default: () => fs.writeFileSync(file, 'x'),
    named: () => named.appendFileSync(file, 'x'),
    promises: () => promises.writeFile(file, 'x'),
    handle: async () => (await fs.promises.open(file, 'a')).close(),
    descriptor: () => fs.closeSync(fs.openSync(file, fs.constants.O_RDWR)),
  }
  for (const [way, write] of Object.entries(writes)) {
    calls.length = 0
    await write()
    assert.deepEqual(calls[0]?.paths, [file], way)
  }
  calls.length = 0
  fs.closeSync(fs.openSync(file, 'r'))
  assert.deepEqual(calls, [], 'a read is no write')
})
