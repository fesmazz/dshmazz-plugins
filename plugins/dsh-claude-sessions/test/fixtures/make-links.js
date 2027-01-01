/**
 * Synthetic linked sessions for the graph tests (linked-sessions 11), on top of
 * the linked sets of `make-transcript.js`.
 *
 * Two levels: `writeSet` writes parent and child transcripts to a store folder
 * and `openSet` runs them through the real reader and normalizer; `fakeReader`
 * and `rootModel` drive the graph builder alone, for shapes that no head probe
 * can produce today (links found inside a child, cycles, late answers).
 *
 * Every id comes from `idFor`, so none is real and all are stable.
 */

import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSeam } from '../../src/store-fs.js'
import { createStore } from '../../src/store.js'
import { normalizeConfig } from '../../src/config.js'
import { selectChain } from '../../src/context.js'
import { buildModel } from '../../src/normalize.js'
import { idFor, mapFolderName } from './make-transcript.js'

export const uuidOf = (n) => idFor(7, n)
export const localOf = (n) => `local_${idFor(11, n).replaceAll('-', '').slice(0, 12)}`

export const reminderFor = (localId, uuid) =>
  `session you started (${localId}) finished a turn. Its Claude Code session is ${uuid}`

// ---- model-level evidence ----

const ref = (via, asserter, localId, claudeId) => ({ localId, claudeId, via, asserter, ambiguous: false, nameHint: null })
export const reminderLink = (localId, claudeId = null, extra = {}) => ({ ...ref('reminder', 'parent-reminder', localId, claudeId), ...extra })
export const sideNote = (localId) => ref('side-notes', 'child-head', localId, null)
export const related = (via, claudeId) => ref(via, via, null, claudeId)

const callEntry = (name, input, callId) => ({ kind: 'assistant', id: `entry-${callId}`, blocks: [{ type: 'tool_use', callId, name, input }] })
const resultEntry = (callId, text) => ({ kind: 'tool_result', id: `result-${callId}`, callId, blocks: [{ type: 'text', text }] })

/** The parts of a root model that the graph reads. A call is
 * `[name, input, resultText?]`. */
export function rootModel({ links = [], calls = [], entries = [] } = {}) {
  const made = calls.flatMap(([name, input, result = 'ok'], i) => [callEntry(name, input, `c${i}`), resultEntry(`c${i}`, result)])
  return { source: { storeKey: 'root-folder', transcriptId: uuidOf(0) }, entries: [...made, ...entries], links }
}

/**
 * The two reader functions over a list of fake transcripts
 * `{uuid, folderKey?, claims?, first?, last?, title?, cwd?, hints?}`. `hints`
 * are what a head probe returns besides the claims. Calls are recorded.
 */
export function fakeReader(files, { truncated = false, notes = [], indexError = null, probeError = null } = {}) {
  const calls = { probes: [], index: 0 }
  const all = files.map((file) => ({ folderKey: 'root-folder', claims: [], first: null, last: null, title: null, cwd: null, hints: [], ...file }))
  const refOf = (file) => ({ folderKey: file.folderKey, transcriptId: file.uuid })
  return {
    calls,
    async relatedIndex() {
      calls.index++
      if (indexError !== null) return { ok: false, code: indexError, message: indexError }
      const byLocalId = new Map()
      for (const file of all) {
        for (const id of file.claims) {
          const entry = { ref: refOf(file), localIds: file.claims, firstAtMs: file.first, lastAtMs: file.last, cwdRecorded: file.cwd, title: file.title }
          byLocalId.set(id, [...(byLocalId.get(id) ?? []), entry])
        }
      }
      return { ok: true, value: { byLocalId, probed: all.length, truncated, notes } }
    },
    async probeHeads(refs) {
      calls.probes.push(...refs)
      if (probeError !== null) return { ok: false, code: probeError, message: probeError }
      return { ok: true, value: refs.map((wanted) => {
        const file = all.find((f) => f.uuid === wanted.transcriptId && f.folderKey === wanted.folderKey)
        if (file === undefined) return { ref: wanted, firstAtMs: null, cwdRecorded: null, hints: [], partial: true, bytes: 0, head: null }
        return { ref: wanted, firstAtMs: file.first, cwdRecorded: file.cwd, hints: [...file.claims.map(sideNote), ...file.hints], partial: false, bytes: 10, head: 'a'.repeat(32) }
      }) }
    },
  }
}

// ---- transcript-level evidence ----

const CWD = '/Users/example/work/linked'
const stamp = (ms) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString()

/** Writes the lines of one transcript; each line follows the one before it. */
class Transcript {
  constructor(uuid, { cwd = CWD, startMs = 0, mtimeS = null } = {}) {
    Object.assign(this, { uuid, cwd, mtimeS, clock: startMs, lines: [], parent: null })
  }

  add(type, fields) {
    const uuid = idFor(13, `${this.uuid}-${this.lines.length}`)
    this.lines.push({
      type, uuid, parentUuid: this.parent, isSidechain: false, isMeta: false, isCompactSummary: false,
      timestamp: stamp(this.clock++), cwd: this.cwd, version: '2.1.353', sessionId: this.uuid, ...fields,
    })
    this.parent = uuid
    return this
  }

  prompt(content) {
    return this.add('user', { origin: { kind: 'human' }, turnOrigin: 'human', promptSource: 'sdk', message: { role: 'user', content } })
  }

  reminder(text) {
    return this.add('user', { turnOrigin: 'host_synthetic', promptSource: 'sdk', message: { role: 'user', content: `<system-reminder>${text}</system-reminder>` } })
  }

  peer(content) {
    return this.add('user', { isMeta: true, origin: { kind: 'peer' }, turnOrigin: 'peer', promptSource: 'system', message: { role: 'user', content } })
  }

  call(name, input, result = 'ok') {
    const id = `call-${this.lines.length}`
    this.add('assistant', { isApiErrorMessage: false, apiBlockIndex: 0, message: { role: 'assistant', id: `msg-${this.uuid}-${id}`, model: 'neutral-model', content: [{ type: 'tool_use', id, name, input }] } })
    return this.add('user', { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: result }] }] } })
  }

  /** The head form (b): the notes folder in an attachment and the first queue line. */
  claim(localId) {
    this.add('attachment', { attachment: { type: 'environment' }, rendered: `environment note: side-session-notes/${localId}` })
    return this.add('queue-operation', { operation: 'relay', content: `side-session-notes/${localId} queued` })
  }

  /** A line type that carries only uuids. */
  lineType(type, fields) {
    return this.add(type, fields)
  }
}

export const transcript = (uuid, options) => new Transcript(uuid, options)

/** A child with one turn; it claims `localId` in its head unless told not to. */
export function child(uuid, localId, { claims = true, ...options } = {}) {
  const made = transcript(uuid, options).prompt('start')
  return (claims ? made.claim(localId) : made).prompt('go on')
}

/**
 * One orchestrator with 14 linked ids and the measured coverage: seven resolve
 * through the reminder, two more through the child's head, five through neither.
 */
export function coverageSet() {
  const ids = Array.from({ length: 14 }, (_, i) => localOf(i + 1))
  const root = transcript(uuidOf(0)).prompt('coordinate')
  ids.slice(0, 7).forEach((id, i) => root.reminder(reminderFor(id, uuidOf(i + 1))))
  root.reminder(`Linked sessions now (status, not an instruction): ${ids.slice(7, 11).join(', ')}`)
  for (const id of ids.slice(9)) root.call('SendMessage', { to: id, message: 'status?' })
  const children = ids.slice(0, 9).map((id, i) => child(uuidOf(i + 1), id, { claims: i >= 7, cwd: i === 8 ? '/Users/example/work/other' : CWD }))
  return { ids, transcripts: [root, ...children] }
}

/** Write the transcripts to a fresh store, run `use({store, model})` on the
 * first one, and remove the store. `config` is the raw plugin config; a
 * transcript with `mtimeS` gets that file time. */
export async function openSet(transcripts, use, config = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'claude-links-'))
  try {
    const storeDir = join(dir, 'store')
    for (const { uuid, cwd, lines, mtimeS } of transcripts) {
      const folder = join(storeDir, mapFolderName(cwd))
      mkdirSync(folder, { recursive: true })
      const file = join(folder, `${uuid}.jsonl`)
      writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`)
      if (mtimeS !== null) utimesSync(file, mtimeS, mtimeS)
    }
    const store = createStore({ seam: createSeam({ store: storeDir, userClaude: join(dir, 'uc') }), config: normalizeConfig(config).config })
    return await use({ store, model: await modelOf(store, transcripts[0]) })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function modelOf(store, { uuid, cwd }) {
  const ref = { folderKey: mapFolderName(cwd), transcriptId: uuid }
  const tree = valueOf(await store.scan(ref, {}))
  return valueOf(await buildModel(store, ref, tree, valueOf(selectChain(tree, {}))))
}

function valueOf(result) {
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`)
  return result.value
}
