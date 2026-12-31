import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { constants } from 'node:fs'
import { join } from 'node:path'
import { readLedger, setAside, writeLedgerAtomic } from '../src/ledger-fs.js'
import * as ledgerFs from '../src/ledger-fs.js'
import { hasCode } from '../src/codes.js'
import { parseLedger, serializeLedger } from '../src/ledger.js'
import { CLOCK, NOW, bendStats, entryFor, makeHome, openLedger, persistenceOf, readFile, spyFs } from './helpers/ledger.js'

// AC-44, T-51: the file is private, bounded and replaced as a whole; a file that
// is not plainly ours is refused, set aside and never followed.

const modeOf = (path) => lstatSync(path).mode & 0o777
const sessionsIn = (at) => readFile(at).entries.map(({ session }) => session)

/** A home with a ledger directory and, with `text`, a ledger file. */
function withFile(t, text) {
  const at = makeHome(t)
  mkdirSync(at.dir, { mode: 0o700 })
  if (text !== undefined) writeFileSync(at.file, text, { mode: 0o600 })
  return at
}

const ledgerText = (...entries) => serializeLedger(entries, { nowMs: CLOCK }).text

// ---- write ----

test('the module exports three functions and its codes are registered', () => {
  assert.deepEqual(Object.keys(ledgerFs).sort(), ['readLedger', 'setAside', 'writeLedgerAtomic'])
  for (const code of ['ledger-path-refused', 'ledger-place-unsafe', 'ledger-untrusted', 'ledger-corrupt', 'ledger-write-failed', 'ledger-discarded', 'ledger-mismatch']) {
    assert.ok(hasCode(code), code)
  }
})

test('the first record creates a private directory and file', async (t) => {
  const at = makeHome(t)
  const result = await openLedger(at).recordContinuation(entryFor(1))
  assert.deepEqual(result, { ok: true, value: { recorded: true, entries: 1, dropped: 0, discarded: 0, warnings: [] } })
  assert.equal(modeOf(at.dir), 0o700)
  assert.equal(modeOf(at.file), 0o600)
  assert.deepEqual(readdirSync(at.dir), ['ledger.json'])
  assert.deepEqual(readFile(at), { v: 1, updatedAtMs: CLOCK, entries: [entryFor(1)] })
})

test('a write opens a new random temp file exclusively, syncs it and renames it', async (t) => {
  const at = withFile(t)
  const order = []
  const spy = spyFs({
    open: async (real, ...args) => {
      const handle = await real(...args)
      const sync = handle.sync.bind(handle)
      handle.sync = () => { order.push('sync'); return sync() }
      return handle
    },
    rename: (real, ...args) => { order.push('rename'); return real(...args) },
  })
  for (let i = 0; i < 2; i++) assert.ok((await writeLedgerAtomic(at.file, 'x', { regions: at.regions, fs: spy.fs })).ok)
  const opens = spy.named('open')
  assert.equal(new Set(opens.map(({ args }) => args[0])).size, 2)
  for (const { args: [path, flags, mode] } of opens) {
    assert.match(path.slice(at.dir.length), /^\/ledger\.json\.[0-9a-f]{16}\.tmp$/)
    for (const flag of ['O_WRONLY', 'O_CREAT', 'O_EXCL', 'O_NOFOLLOW']) assert.ok(flags & constants[flag], flag)
    assert.equal(flags & constants.O_TRUNC, 0)
    assert.equal(mode, 0o600)
  }
  assert.deepEqual(spy.named('rename').map(({ args }) => args), opens.map(({ args }) => [args[0], at.file]))
  assert.deepEqual(order, ['sync', 'rename', 'sync', 'rename'])
})

test('a crash or a failure after the temp write leaves the old file', async (t) => {
  const at = withFile(t, ledgerText(entryFor(1)))
  const before = readFileSync(at.file, 'utf8')
  const crash = spyFs({ rename: () => { throw new Error('crash') } })
  const result = await openLedger(at, { backend: crash.fs }).recordContinuation(entryFor(2))
  assert.equal(result.code, 'ledger-write-failed')
  assert.equal(readFileSync(at.file, 'utf8'), before)
  assert.deepEqual(readdirSync(at.dir), ['ledger.json'], 'the temp file was left behind')

  // A real crash cannot clean up; a left temp file does not disturb the next write.
  writeFileSync(join(at.dir, 'ledger.json.0123456789abcdef.tmp'), '{"v":1,', { mode: 0o600 })
  assert.ok((await openLedger(at).recordContinuation(entryFor(2))).ok)
  assert.equal(readFile(at).entries.length, 2)
})

test('every file call names the ledger directory or only looks', async (t) => {
  const at = withFile(t, '{torn')
  const spy = spyFs()
  assert.ok((await openLedger(at, { backend: spy.fs }).recordContinuation(entryFor(1))).ok)
  const looks = new Set(['realpath', 'lstat', 'stat', 'readdir'])
  const acts = spy.calls.filter(({ name }) => !looks.has(name))
  assert.deepEqual([...new Set(acts.map(({ name }) => name))].sort(), ['open', 'rename'])
  assert.ok(spy.named('readdir').every(({ args }) => args[0] === at.dir))
  for (const { args } of acts) {
    for (const path of args.filter((arg) => typeof arg === 'string')) {
      assert.match(path.slice(at.dir.length), /^\/ledger\.json(\.corrupt|\.[0-9a-f]{16}\.tmp)?$/, path)
    }
  }
})

// ---- refused files ----

test('a link is refused and set aside, and its target stays as it was', async (t) => {
  const at = withFile(t)
  const target = join(at.home, 'target.json')
  writeFileSync(target, ledgerText(entryFor(9)), { mode: 0o600 })
  symlinkSync(target, at.file)
  assert.equal((await readLedger(at.file, { regions: at.regions })).code, 'ledger-untrusted')
  const result = await openLedger(at).recordContinuation(entryFor(1))
  assert.deepEqual(result.value.warnings, ['ledger-untrusted', 'ledger-corrupt'])
  assert.deepEqual(sessionsIn(at), [entryFor(1).session])
  assert.ok(lstatSync(at.file).isFile())
  assert.ok(lstatSync(`${at.file}.corrupt`).isSymbolicLink())
  assert.equal(readFileSync(target, 'utf8'), ledgerText(entryFor(9)))
})

test('a FIFO, a directory and a hard link are refused without blocking', async (t) => {
  const makers = {
    fifo: (at) => execFileSync('mkfifo', ['-m', '600', at.file]),
    directory: (at) => mkdirSync(at.file, { mode: 0o700 }),
    'hard link': (at) => {
      writeFileSync(join(at.home, 'other'), ledgerText(entryFor(9)), { mode: 0o600 })
      linkSync(join(at.home, 'other'), at.file)
    },
  }
  for (const [name, make] of Object.entries(makers)) {
    const at = withFile(t)
    make(at)
    assert.equal((await readLedger(at.file, { regions: at.regions })).code, 'ledger-untrusted', name)
    assert.ok((await openLedger(at).recordContinuation(entryFor(1))).ok, name)
    assert.deepEqual(sessionsIn(at), [entryFor(1).session], name)
  }
})

test('group or world bits and a foreign owner make the file untrusted', async (t) => {
  for (const mode of [0o640, 0o604, 0o620, 0o602, 0o610, 0o601]) {
    const at = withFile(t, ledgerText(entryFor(9)))
    chmodSync(at.file, mode)
    assert.equal((await readLedger(at.file, { regions: at.regions })).code, 'ledger-untrusted', mode.toString(8))
  }
  const at = withFile(t, ledgerText(entryFor(9)))
  const spy = spyFs({ lstat: bendStats(at.file, ({ uid }) => ({ uid: uid + 1 })) })
  assert.equal((await readLedger(at.file, { regions: at.regions, fs: spy.fs })).code, 'ledger-untrusted')
  assert.equal(spy.named('open').length, 0)
})

test('a file swapped between the check and the open is not read', async (t) => {
  const at = withFile(t, ledgerText(entryFor(1)))
  const other = join(at.dir, 'other')
  writeFileSync(other, ledgerText(entryFor(9)), { mode: 0o600 })
  const spy = spyFs({ open: (real, path, ...rest) => real(other, ...rest) })
  assert.equal((await readLedger(at.file, { regions: at.regions, fs: spy.fs })).code, 'io-error')
})

test('a file that is being replaced is read again and keeps its entries', async (t) => {
  // A rename can take the last name of the file while it is looked at.
  const at = withFile(t, ledgerText(...Array.from({ length: 49 }, (_, n) => entryFor(n))))
  let looks = 0
  const spy = spyFs({ lstat: bendStats(at.file, () => (looks++ === 0 ? { nlink: 0 } : {})) })
  const result = await openLedger(at, { backend: spy.fs }).recordContinuation(entryFor(50))
  assert.deepEqual([result.value?.entries, result.value?.warnings], [50, []])
  assert.deepEqual(readdirSync(at.dir), ['ledger.json'])
})

test('a refused file that is gone a moment later is no evidence against the new one', async (t) => {
  const old = { 'a loose mode': (path) => chmodSync(path, 0o644), 'a second name': (path) => linkSync(path, `${path}-backup`), 'too large': (path) => writeFileSync(path, 'x'.repeat(5000)) }
  for (const [name, spoil] of Object.entries(old)) {
    const at = withFile(t, ledgerText(entryFor(9)))
    spoil(at.file)
    let looks = 0
    const spy = spyFs({
      lstat: async (real, path, ...rest) => {
        const stats = await real(path, ...rest)
        if (path === at.file && looks++ === 0) {
          writeFileSync(join(at.home, 'next'), ledgerText(entryFor(1)), { mode: 0o600 })
          renameSync(join(at.home, 'next'), at.file)
        }
        return stats
      },
    })
    const read = await readLedger(at.file, { regions: at.regions, maxBytes: 4000, fs: spy.fs })
    assert.deepEqual(read, { ok: true, value: ledgerText(entryFor(1)) }, name)
  }
})

test('a file without a name in every try is unreadable, never bad', async (t) => {
  const at = withFile(t, ledgerText(entryFor(1)))
  const spy = spyFs({ lstat: bendStats(at.file, () => ({ nlink: 0 })) })
  assert.equal((await readLedger(at.file, { regions: at.regions, fs: spy.fs })).code, 'io-error')
  assert.equal((await openLedger(at, { backend: spy.fs }).recordContinuation(entryFor(2))).code, 'ledger-write-failed')
  assert.deepEqual([sessionsIn(at), readdirSync(at.dir)], [[entryFor(1).session], ['ledger.json']])
})

test('a loose or foreign directory stops the ledger, and nothing is written', async (t) => {
  for (const mode of [0o755, 0o770, 0o707]) {
    const at = withFile(t)
    chmodSync(at.dir, mode)
    assert.equal((await writeLedgerAtomic(at.file, 'x', { regions: at.regions })).code, 'ledger-place-unsafe', mode.toString(8))
    assert.deepEqual(readdirSync(at.dir), [])
  }
  const at = withFile(t)
  const spy = spyFs({ lstat: bendStats(at.dir, ({ uid }) => ({ uid: uid + 1 })) })
  assert.equal((await writeLedgerAtomic(at.file, 'x', { regions: at.regions, fs: spy.fs })).code, 'ledger-place-unsafe')
  assert.deepEqual(spy.named('open', 'rename', 'mkdir'), [])
})

test('a data root that a stranger can change is refused', async (t) => {
  const at = makeHome(t)
  chmodSync(at.root, 0o777)
  assert.equal((await writeLedgerAtomic(at.file, 'x', { regions: at.regions })).code, 'ledger-place-unsafe')
  for (const mode of [0o757, 0o702, 0o722]) {
    chmodSync(at.root, mode)
    assert.equal((await writeLedgerAtomic(at.file, 'x', { regions: at.regions })).code, 'ledger-place-unsafe', mode.toString(8))
  }
  assert.ok(!existsSync(at.dir))
  chmodSync(at.root, 0o755)
  const spy = spyFs({ stat: bendStats(at.root, () => ({ uid: 12345 })) })
  assert.equal((await writeLedgerAtomic(at.file, 'x', { regions: at.regions, fs: spy.fs })).code, 'ledger-place-unsafe')
  assert.ok(!existsSync(at.dir))
})

test('a data root of an ordinary login with umask 002 is used, and what is made in it is private', async (t) => {
  const umask = process.umask(0o002)
  t.after(() => process.umask(umask))
  for (const mode of [0o775, 0o770, 0o1777]) {
    const at = makeHome(t)
    chmodSync(at.root, mode)
    assert.ok((await openLedger(at).recordContinuation(entryFor(1))).ok, mode.toString(8))
    assert.deepEqual([modeOf(at.dir), modeOf(at.file), sessionsIn(at)], [0o700, 0o600, [entryFor(1).session]])
  }
})

test('an unsafe place is its own condition: the file is not called damaged and stays', async (t) => {
  const spoilers = { root: (at) => chmodSync(at.root, 0o777), directory: (at) => chmodSync(at.dir, 0o755) }
  for (const [name, spoil] of Object.entries(spoilers)) {
    const at = withFile(t, ledgerText(entryFor(1)))
    spoil(at)
    const ledger = openLedger(at)
    const view = await ledger.continuedIn({ persistence: await persistenceOf([]) }, [])
    assert.deepEqual([view.state, view.warnings], ['unreadable', ['ledger-place-unsafe']], name)
    assert.equal((await ledger.recordContinuation(entryFor(2))).code, 'ledger-place-unsafe', name)
    assert.equal((await ledger.rebuildLedger({ persistence: await persistenceOf([]) })).code, 'ledger-place-unsafe', name)
    assert.deepEqual([readdirSync(at.dir), sessionsIn(at)], [['ledger.json'], [entryFor(1).session]], name)
    // Not remembered: a repaired place works in the same run.
    chmodSync(at.root, 0o700)
    chmodSync(at.dir, 0o700)
    assert.ok((await ledger.recordContinuation(entryFor(2))).ok, name)
    assert.equal(sessionsIn(at).length, 2, name)
  }
})

// ---- size and content ----

test('a file at the size cap is read and one byte more is corrupt', async (t) => {
  const text = ledgerText(entryFor(1))
  const at = withFile(t, text)
  const read = (maxBytes) => readLedger(at.file, { regions: at.regions, maxBytes })
  assert.deepEqual(await read(text.length), { ok: true, value: text })
  assert.equal((await read(text.length - 1)).code, 'ledger-corrupt')
})

test('a file that grows after the check is still bounded', async (t) => {
  const at = withFile(t, 'x'.repeat(200000))
  const small = (stats) => ({ size: Math.min(stats.size, 10) })
  const spy = spyFs({
    lstat: bendStats(at.file, small),
    open: async (real, ...args) => {
      const handle = await real(...args)
      const stat = handle.stat.bind(handle)
      handle.stat = async () => { const stats = await stat(); return Object.assign(stats, small(stats)) }
      return handle
    },
  })
  assert.equal((await readLedger(at.file, { regions: at.regions, maxBytes: 100000, fs: spy.fs })).code, 'ledger-corrupt')
})

test('torn and foreign content is set aside once and replaced', async (t) => {
  const good = JSON.parse(ledgerText(entryFor(9)))
  const texts = [
    '', '{torn', 'null', '[]', '"x"', '\0\0\0', '['.repeat(100000), JSON.stringify({ ...good, v: 2 }), JSON.stringify({ ...good, note: 'x' }),
    JSON.stringify({ ...good, entries: {} }), JSON.stringify({ ...good, updatedAtMs: -1 }), JSON.stringify({ v: 1, entries: [] }),
  ]
  const at = withFile(t)
  for (const text of texts) {
    writeFileSync(at.file, text, { mode: 0o600 })
    const result = await openLedger(at).recordContinuation(entryFor(1))
    assert.deepEqual(result.value?.warnings, ['ledger-corrupt'], text.slice(0, 40))
    assert.deepEqual(sessionsIn(at), [entryFor(1).session])
    assert.equal(readFileSync(`${at.file}.corrupt`, 'utf8'), text)
  }
  assert.deepEqual(readdirSync(at.dir).sort(), ['ledger.json', 'ledger.json.corrupt'])
})

test('an entry outside the closed schema is discarded and counted', () => {
  const good = entryFor(1)
  const bad = [
    null, [], 'x', {}, { ...good, title: 'x' }, { ...good, transcript: good.transcript.toUpperCase() }, { ...good, transcript: '../x' },
    { ...good, session: 'a/b' }, { ...good, session: '' }, { ...good, session: 'x'.repeat(65) }, { ...good, session: 'a\n' }, { ...good, session: ['a'] },
    { ...good, importedAtMs: -1 }, { ...good, importedAtMs: 1.5 }, { ...good, importedAtMs: '1' }, { ...good, importedAtMs: 2 ** 53 },
    { ...good, role: 'lead' }, { ...good, role: 'child' }, { ...good, root: good.transcript }, { ...good, rules: 'maybe' },
    { ...good, counts: null }, { ...good, counts: { ...good.counts, cwd: 1 } }, { ...good, counts: { ...good.counts, bytes: -1 } }, { ...good, counts: { entries: 1, dropped: 1 } },
  ]
  const text = JSON.stringify({ v: 1, updatedAtMs: NOW, entries: [...bad, good] })
  assert.deepEqual(parseLedger(text), { entries: [good], discarded: bad.length, corrupt: false })
  const planted = `{"v":1,"updatedAtMs":1,"entries":[${JSON.stringify(good).replace('{', '{"__proto__":{"x":1},')}]}`
  assert.deepEqual(parseLedger(planted), { entries: [], discarded: 1, corrupt: false })
})

test('a repeated Session keeps its last entry', () => {
  const later = { ...entryFor(1), importedAtMs: NOW + 50 }
  const text = JSON.stringify({ v: 1, updatedAtMs: NOW, entries: [entryFor(1), later] })
  assert.deepEqual(parseLedger(text), { entries: [later], discarded: 1, corrupt: false })
})

test('the entry cap drops the oldest', async (t) => {
  const at = makeHome(t)
  const ledger = openLedger(at, { config: { 'ledger.maxEntries': 3 } })
  for (const n of [3, 1, 2]) assert.equal((await ledger.recordContinuation(entryFor(n))).value.dropped, 0)
  assert.equal((await ledger.recordContinuation(entryFor(4))).value.dropped, 1)
  assert.deepEqual(sessionsIn(at), [2, 3, 4].map((n) => entryFor(n).session))
  assert.equal(parseLedger(ledgerText(entryFor(1), entryFor(2)), { maxEntries: 0 }).entries.length, 0)
})

test('the byte cap holds for a write, so the next read accepts the file', () => {
  const entries = Array.from({ length: 20 }, (_, n) => entryFor(n))
  for (const maxBytes of [500, 1000, 3000, ledgerText(...entries).length + 1]) {
    const { text, entries: kept, dropped } = serializeLedger(entries, { maxBytes, nowMs: CLOCK })
    assert.ok(text.length <= maxBytes)
    assert.equal(kept + dropped, 20)
    assert.deepEqual(parseLedger(text).entries, entries.slice(20 - kept))
  }
  assert.equal(serializeLedger(entries, { maxBytes: ledgerText(...entries).length + 1, nowMs: CLOCK }).dropped, 0)
})

// ---- one writer, fail-soft ----

test('concurrent records are written one after the other', async (t) => {
  const at = makeHome(t)
  const spy = spyFs()
  const ledger = openLedger(at, { backend: spy.fs })
  const results = await Promise.all(Array.from({ length: 12 }, (_, n) => ledger.recordContinuation(entryFor(n))))
  assert.ok(results.every(({ ok }) => ok))
  assert.equal(readFile(at).entries.length, 12)
  const steps = spy.named('open', 'rename').map(({ name, args }) => (name === 'rename' ? 'rename' : args[0].endsWith('.tmp') ? 'temp' : 'read'))
  assert.deepEqual(steps.slice(2), Array.from({ length: 11 }, () => ['read', 'temp', 'rename']).flat())
})

test('a second record of a Session replaces the first', async (t) => {
  const at = makeHome(t)
  const ledger = openLedger(at)
  await ledger.recordContinuation(entryFor(1))
  await ledger.recordContinuation(entryFor(1, { rules: 'off' }))
  assert.deepEqual(readFile(at).entries, [entryFor(1, { rules: 'off' })])
})

test('a failure is an answer, never a throw, and the next record works', async (t) => {
  const at = makeHome(t)
  let isBroken = true
  const failing = { mkdir: (real, ...args) => (isBroken ? Promise.reject(new Error('disk full at /secret/path')) : real(...args)) }
  const ledger = openLedger(at, { backend: spyFs(failing).fs })
  const result = await ledger.recordContinuation(entryFor(1))
  assert.equal(result.code, 'ledger-write-failed')
  assert.ok(!JSON.stringify(result).includes('/'))
  isBroken = false
  assert.ok((await ledger.recordContinuation(entryFor(1))).ok)

  const throwing = openLedger(at, { files: { readLedger: () => { throw new Error('bug') } } })
  assert.equal((await throwing.recordContinuation(entryFor(1))).code, 'ledger-write-failed')
  for (const entry of [undefined, null, {}, { ...entryFor(1), cwd: '/work' }]) {
    assert.equal((await ledger.recordContinuation(entry)).code, 'ledger-write-failed')
  }
})

test('a file that cannot be read now is left alone', async (t) => {
  const at = withFile(t, ledgerText(entryFor(1)))
  const spy = spyFs({ open: () => { throw Object.assign(new Error('too many files'), { code: 'EMFILE' }) } })
  assert.equal((await openLedger(at, { backend: spy.fs }).recordContinuation(entryFor(2))).code, 'ledger-write-failed')
  assert.deepEqual(readFile(at).entries, [entryFor(1)])
  assert.deepEqual(readdirSync(at.dir), ['ledger.json'])
})

test('setting aside without a file, or without a directory, is no error', async (t) => {
  const at = makeHome(t)
  assert.deepEqual(await setAside(at.file, { regions: at.regions }), { ok: true, value: null })
  assert.ok(!existsSync(at.dir))
  mkdirSync(at.dir, { mode: 0o700 })
  assert.deepEqual(await setAside(at.file, { regions: at.regions }), { ok: true, value: null })
  assert.equal(readdirSync(at.dir).length, 0)
})

// ---- a file that is replaced while it is read ----

/** Another process replaces the ledger file, as `writeLedgerAtomic` does. */
function replaceFile(at, text) {
  writeFileSync(join(at.dir, 'next'), text, { mode: 0o600 })
  renameSync(join(at.dir, 'next'), at.file)
}

/** A file API that replaces the ledger around its first `times` opens. */
function replacingFs(at, text, when, times = 1) {
  let left = times
  return spyFs({
    open: async (real, path, ...rest) => {
      const isNow = path === at.file && left-- > 0
      if (isNow && when === 'before') replaceFile(at, text)
      const handle = await real(path, ...rest)
      if (isNow && when === 'after') replaceFile(at, text)
      return handle
    },
  })
}

test('a file replaced around the open is read again, and no entry is lost', async (t) => {
  for (const when of ['before', 'after']) {
    const at = withFile(t, ledgerText(entryFor(1)))
    const newer = ledgerText(entryFor(1), entryFor(2))
    assert.deepEqual(await readLedger(at.file, { regions: at.regions, fs: replacingFs(at, newer, when).fs }), { ok: true, value: newer }, when)

    const result = await openLedger(at, { backend: replacingFs(at, newer, when).fs }).recordContinuation(entryFor(3))
    assert.deepEqual(result.value?.warnings, [], when)
    assert.deepEqual(sessionsIn(at), [1, 2, 3].map((n) => entryFor(n).session), when)
    assert.deepEqual(readdirSync(at.dir), ['ledger.json'], when)
  }
})

test('a file moved away between the check and the open is a missing file', async (t) => {
  const at = withFile(t, ledgerText(entryFor(1)))
  const spy = spyFs({ open: (real, ...args) => { rmSync(at.file, { force: true }); return real(...args) } })
  assert.deepEqual(await readLedger(at.file, { regions: at.regions, fs: spy.fs }), { ok: true, value: null })
})

test('a file that never stops changing is neither set aside nor called corrupt', async (t) => {
  for (const when of ['before', 'after']) {
    const at = withFile(t, ledgerText(entryFor(1)))
    const text = ledgerText(entryFor(1), entryFor(2))
    const spy = replacingFs(at, text, when, Infinity)
    const ledger = openLedger(at, { backend: spy.fs })
    assert.equal((await ledger.recordContinuation(entryFor(3))).code, 'ledger-write-failed', when)
    assert.equal(spy.named('open').length, 5, 'the tries are bounded')
    const view = await ledger.continuedIn({ persistence: await persistenceOf([]) }, [entryFor(1).transcript])
    assert.deepEqual([view.state, view.warnings], ['unreadable', ['io-error']], when)
    assert.equal(readFileSync(at.file, 'utf8'), text, when)
    assert.deepEqual(readdirSync(at.dir), ['ledger.json'], when)
  }
})

test('a read error that passes never replaces the ledger with one entry', async (t) => {
  const failure = () => Promise.reject(Object.assign(new Error('no'), { code: 'EIO' }))
  const failing = {
    realpath: { realpath: failure },
    stat: { stat: failure },
    'lstat of the directory': { lstat: (real, path) => (path.endsWith('claude-sessions') ? failure() : real(path)) },
    'lstat of the file': { lstat: (real, path) => (path.endsWith('ledger.json') ? failure() : real(path)) },
    open: { open: (real, path, ...rest) => (path.endsWith('.tmp') ? real(path, ...rest) : failure()) },
    'stat of the handle': { open: async (real, path, ...rest) => Object.assign(await real(path, ...rest), path.endsWith('.tmp') ? {} : { stat: failure }) },
    read: { open: async (real, path, ...rest) => Object.assign(await real(path, ...rest), { read: failure }) },
  }
  for (const [name, changes] of Object.entries(failing)) {
    const at = withFile(t, ledgerText(entryFor(1), entryFor(2)))
    let isBroken = true
    const passing = Object.fromEntries(Object.entries(changes).map(([call, change]) => [
      call, (real, ...args) => (isBroken ? change(real, ...args) : real(...args)),
    ]))
    const ledger = openLedger(at, { backend: spyFs(passing).fs })
    assert.equal((await ledger.recordContinuation(entryFor(3))).code, 'ledger-write-failed', name)
    assert.deepEqual(sessionsIn(at), [1, 2].map((n) => entryFor(n).session), name)
    assert.deepEqual(readdirSync(at.dir), ['ledger.json'], name)
    isBroken = false
    assert.ok((await ledger.recordContinuation(entryFor(3))).ok, name)
    assert.deepEqual(sessionsIn(at), [1, 2, 3].map((n) => entryFor(n).session), name)
  }
})

// ---- setting aside, left temp files ----

test('something in the way of the set-aside name does not block the ledger', async (t) => {
  const blocks = {
    'a filled directory': (path) => { mkdirSync(path); writeFileSync(join(path, 'x'), 'x') },
    'an empty directory': (path) => mkdirSync(path),
    'a file': (path) => writeFileSync(path, 'x'),
  }
  const bad = {
    'a torn file': (path) => writeFileSync(path, '{torn', { mode: 0o600 }),
    'a filled directory': (path) => { mkdirSync(path, { mode: 0o700 }); writeFileSync(join(path, 'y'), 'y') },
  }
  for (const [blockName, block] of Object.entries(blocks)) {
    for (const [badName, make] of Object.entries(bad)) {
      const at = withFile(t)
      const name = `${badName} against ${blockName}`
      block(`${at.file}.corrupt`)
      make(at.file)
      assert.deepEqual((await openLedger(at).recordContinuation(entryFor(1))).value?.entries, 1, name)
      assert.deepEqual(sessionsIn(at), [entryFor(1).session], name)
      assert.ok(readdirSync(at.dir).every((file) => /^ledger\.json(\.corrupt(\.[0-9a-f]{16})?)?$/.test(file)), name)
    }
  }
})

test('a set-aside that did not happen is never reported as done', async (t) => {
  const at = withFile(t, '{torn')
  const spy = spyFs({ rename: () => { throw Object.assign(new Error('no'), { code: 'ENOTDIR' }) } })
  assert.equal((await setAside(at.file, { regions: at.regions, fs: spy.fs })).ok, false)
})

test('old temp files of the plugin are removed by the next write, others stay', async (t) => {
  const at = withFile(t)
  const DAY_MS = 24 * 60 * 60 * 1000
  const put = (name, ageMs, make = (path) => writeFileSync(path, 'x', { mode: 0o600 })) => {
    make(join(at.dir, name))
    utimesSync(join(at.dir, name), new Date(CLOCK - ageMs), new Date(CLOCK - ageMs))
  }
  const stale = 'ledger.json.00000000000000aa.tmp'
  const foreign = 'ledger.json.00000000000000ee.tmp'
  put(stale, DAY_MS + 1000)
  put(foreign, DAY_MS + 1000)
  put('ledger.json.00000000000000bb.tmp', DAY_MS - 1000)
  put('ledger.json.00000000000000cc.tmp', DAY_MS * 2, (path) => mkdirSync(path))
  for (const name of ['ledger.json.1.tmp', 'ledger.json.00000000000000AA.tmp', 'ledger.json.00000000000000aa.tmp.x', 'x.ledger.json.00000000000000aa.tmp', 'ledger.json.corrupt', 'notes.tmp']) {
    put(name, DAY_MS * 2)
  }
  symlinkSync(join(at.dir, 'notes.tmp'), join(at.dir, 'ledger.json.00000000000000dd.tmp'))
  const before = readdirSync(at.dir)

  const uid = bendStats(join(at.dir, foreign), (stats) => ({ uid: stats.uid + 1 }))
  const failing = spyFs({ lstat: uid, rename: () => { throw new Error('no') } })
  assert.ok(!(await openLedger(at, { backend: failing.fs }).recordContinuation(entryFor(1))).ok)
  assert.deepEqual(readdirSync(at.dir), before, 'a failed write removed a file')

  assert.ok((await openLedger(at, { backend: spyFs({ lstat: uid }).fs }).recordContinuation(entryFor(1))).ok)
  assert.deepEqual(readdirSync(at.dir).sort(), [...before.filter((name) => name !== stale), 'ledger.json'].sort())
})

test('a failure to remove old temp files does not fail the write', async (t) => {
  for (const name of ['readdir', 'unlink']) {
    const at = withFile(t)
    const left = join(at.dir, 'ledger.json.00000000000000aa.tmp')
    writeFileSync(left, 'x', { mode: 0o600 })
    utimesSync(left, 1, 1)
    const spy = spyFs({ [name]: () => { throw new Error('no') } })
    assert.ok((await openLedger(at, { backend: spy.fs }).recordContinuation(entryFor(1))).ok, name)
    assert.equal(spy.named(name).length, 1, name)
    assert.deepEqual(sessionsIn(at), [entryFor(1).session])
  }
})

// ---- dates in the future ----

test('entries dated in the future go first at a cap, never a new record', async (t) => {
  const far = 8e15
  const forged = Array.from({ length: 3 }, (_, i) => ({ ...entryFor(50 + i), importedAtMs: far + i }))
  const byEntries = { 'ledger.maxEntries': 3 }
  const byBytes = { 'ledger.maxBytes': ledgerText(...forged).length + 20 }
  for (const config of [byEntries, byBytes]) {
    const at = withFile(t, ledgerText(...forged))
    const ledger = openLedger(at, { config })
    for (const n of [1, 2, 3]) {
      assert.ok((await ledger.recordContinuation(entryFor(n))).ok)
      const own = sessionsIn(at).filter((session) => forged.every((entry) => entry.session !== session))
      assert.deepEqual(own, Array.from({ length: n }, (_, i) => entryFor(i + 1).session), JSON.stringify(config))
    }
  }
})
