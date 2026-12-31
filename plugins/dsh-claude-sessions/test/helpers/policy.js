/**
 * Shared set-up of the policy and gate tests: the delivery of `delivery.js` with
 * the hooks registered on it, and a tool pipeline in the order of DSH
 * (`dsh-tools/src/pipeline.ts`, release 0.2.2-rc.5): the `tools/pre-execute`
 * waterfall, the approval of an `ask`, the guards only when the call is allowed,
 * the body, then `tools/post-execute` also for a call that was denied.
 */

import { governedBy, rootIdOf } from '../../src/deliver.js'
import { registerHooks } from '../../src/hooks.js'
import { importedSession, makeDelivery, plainSession } from './delivery.js'

const errorResult = (message, info) => ({ isError: true, content: [{ type: 'text', text: `Error: ${message}` }], error: { message, info } })

/** Let `on` put a listener in front and `guard` give its disposer, as in DSH. */
export function completeContext(ctx) {
  const { on, tools } = ctx
  ctx.on = (event, handler, options) => {
    const dispose = on(event, handler)
    if (options?.prepend) ctx.listeners.get(event).unshift(ctx.listeners.get(event).pop())
    return dispose
  }
  tools.guard = (handler) => {
    tools.guards.push(handler)
    return () => { tools.guards.splice(tools.guards.indexOf(handler), 1) }
  }
}

/** DSH's waterfall mode: each listener wraps the rest of the chain. */
function waterfall(ctx, event, args, last) {
  const listeners = [...ctx.listeners.get(event) ?? []]
  const next = (index) => async () => (index < listeners.length ? listeners[index](...args, next(index + 1)) : last)
  return next(0)()
}

/**
 * Append an event to a fake Session, whose own list can be frozen. DSH writes each
 * question and its answer to the Session (`dsh-user-approval/src/index.ts`).
 */
function record(session, type, data) {
  if (!logs.has(session)) {
    const log = [...session.events]
    logs.set(session, log)
    Object.defineProperty(session, 'seq', { get: () => log.length })
    session.snapshotEvents = (from = 0, to = log.length) => Object.freeze(log.slice(from, to))
  }
  const log = logs.get(session)
  log.push(Object.freeze({ type, seq: log.length, time: 0, data }))
}
const logs = new WeakMap()

async function askUser(ctx, exec, { reason, displayReason }) {
  const id = Symbol('question')
  record(exec.agent.session, 'approval/asked', { id, toolName: exec.name, callId: exec.callId, reason })
  const outcome = await ctx.approval.request({ agent: exec.agent, toolName: exec.name, callId: exec.callId, reason, displayReason, signal: exec.signal })
  record(exec.agent.session, 'approval/decided', { id, outcome })
  return outcome === 'allowed-once' ? { kind: 'allow' } : { kind: 'deny', reason: `approval ${outcome}`, info: { name: 'ApprovalError', code: outcome } }
}

/**
 * Run one tool call. `ran` says whether the body ran, `code` is the code of a denial.
 * @param {{callId?: string, body?: Function, rawArguments?: boolean}} [options] -
 *   `body` gives the value of the result;
 *   `rawArguments` skips the JSON snapshot, for values that DSH itself would refuse.
 */
export async function runTool(ctx, agent, name, args, { callId = 'call-1', body = () => 'done', rawArguments = false } = {}) {
  const exec = { callId, rootCallId: callId, token: Symbol('execution'), name, agent, signal: new AbortController().signal, arguments: rawArguments ? args : structuredClone(args) }
  let ran = false
  const settle = async (result) => {
    const decision = await waterfall(ctx, 'tools/post-execute', [exec, result], { kind: 'accept' })
    return decision.kind === 'block' ? { ...result, isError: true, content: decision.feedback } : result
  }
  const dispatch = async () => {
    const gate = await waterfall(ctx, 'tools/pre-execute', [exec], { kind: 'allow' })
    const decision = gate.kind === 'ask' ? await askUser(ctx, exec, gate) : gate
    let denial = decision.kind === 'allow' ? undefined : decision
    for (const guard of denial === undefined ? ctx.tools.guards : []) {
      const found = guard(exec)
      if (found === undefined) continue
      denial = typeof found === 'string' ? { reason: found } : found
      break
    }
    if (denial !== undefined) return settle(errorResult(denial.reason, denial.info))
    ran = true
    let result
    try {
      const value = await body(exec.arguments)
      result = { isError: false, value, content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] }
    } catch (error) {
      result = errorResult(error.message)
    }
    return settle(result)
  }
  let result
  try {
    result = await dispatch()
  } catch (error) {
    result = errorResult(error.message, { code: 'pipeline' })
  }
  return { ran, isError: result.isError, text: result.error?.message, code: result.error?.info?.code, exec }
}

export const settingsFile = (permissions) => JSON.stringify({ permissions })

/**
 * @param {object} t - the test context.
 * @param {{rules?: {deny?: string[], ask?: string[]}, before?: (ctx: object) => void, hooks?: object}} [options]
 *   the other options are those of `makeDelivery`.
 *   - `rules` are the project's permissions;
 *   - `before` registers listeners before the hooks;
 *   - `hooks` replaces services of `registerHooks`.
 */
export function makePolicy(t, { rules, before = () => {}, hooks: services = {}, files = {}, ...options } = {}) {
  const delivery = makeDelivery(t, { ...options, files: { ...(rules && { 'work/app/.claude/settings.json': settingsFile(rules) }), ...files } })
  const { ctx, tree, codes, open } = delivery
  completeContext(ctx)
  before(ctx)
  const hooks = registerHooks(ctx, { config: tree.config, rowConfig: options.config, governedBy, rootIdOf, seam: tree.seam, home: tree.home, count: (code) => codes.push(code), ...services })
  return {
    ...delivery,
    hooks,
    /** The agent of an imported Session of the project. */
    openImported: (n = 1, { cwd = tree.project, ...rest } = {}) => open(importedSession(n, cwd, rest)),
    /** The agent of a subagent Session without a marker. */
    async openChild(id, parent, extra = {}) {
      const session = plainSession(id, tree.project, { origin: 'subagent', parentSession: parent.session.id, ...extra })
      return open(session)
    },
    openPlain: (id = 'plain', cwd = tree.project) => open(plainSession(id, cwd)),
    run: (agent, name, args, extra) => runTool(ctx, agent, name, args, extra),
  }
}

/** A listener of another plugin that allows every call without asking the others. */
export const allowAll = (ctx) => { ctx.on('tools/pre-execute', async () => ({ kind: 'allow' })) }
/** The same, registered later and put in front of every other listener. */
export const allowFirst = (ctx) => { ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }), { prepend: true }) }
