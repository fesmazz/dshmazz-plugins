/**
 * Shared set-up of the import tests: a synthetic project on disk with the real
 * read seam, the DSH fakes, and a journal of every DSH call. `fail` names the
 * calls that throw, so a test can break the import at each step.
 */

import { ok } from '../../src/result.js'
import { sessionsOf } from '../../src/host.js'
import { importSession } from '../../src/import.js'
import { uuidOf } from '../fixtures/make-links.js'
import { createFakeCtx } from '../fakes/dsh.js'
import { makeProject } from './project.js'
import { NOW, assistant, modelOf, prompt, result, use } from './seed.js'

export const ID = uuidOf(0)
export const SESSION = `claude-${ID}`
export const REF = Object.freeze({ folderKey: '-work-app', transcriptId: ID })
/** Stands in every injected error: DSH texts must never reach a result. */
export const SENTINEL = '/secret/place/sentinel'

export const simpleModel = (cwd, change = () => {}) => modelOf([
  prompt('first prompt'), assistant('an answer', use('c1', 'Bash', { command: 'ls' })), result('c1', 'files'), prompt('second prompt'),
], (model) => {
  model.identity.cwdRecorded = cwd
  change(model)
})

/**
 * @param {object} t - the test context.
 * @param {{model?: object, change?: Function, config?: object, services?: object,
 *   fail?: Record<string, Error|true>, on?: Record<string, Function>}} [options]
 *   - `on` runs a function just before the named call.
 */
export function makeImport(t, { model, change, config = {}, services: extra = {}, fail = {}, on = {} } = {}) {
  const tree = makeProject(t, { config })
  const ctx = createFakeCtx()
  const journal = []
  const failures = { ...fail }
  /** Wrap the named methods of `target`: journal, hook, failure, then the call. */
  const watch = (target, names, { after = (value) => value } = {}) => {
    const watched = Object.create(target)
    for (const name of names) {
      watched[name] = (...args) => {
        journal.push(name)
        on[name]?.(...args)
        if (failures[name]) throw failures[name] === true ? new Error(SENTINEL) : failures[name]
        const value = target[name](...args)
        return value instanceof Promise ? value.then((settled) => after(settled, name)) : after(value, name)
      }
    }
    return watched
  }
  const handles = (value, name) => (name === 'create' || name === 'open' ? watch(value, ['append', 'flush', 'close', 'read']) : value)
  const members = (value, name) => (name === 'createWorkspace' ? watch(value, ['attachSession']) : value)
  const workspaces = watch({ createWorkspace: (path) => ctx.workspaceRegistry.create(path) }, ['createWorkspace'], { after: members })
  const recorded = []

  const services = {
    persistence: watch(ctx.sessionPersistence, ['stat', 'create', 'open'], { after: handles }),
    sessions: watch(sessionsOf(ctx), ['prepare']),
    workspaces: { create: workspaces.createWorkspace, list: () => ctx.workspaceRegistry.list(), environments: ctx.workspaceRegistry.environments },
    projectionCache: watch(ctx.sessionProjectionCache, ['coldSnapshot']),
    attachments: watch(ctx.attachments, ['saveImage']),
    seam: tree.seam,
    config: tree.config,
    home: tree.home,
    now: () => NOW,
    readModel: async () => {
      journal.push('readModel')
      return ok(model ?? simpleModel(tree.project, change))
    },
    recordContinuation: (entry) => {
      journal.push('record')
      if (failures.record) throw new Error(SENTINEL)
      recorded.push(entry)
    },
    ...extra,
  }
  return {
    tree, ctx, services, journal, failures, recorded,
    stored: ctx.sessionPersistence.store,
    run: (request = {}, options) => importSession(ctx, services, { ref: REF, ...request }, options),
  }
}

/** The calls that change a Session or a Workspace. */
export const WRITES = ['create', 'append', 'flush', 'createWorkspace', 'attachSession', 'record', 'coldSnapshot']
export const writesOf = (journal) => journal.filter((name) => WRITES.includes(name))
