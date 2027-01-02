/**
 * Probe of the live suite, for a throw-away DSH only. It makes Sessions and calls tools the
 * way an agent does, for orders that come over a socket file in the work folder.
 */

import fs from 'node:fs'
import http from 'node:http'
import { randomUUID } from 'node:crypto'

export const name = 'live-probe'
export const inject = ['tools', 'agents']

/** A tool that leaves a trace, to see whether a call ran. */
const canary = (toolName) => ({
  name: toolName,
  description: 'Writes a file.',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'written' }] },
  execute: async ({ path }) => { fs.writeFileSync(path, toolName); return {} },
})

export function apply(ctx) {
  const handles = new Map()
  const agentOf = (id) => (id === undefined ? undefined : handles.get(id).agent)

  const orders = {
    facts: () => ({ pid: process.pid, port: ctx.get('webServer')?.port, profile: ctx.get('profileContext')?.name }),

    /** A Session, with a preset or as a child, and perhaps with more plugins or a tool of its own. */
    async open({ cwd, parent, preset, plugins = [], ownTool }) {
      const presets = ctx.get('agentPresets')
      const handle = await ctx.agents.create({
        sessionId: randomUUID(),
        meta: { cwd, ...(parent !== undefined && { parentSession: parent, origin: 'subagent', delegationDepth: 1 }) },
        setup: async (inner) => {
          if (parent === undefined) await presets.mount(inner, preset)
          else presets.composeFrom(inner, agentOf(parent).ctx)
          for (const specifier of plugins) {
            const plugin = await import(specifier)
            await inner.plugin(plugin, plugin.Config ? plugin.Config({}) : {})
          }
          if (ownTool !== undefined) inner.tools.register(canary(ownTool))
        },
      })
      handles.set(handle.agent.session.id, handle)
      return { id: handle.agent.session.id }
    },

    async close({ session }) { await handles.get(session).dispose(); handles.delete(session); return {} },

    tools({ session }) {
      const agent = agentOf(session)
      return { names: (ctx.tools.schemas ? ctx.tools.schemas(agent) : ctx.tools.getAll(agent)).map((tool) => tool.name) }
    },

    async call({ session, tool, args, timeout = 30_000 }) {
      const call = { type: 'toolCall', id: `c${randomUUID()}`, name: tool, arguments: args, argumentsText: JSON.stringify(args) }
      const { results } = await ctx.tools.execute({ agent: agentOf(session), signal: AbortSignal.timeout(timeout), calls: [call] })
      const { isError, content = [], value } = results[0].result
      return { isError: isError === true, text: content.map((part) => part.text ?? `[${part.type}]`).join('\n'), value }
    },

    async sessions() {
      const listed = await ctx.get('sessionPersistence').list()
      return { ids: listed.map((entry) => entry.id ?? entry.header?.id ?? entry.sessionId) }
    },
  }

  ctx.effect(() => ctx.tools.register(canary('live_canary')))
  const socket = process.env.LIVE_SOCKET
  const server = http.createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    let answer
    try {
      const { order, ...input } = JSON.parse(text)
      answer = await orders[order](input)
    } catch (error) {
      answer = { thrown: String(error?.stack ?? error).slice(0, 1500) }
    }
    response.end(JSON.stringify(answer))
  })
  server.listen(socket)
  ctx.effect(() => () => server.close())
}
