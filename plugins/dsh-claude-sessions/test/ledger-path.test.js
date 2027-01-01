import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeConfig } from '../src/config.js'
import { readLedger, setAside, writeLedgerAtomic } from '../src/ledger-fs.js'
import { ledgerPathFor } from '../src/ledger.js'
import { bendStats, entryFor, makeHome, openLedger, persistenceOf, readFile, spyFs } from './helpers/ledger.js'

// AC-44, AC-07, INV-3: the ledger lies in the DSH data area and never in the
// store, the user Claude folder or a repository, by whatever way it is reached.

const HOME = '/users/demo'
const pathFor = (raw, env = {}) => ledgerPathFor(normalizeConfig(raw, { home: HOME }).config, env, { home: HOME })
const FILES = { readLedger, setAside, writeLedgerAtomic: (path, options) => writeLedgerAtomic(path, 'x', options) }

/** Assert that all three functions refuse `path` and leave `folders` as they are. */
async function assertRefused(at, path, folders = []) {
  const before = folders.map((folder) => readdirSync(folder))
  for (const [name, call] of Object.entries(FILES)) {
    assert.equal((await call(path, { regions: at.regions })).code, 'ledger-path-refused', name)
  }
  assert.deepEqual(folders.map((folder) => readdirSync(folder)), before)
}

// ---- spelling ----

test('the default path follows the data root rule of DSH', () => {
  assert.equal(pathFor({}).value, `${HOME}/.dsh/claude-sessions/ledger.json`)
  assert.equal(pathFor({}, { DSH_HOME: '  ' }).value, `${HOME}/.dsh/claude-sessions/ledger.json`)
  assert.equal(pathFor({}, { DSH_HOME: '/data/dsh/' }).value, '/data/dsh/claude-sessions/ledger.json')
  assert.equal(pathFor({}, { DSH_HOME: '~/dsh' }).value, `${HOME}/dsh/claude-sessions/ledger.json`)
  assert.equal(pathFor({}, { DSH_HOME: '~' }).value, `${HOME}/claude-sessions/ledger.json`)
  assert.equal(pathFor({ 'ledger.path': '/data/own/ledger.json' }, { DSH_HOME: '/data/dsh' }).value, '/data/own/ledger.json')
})

test('a relative root, another file name and a Claude folder are refused by spelling', () => {
  const refused = [
    [{}, { DSH_HOME: 'dsh' }], [{}, { DSH_HOME: './x' }], [{}, { DSH_HOME: '/a\0b' }], [{}, { DSH_HOME: `${HOME}/.claude` }], [{}, { DSH_HOME: `${HOME}/.claude/projects/x` }],
    [{ 'ledger.path': `${HOME}/.bashrc` }], [{ 'ledger.path': '/data/own/' }],
    [{ 'ledger.path': `${HOME}/.claude/ledger.json` }], [{ 'ledger.path': `${HOME}/x/../.claude/projects/k/ledger.json` }],
    [{ 'ledger.path': `${HOME}/.claude/..x/ledger.json` }],
  ]
  for (const [raw, env] of refused) assert.equal(pathFor(raw, env).code, 'ledger-path-refused', JSON.stringify([raw, env]))
  assert.ok(pathFor({ 'ledger.path': `${HOME}/.claude-other/ledger.json` }).ok, 'a sibling with the same start is another folder')
})

// ---- place ----

test('a place inside the store, the user Claude folder or a repository is refused', async (t) => {
  const at = makeHome(t)
  const repo = join(at.home, 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  mkdirSync(join(repo, 'deep', 'er'), { recursive: true })
  const worktree = join(at.home, 'worktree')
  mkdirSync(worktree)
  writeFileSync(join(worktree, '.git'), 'gitdir: elsewhere')
  const places = {
    store: [at.store, 'a'], 'the store itself': [at.userClaude, 'projects'], user: [at.userClaude, 'a'], 'a name with dots': [at.userClaude, '..a'],
    repository: [repo, 'a'], 'deep in a repository': [join(repo, 'deep', 'er'), 'a'], 'the repository itself': [at.home, 'repo'], worktree: [worktree, 'a'],
  }
  for (const [parent, dir] of Object.values(places)) await assertRefused(at, join(parent, dir, 'ledger.json'), [parent])
})

test('a link into a forbidden folder is refused at every level', async (t) => {
  const at = makeHome(t)
  symlinkSync(at.store, join(at.home, 'link'))
  await assertRefused(at, join(at.home, 'link', 'a', 'ledger.json'), [at.store])
  symlinkSync(at.store, at.dir)
  await assertRefused(at, at.file, [at.store])
})

test('the ledger directory may not be a link, wherever it leads', async (t) => {
  const at = makeHome(t)
  const target = join(at.home, 'target')
  mkdirSync(target, { mode: 0o700 })
  symlinkSync(target, at.dir)
  await assertRefused(at, at.file, [target])
  rmSync(at.dir)
  symlinkSync(join(at.home, 'nowhere'), at.dir)
  await assertRefused(at, at.file, [at.home])
})

test('a data root behind a link is used at its real place', async (t) => {
  const at = makeHome(t)
  symlinkSync(at.root, join(at.home, 'dsh-link'))
  assert.ok((await writeLedgerAtomic(join(at.home, 'dsh-link', 'claude-sessions', 'ledger.json'), 'x', { regions: at.regions })).ok)
  assert.ok(existsSync(at.file))
})

test('a protected folder is recognized under another name', async (t) => {
  const at = makeHome(t)
  // The store is configured through a link: its real place counts.
  const real = join(at.home, 'real-store')
  mkdirSync(real)
  symlinkSync(real, join(at.home, 'store-link'))
  const regions = [join(at.home, 'store-link')]
  assert.equal((await writeLedgerAtomic(join(real, 'a', 'ledger.json'), 'x', { regions })).code, 'ledger-path-refused')
  // Two paths, one folder (letter case, a mount).
  const { dev, ino } = await spyFs().fs.promises.stat(at.store)
  const spy = spyFs({ stat: bendStats(at.root, () => ({ dev, ino })) })
  assert.equal((await writeLedgerAtomic(at.file, 'x', { regions: at.regions, fs: spy.fs })).code, 'ledger-path-refused')
  // A store that does not exist yet, plain or behind a link, may not be created here.
  assert.equal((await writeLedgerAtomic(join(at.home, 'later', 'ledger.json'), 'x', { regions: [join(at.home, 'later', '..', 'later')] })).code, 'ledger-path-refused')
  symlinkSync(join(at.home, 'later'), join(at.home, 'later-link'))
  assert.equal((await writeLedgerAtomic(join(at.home, 'later', 'ledger.json'), 'x', { regions: [join(at.home, 'later-link')] })).code, 'ledger-path-refused')
  assert.ok(!existsSync(join(at.home, 'later')))
})

test('a place that cannot be checked is refused', async (t) => {
  const at = makeHome(t)
  const denied = () => Promise.reject(Object.assign(new Error('no'), { code: 'EACCES' }))
  const spy = spyFs({ lstat: (real, path) => (path.endsWith('.git') ? denied() : real(path)) })
  assert.equal((await writeLedgerAtomic(at.file, 'x', { regions: at.regions, fs: spy.fs })).code, 'io-error')
  assert.deepEqual(spy.named('mkdir', 'open'), [])
  for (const options of [undefined, {}, { regions: [] }]) assert.equal((await writeLedgerAtomic(at.file, 'x', options)).code, 'ledger-path-refused')
  for (const path of [undefined, 'ledger.json', join(at.dir, 'other.json'), `${at.dir}/../claude-sessions/ledger.json`, `${at.dir}//ledger.json`]) {
    await assertRefused(at, path)
  }
  assert.ok(!existsSync(at.dir))
})

test('the data root must exist: only the ledger directory is ever created', async (t) => {
  const at = makeHome(t)
  rmSync(at.root, { recursive: true })
  const spy = spyFs()
  const result = await openLedger(at, { backend: spy.fs }).recordContinuation(entryFor(1))
  assert.equal(result.code, 'ledger-write-failed')
  assert.ok(!existsSync(at.root))
  assert.deepEqual(spy.named('mkdir'), [])

  mkdirSync(at.root)
  assert.ok((await openLedger(at, { backend: spy.fs }).recordContinuation(entryFor(1))).ok)
  assert.deepEqual(spy.named('mkdir').map(({ args }) => args), [[at.dir, { mode: 0o700 }]])
})

// ---- changes between two writes and inside one ----

test('a repository that appears later stops the next write', async (t) => {
  const at = makeHome(t)
  const ledger = openLedger(at)
  assert.ok((await ledger.recordContinuation(entryFor(1))).ok)
  mkdirSync(join(at.home, '.git'))
  assert.equal((await ledger.recordContinuation(entryFor(2))).code, 'ledger-path-refused')
  rmSync(join(at.home, '.git'), { recursive: true })
  assert.deepEqual(readFile(at).entries, [entryFor(1)])
  // Off for this run, and said so; a new run checks again.
  assert.equal((await ledger.recordContinuation(entryFor(2))).code, 'ledger-path-refused')
  assert.equal((await ledger.rebuildLedger({ persistence: await persistenceOf([]) })).code, 'ledger-path-refused')
  const view = await ledger.continuedIn({ persistence: await persistenceOf([]) }, [])
  assert.deepEqual([view.state, view.warnings], ['off', ['ledger-path-refused']])
  assert.ok((await openLedger(at).recordContinuation(entryFor(2))).ok)
})

test('a place that cannot be checked now is refused now, not for the run', async (t) => {
  const at = makeHome(t)
  let isBroken = true
  const denied = () => Promise.reject(Object.assign(new Error('no'), { code: 'EIO' }))
  const spy = spyFs({ lstat: (real, path) => (isBroken && path.endsWith('.git') ? denied() : real(path)) })
  const ledger = openLedger(at, { backend: spy.fs })
  assert.equal((await ledger.recordContinuation(entryFor(1))).code, 'ledger-write-failed')
  const view = await ledger.continuedIn({ persistence: await persistenceOf([]) }, [])
  assert.deepEqual([view.state, view.warnings], ['unreadable', ['io-error']])
  assert.ok(!existsSync(at.dir))
  isBroken = false
  assert.ok((await ledger.recordContinuation(entryFor(1))).ok)
})

test('a directory swapped for a link during the write gets no ledger', async (t) => {
  const at = makeHome(t)
  mkdirSync(at.dir, { mode: 0o700 })
  const swap = () => {
    renameSync(at.dir, `${at.dir}-old`)
    symlinkSync(at.store, at.dir)
  }
  const spy = spyFs({ open: async (real, ...args) => { const handle = await real(...args); swap(); return handle } })
  assert.equal((await writeLedgerAtomic(at.file, 'x', { regions: at.regions, fs: spy.fs })).code, 'ledger-path-refused')
  assert.deepEqual(readdirSync(at.store), [])
  assert.deepEqual(spy.named('rename'), [])
})

test('a directory or a temp file swapped for another one stops the write', async (t) => {
  const swaps = {
    directory: (at) => { renameSync(at.dir, `${at.dir}-old`); mkdirSync(at.dir, { mode: 0o700 }) },
    'temp file': (at, temp) => { renameSync(temp, `${temp}-old`); writeFileSync(temp, 'forged') },
  }
  for (const [name, swap] of Object.entries(swaps)) {
    const at = makeHome(t)
    mkdirSync(at.dir, { mode: 0o700 })
    const spy = spyFs({ open: async (real, ...args) => { const handle = await real(...args); swap(at, args[0]); return handle } })
    assert.equal((await writeLedgerAtomic(at.file, 'x', { regions: at.regions, fs: spy.fs })).ok, false, name)
    assert.ok(!existsSync(at.file), name)
  }
})

// ---- configuration ----

test('a configured path is refused at load and the ledger is off', async (t) => {
  const at = makeHome(t)
  symlinkSync(at.store, join(at.home, 'link'))
  const raw = { 'ledger.path': join(at.home, 'link', 'ledger.json') }
  const { config, warnings } = normalizeConfig(raw, { home: at.home, realpath: realpathSync })
  assert.ok(warnings.some((warning) => warning.startsWith('ledger-path-refused')))
  assert.equal(config['ledger.enabled'], false)
  // Without the check at load, the first use refuses it.
  assert.equal((await openLedger(at, { config: raw }).recordContinuation(entryFor(1))).code, 'ledger-path-refused')
  assert.deepEqual(readdirSync(at.store), [])
})

test('a ledger that is switched off touches nothing', async (t) => {
  const at = makeHome(t)
  const spy = spyFs()
  const ledger = openLedger(at, { backend: spy.fs, config: { 'ledger.enabled': false } })
  const persistence = await persistenceOf([])
  assert.equal((await ledger.recordContinuation(entryFor(1))).value.recorded, false)
  assert.equal((await ledger.rebuildLedger({ persistence })).ok, false)
  assert.deepEqual(await ledger.continuedIn({ persistence }, []), { state: 'off', discarded: 0, mismatched: 0, warnings: [], continued: {} })
  assert.deepEqual(spy.calls, [])
})
