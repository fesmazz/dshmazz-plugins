/**
 * The slash command over the service of `service.js`, run the way DSH runs it. By
 * default the agent is in a turn, because DSH can ask for an approval only then.
 */

import { commandDefinition } from '../../src/commands.js'
import { refreshContinuation } from '../../src/deliver.js'
import { closeTurn, createAgents } from '../fakes/dsh.js'
import { makeService } from './service.js'

/** Register the command for a service on `ctx` and return a function that types a line. */
export function typed(ctx, service, parts = {}) {
  const reset = () => { throw new Error('no reset in this set-up') }
  ctx.commands.registrations.length = 0
  ctx.commands.register(commandDefinition({
    name: 'claude-sessions', service, refresh: refreshContinuation, resetStopGate: reset, resetMessages: reset, isEnforcing: true, ...parts,
  }))
  return async (agent, line, signal) => (await ctx.commands.execute(agent, `/claude-sessions${line === '' ? '' : ` ${line}`}`, [], signal)).result
}

/** @param {object} [options] - those of `makeService`. */
export function makeCommand(t, options) {
  const setup = makeService(t, options)
  setup.ctx.agents = createAgents()
  const run = typed(setup.ctx, setup.service)
  return {
    ...setup,
    /** Type a line after the command name. */
    type: (line, { agent = setup.agent, signal } = {}) => run(agent, line, signal),
    allow: (...answers) => setup.ctx.approval.enqueue(...(answers.length === 0 ? ['allowed-once'] : answers)),
    questions: () => setup.ctx.approval.requests.length,
    idle: () => closeTurn(setup.agent.session),
  }
}
