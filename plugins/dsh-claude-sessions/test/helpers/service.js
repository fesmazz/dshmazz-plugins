/**
 * Shared set-up of the service and tool tests: synthetic transcripts in a store
 * on disk, a synthetic project, the real read seam and the DSH fakes. The tools
 * are called the way DSH calls them.
 */

import { mkdirSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createService } from '../../src/service.js'
import { createStore } from '../../src/store.js'
import { toolDefinitions } from '../../src/tools.js'
import { createAgent, createFakeCtx, createSession, openTurn } from '../fakes/dsh.js'
import { child, localOf, reminderFor, transcript, uuidOf } from '../fixtures/make-links.js'
import { mapFolderName } from '../fixtures/make-transcript.js'
import { makeProject } from './project.js'

export const ROUTE = Object.freeze({ provider: 'provider-x', model: 'model-y' })
/** Stands in message bodies: no output may ever hold it. */
export const BODY = 'sentinel-body-text'
export const LAUNCH = Date.UTC(2026, 5, 1)

/** The fake `ctx` with the parts of Cordis that `apply` uses and a model route. */
export function makeCtx(options = {}) {
  const ctx = createFakeCtx(options)
  const effects = []
  ctx.tools.register({ name: 'bash' })
  return Object.assign(ctx, {
    agentDefaultModel: { currentSelection: () => ({ ...ROUTE }) },
    effects,
    effect(run, label) { effects.push({ label, dispose: run() }) },
    inject(names, use) { if (names.every((name) => ctx[name] !== undefined)) use(ctx) },
  })
}

/** Write a transcript of `make-links.js` to the store. */
export function writeTranscript(store, { uuid, cwd, lines, mtimeS }) {
  const folder = join(store, mapFolderName(cwd))
  mkdirSync(folder, { recursive: true })
  const file = join(folder, `${uuid}.jsonl`)
  writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`)
  if (mtimeS !== null) utimesSync(file, mtimeS, mtimeS)
  return file
}

/** Append one line and keep the file time, or move the file time only. */
export function touch(file, seconds = 5) {
  const at = statSync(file).mtimeMs / 1000 + seconds
  utimesSync(file, at, at)
}

/** One session with prompts, answers, calls and a title. */
export const plain = (cwd, n = 0, { title } = {}) => {
  const made = transcript(uuidOf(n), { cwd, mtimeS: 1780000000 - n }).prompt(`first ${BODY}`).call('Bash', { command: `echo ${BODY}` }, BODY).prompt(`second ${BODY}`)
  return title === undefined ? made : made.lineType('custom-title', { customTitle: title })
}

/** A root that started `count` linked sessions, and those sessions. */
export function family(cwd, count, { childCwd = () => cwd, claims = true } = {}) {
  const root = plain(cwd)
  const children = Array.from({ length: count }, (_, i) => {
    root.reminder(reminderFor(localOf(i + 1), uuidOf(i + 1)))
    return child(uuidOf(i + 1), localOf(i + 1), { cwd: childCwd(i + 1), startMs: 1000 * (i + 1), claims })
  })
  return { root, children, all: [root, ...children] }
}

/**
 * @param {object} t - the test context.
 * @param {{files?: object, config?: object, transcripts?: Function, deps?: object, ctx?: object, watchStore?: Function}} [options]
 *   - `transcripts(tree)` gives the transcripts to write; `watchStore(store)`
 *   may replace methods of the real store.
 */
export function makeService(t, { files = {}, config = {}, transcripts = (tree) => [plain(tree.project)], deps = {}, ctx = makeCtx(), watchStore = (store) => store } = {}) {
  const tree = makeProject(t, { files, config })
  const written = transcripts(tree).map((one) => writeTranscript(tree.store, one))
  const dataRoot = join(tree.root, 'dsh')
  mkdirSync(dataRoot, { mode: 0o700 })
  const clock = { now: LAUNCH }
  const unload = new AbortController()
  const now = () => clock.now
  const store = watchStore(createStore({ seam: tree.seam, config: tree.config, now }))
  const service = createService(ctx, tree.config, { seam: tree.seam, home: tree.home, env: { DSH_HOME: dataRoot }, now, unload: unload.signal, store, ...deps })
  const tools = new Map(toolDefinitions(service).map((definition) => [definition.name, definition]))
  const agentFor = (id, header = {}) => createAgent({ session: openTurn(createSession(id, { version: 4, id, createdAt: 0, isSeeded: false, ...header }, [])) })
  const agent = agentFor('asking-session')

  /** Call a tool; the answer holds its value and its text. */
  async function call(name, args = {}, exec = {}) {
    const definition = tools.get(`claude_sessions_${name}`)
    const value = await definition.execute(args, { agent, callId: 'call-1', signal: new AbortController().signal, ...exec })
    return { ...value, text: definition.output.render(args, value).map((block) => block.text).join('\n'), value }
  }
  const preview = async (args = {}, { n = 0, ...exec } = {}) => {
    const { candidates } = await call('list', { limit: 50 }, exec)
    const { reference } = candidates.find(({ transcriptId }) => transcriptId === uuidOf(n))
    return { reference, ...await call('preview', { session: reference, ...args }, exec) }
  }
  return {
    tree, ctx, service, tools, agent, agentFor, call, clock, unload, files: written, stored: ctx.sessionPersistence.store,
    /** List, then preview the row with this transcript. */
    preview,
    /** Preview, queue the answers of the user, then import with the same options. */
    async import(args = {}, { answers = ['allowed-once'], between = () => {}, change = {}, ...exec } = {}) {
      const shown = await preview(args, exec)
      if (!shown.ok) throw new Error(`the preview failed: ${shown.code} ${shown.message}`)
      ctx.approval.enqueue(...answers)
      await between(shown)
      return { shown, ...await call('import', { session: shown.reference, previewToken: shown.previewToken, ...args, ...change }, exec) }
    },
  }
}
