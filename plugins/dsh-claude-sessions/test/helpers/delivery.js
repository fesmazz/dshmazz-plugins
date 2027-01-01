/**
 * Shared set-up of the delivery tests: a synthetic project on disk with the real
 * read seam, the DSH fakes with the delivery registered, and Sessions made from
 * real seeds.
 */

import { createSkillExposure } from '../../src/agents-skills.js'
import { sessionIdFor } from '../../src/continuation.js'
import { registerDelivery } from '../../src/deliver.js'
import { openProject } from '../../src/instructions.js'
import { createAgent, createFakeCtx, createSession, createSessionLookup, createSessionPersistence, createSystemPrompt, pluginSessions } from '../fakes/dsh.js'
import { uuidOf } from '../fixtures/make-links.js'
import { makeProject } from './project.js'
import { assistant, modelOf, prompt, seedOf } from './seed.js'

export const skillFile = (name, body = `use ${name}`) => `---\nname: ${name}\ndescription: d\n---\n${body}`
export const skillOf = (name, source = 'project') => ({ name, source, relPath: `${source === 'user' ? '~/' : ''}.claude/skills/${name}/SKILL.md` })
export const rulesFile = (...deny) => JSON.stringify({ permissions: { deny } })

/** A stored Session of an import, as DSH gives it to an agent. */
export function importedSession(n, cwd, { id = sessionIdFor(uuidOf(n)), header: extra = {}, ...options } = {}) {
  const model = modelOf([prompt('go'), assistant('ok')], (m) => { m.source.transcriptId = uuidOf(n) })
  const { header, events } = seedOf(model, { sessionId: id, cwdLocal: cwd, ...options })
  return createSession(id, { ...header, ...extra }, events)
}

/** A Session that was never imported. */
export const plainSession = (id, cwd, extra = {}, events = [{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }]) =>
  createSession(id, { version: 4, id, createdAt: 0, cwd, isSeeded: false, ...extra }, events)

/** Change the notice text of a Session, as damage or an attack would. */
export function withNotice(session, change) {
  const events = session.events.map((event) => (event.data?.source?.form === 'notice'
    ? { ...event, data: { ...event.data, content: [{ type: 'text', text: change(event.data.content[0].text) }] } } : event))
  return createSession(session.id, session.header, events)
}

/**
 * @param {object} t - the test context.
 * @param {{files?: object, config?: object, services?: object, systemPrompt?: object}} [options]
 *   - `services` replaces parts of the services of `registerDelivery`.
 */
export function makeDelivery(t, { files = {}, config = {}, services = {}, systemPrompt = createSystemPrompt() } = {}) {
  const tree = makeProject(t, { files, config })
  const live = createSessionLookup()
  const persistence = createSessionPersistence()
  const ctx = createFakeCtx({ systemPrompt })
  const logged = []
  ctx.logger = { warn: (line) => logged.push(line) }
  const codes = []
  const { exposeSkills } = createSkillExposure({ config: tree.config, openProject: (cwdLocal) => openProject({ cwdLocal, config: tree.config, home: tree.home }, tree.seam) })
  const dispose = registerDelivery(ctx, {
    config: tree.config, seam: tree.seam, home: tree.home, count: (code) => codes.push(code),
    sessions: { get: live.get, prepare: pluginSessions().prepare }, persistence, exposeSkills, ...services,
  })
  return {
    tree, ctx, codes, logged, live, dispose, persistence,
    /** Write a Session to the store without an agent for it. */
    async store({ header, events }) {
      const handle = await persistence.create(header)
      await handle.append(events)
      await handle.close()
    },
    /** Create an agent for a Session the way DSH does, and wait for its listeners. */
    async open(session, payload = {}) {
      live.add(session)
      const agent = createAgent({ session })
      await ctx.serial('agent/created', { agent, source: 'resume', ...payload })
      return agent
    },
    /** The runtime context of one prompt of the agent. */
    textFor: (agent, variables) => ctx.systemPrompt.renderContexts({ agent, variables }),
  }
}
