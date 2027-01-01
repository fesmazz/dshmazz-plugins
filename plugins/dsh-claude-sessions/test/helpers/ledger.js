/**
 * Shared set-up of the ledger tests: a synthetic DSH data root in a temporary
 * folder, a file API that records and can bend every call, and stored Sessions
 * with real seeds. Every id comes from the generator, so none is real.
 */

import fs from 'node:fs'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConfig } from '../../src/config.js'
import { createLedger, markerOf, sessionIdFor } from '../../src/continuation.js'
import * as ledgerFiles from '../../src/ledger-fs.js'
import { ledgerEntryOf } from '../../src/ledger.js'
import { createSessionPersistence } from '../fakes/dsh.js'
import { uuidOf } from '../fixtures/make-links.js'
import { makeModel } from '../fixtures/make-model.js'
import './umask.js'

export const NOW = 1800000000000
/** The clock of `openLedger`: later than every import of the fixtures, `NOW + n`. */
export const CLOCK = NOW + 1000

/** A temporary home with a store, a user Claude folder and a DSH data root. */
export function makeHome(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'ledger-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const at = { home, store: join(home, '.claude', 'projects'), userClaude: join(home, '.claude'), root: join(home, '.dsh') }
  mkdirSync(at.store, { recursive: true })
  mkdirSync(at.root, { mode: 0o700 })
  at.dir = join(at.root, 'claude-sessions')
  at.file = join(at.dir, 'ledger.json')
  at.regions = [at.store, at.userClaude]
  return at
}

/**
 * `node:fs` with every promise call recorded as `{name, args}`.
 * @param {Record<string, Function>} [changes] - replacements by name; each gets
 *   the real function first.
 */
export function spyFs(changes = {}) {
  const calls = []
  const promises = Object.fromEntries(Object.entries(fs.promises).filter(([, value]) => typeof value === 'function').map(([name, real]) => [
    name, async (...args) => {
      calls.push({ name, args })
      return changes[name] ? changes[name](real, ...args) : real(...args)
    },
  ]))
  return { calls, fs: { constants: fs.constants, promises }, named: (...names) => calls.filter(({ name }) => names.includes(name)) }
}

/** Stats of `path` changed by `change`, for owners and modes a test cannot make. */
export const bendStats = (path, change) => async (real, target, ...rest) => {
  const stats = await real(target, ...rest)
  return target === path ? Object.assign(stats, change(stats)) : stats
}

/** The ledger of a home; `backend` replaces `node:fs`, `config` holds raw keys. */
export function openLedger(at, { config = {}, backend, files = {}, ...rest } = {}) {
  const withFs = (name) => (...args) => ledgerFiles[name](...args.slice(0, -1), { ...args.at(-1), ...(backend && { fs: backend }) })
  return createLedger({
    config: normalizeConfig(config, { home: at.home }).config,
    env: { DSH_HOME: at.root },
    files: { readLedger: withFs('readLedger'), writeLedgerAtomic: withFs('writeLedgerAtomic'), setAside: withFs('setAside'), ...files },
    now: () => CLOCK,
    ...rest,
  })
}

export const readFile = (at) => JSON.parse(readFileSync(at.file, 'utf8'))

export function markerFor(n, options = {}) {
  const model = makeModel('compacted')
  model.source.transcriptId = uuidOf(n)
  return markerOf(model, { importedAtMs: NOW + n, ...options })
}

/** The entry of the first import of transcript `n`. */
export const entryFor = (n, options) => ledgerEntryOf(markerFor(n, options), sessionIdFor(uuidOf(n)))

/**
 * DSH's `sessionPersistence` over stored Sessions. `read` answers with
 * `{events}`, as DSH does; the shared fake answers with the bare list.
 * @param {{header: object, events: object[]}[]} sessions
 */
export async function persistenceOf(sessions) {
  const fake = createSessionPersistence()
  for (const { header, events } of sessions) {
    const handle = await fake.create({ version: 4, createdAt: 0, isSeeded: false, ...header })
    await handle.append(events.map((event, seq) => ({ ...event, seq })))
    await handle.close()
  }
  const reads = []
  return {
    ...fake,
    reads,
    async open(id, access) {
      const handle = await fake.open(id, access)
      return {
        ...handle,
        async read(offset, length) {
          reads.push({ id, access, offset, length })
          return handle.read(offset, length)
        },
      }
    },
  }
}
