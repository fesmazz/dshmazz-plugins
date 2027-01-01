import { test } from 'node:test'
import assert from 'node:assert/strict'
import { allowFirst, makePolicy } from './helpers/policy.js'

// AC-55, T-62: an `ask` rule is not lost to a listener that answers first.

const RULES = { ask: ['Read', 'Bash(git push:*)'] }
const push = { command: 'git push', description: 'd' }
const BYPASSED = 'Project rule #2 asks for confirmation and no confirmation was requested; action stopped.'

test('a call that an earlier listener allowed is denied by the final guard', async (t) => {
  const { ctx, openImported, openPlain, run, codes } = makePolicy(t, { rules: RULES })
  allowFirst(ctx)
  const denied = await run(await openImported(), 'bash', push)
  assert.deepEqual([denied.ran, denied.code, denied.text], [false, 'rule-ask-bypassed', BYPASSED])
  assert.equal((await run(await openPlain(), 'bash', push)).ran, true)
  assert.deepEqual([codes, ctx.approval.requests], [['rule-ask-bypassed'], []])
})

test('a call that was asked about and allowed passes the guard, whatever the later listeners say', async (t) => {
  const { ctx, openImported, run } = makePolicy(t, { rules: RULES })
  ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }))
  ctx.approval.enqueue('allowed-once')
  assert.equal((await run(await openImported(), 'bash', push)).ran, true)
  assert.equal(ctx.approval.requests.length, 1)
})

test('an answer holds for one call: the same call id does not carry it to another', async (t) => {
  const { ctx, openImported, run } = makePolicy(t, { rules: RULES })
  const agent = await openImported()
  ctx.approval.enqueue('rejected', 'allowed-once')
  assert.equal((await run(agent, 'bash', push)).ran, false)
  assert.equal((await run(agent, 'bash', push)).ran, true)
  allowFirst(ctx)
  assert.equal((await run(agent, 'bash', push)).code, 'rule-ask-bypassed')
  assert.equal((await run(await openImported(2), 'bash', push)).code, 'rule-ask-bypassed')
})

test('a question that a listener in front turned into allow is no approval', async (t) => {
  const { ctx, openImported, run, codes } = makePolicy(t, { rules: RULES })
  const agent = await openImported()
  ctx.approval.enqueue('allowed-once')
  assert.equal((await run(agent, 'bash', push)).ran, true)
  ctx.on('tools/pre-execute', async (exec, next) => { await next(); return { kind: 'allow' } }, { prepend: true })
  const denied = await run(agent, 'bash', push)
  assert.deepEqual([denied.ran, denied.code, ctx.approval.requests.length], [false, 'rule-ask-bypassed', 1], 'the answer to an older call with the same id does not count')
  assert.deepEqual(codes, ['rule-ask', 'rule-ask', 'rule-ask-bypassed'])
})

test('only an answer that allows this very call is an approval', async (t) => {
  // While a listener in front holds our call, another call is asked about in the same Session.
  for (const [label, callId, answer] of [['another call was allowed', 'call-2', 'allowed-once'], ['the same call id was rejected', 'call-1', 'rejected']]) {
    const { ctx, openImported, run } = makePolicy(t, { rules: RULES })
    const agent = await openImported()
    let isFirst = true
    ctx.on('tools/pre-execute', async (exec, next) => {
      const decision = await next()
      if (!isFirst) return decision
      isFirst = false
      ctx.approval.enqueue(answer)
      assert.equal((await run(agent, 'bash', push, { callId })).ran, answer === 'allowed-once')
      return { kind: 'allow' }
    }, { prepend: true })
    const denied = await run(agent, 'bash', push)
    assert.deepEqual([denied.ran, denied.code, ctx.approval.requests.length], [false, 'rule-ask-bypassed', 1], label)
  }
})

test('a Session whose log cannot be read gives no approval', async (t) => {
  const { ctx, openImported, run } = makePolicy(t, { rules: RULES })
  const [first, second] = [await openImported(1), await openImported(2)]
  ctx.approval.request = async () => { first.session.snapshotEvents = () => { throw new Error('/secret') }; return 'allowed-once' }
  assert.equal((await run(first, 'bash', push)).code, 'hook-error')
  Object.defineProperty(second.session, 'seq', { value: undefined, configurable: true })
  assert.equal((await run(second, 'bash', push)).code, 'rule-ask-bypassed', 'the place of the question is not known')
})

test('our question keeps the reason of a later listener', async (t) => {
  const OURS = 'Project rule #2 imported from the Claude settings asks for confirmation for bash.'
  const cases = [
    [{ reason: 'Outside the sandbox.' }, `${OURS} Outside the sandbox.`, { en: `${OURS} Outside the sandbox.` }],
    [{ reason: 'r', displayReason: { en: 'e', pt: 'p' } }, `${OURS} r`, { en: `${OURS} e`, pt: `${OURS} p` }],
    [{}, OURS, { en: OURS }],
  ]
  for (const [theirs, reason, displayReason] of cases) {
    const { ctx, openImported, run } = makePolicy(t, { rules: RULES })
    ctx.on('tools/pre-execute', async () => ({ kind: 'ask', ...theirs }))
    ctx.approval.enqueue('allowed-once')
    assert.equal((await run(await openImported(), 'bash', push)).ran, true)
    assert.deepEqual(ctx.approval.requests.map((request) => [request.reason, request.displayReason]), [[reason, displayReason]])
  }
})

test('a record is used up by the guard', async (t) => {
  const { ctx, openImported, run } = makePolicy(t, { rules: RULES })
  ctx.approval.enqueue('allowed-once')
  const { exec } = await run(await openImported(), 'bash', push)
  const [guard] = ctx.tools.guards
  assert.equal(guard(exec).info.code, 'rule-ask-bypassed')
})

test('many calls that wait for an answer each keep their record', async (t) => {
  const { ctx, openImported, run } = makePolicy(t, { rules: RULES })
  const agent = await openImported()
  const { promise, resolve } = Promise.withResolvers()
  ctx.approval.request = async () => { await promise; return 'allowed-once' }
  const calls = Array.from({ length: 1000 }, () => run(agent, 'bash', push))
  resolve()
  assert.ok((await Promise.all(calls)).every(({ ran }) => ran))
})

test('a rule that appears between the question and the guard is applied', async (t) => {
  let deny = []
  const rule = { tool: 'bash', specifier: null }
  const { ctx, tree, openImported, run } = makePolicy(t, {
    hooks: { governedBy: () => ({ rules: { deny, ask: [rule] }, cwdLocal: tree.project, projectRoot: tree.project }) },
  })
  const agent = await openImported()
  ctx.approval.request = async () => { deny = [rule]; return 'allowed-once' }
  assert.equal((await run(agent, 'bash', push)).code, 'rule-deny')
})

test('an evaluation that throws denies in a governed Session and changes nothing in another', async (t) => {
  const broken = { rules: { deny: [{ get tool() { throw new Error('/secret') } }], ask: [] } }
  let entry = broken
  const { ctx, openPlain, run, codes } = makePolicy(t, { hooks: { governedBy: () => entry } })
  const agent = await openPlain()
  const failed = { ran: false, code: 'hook-error', text: 'Project rules could not be evaluated; action stopped.' }
  const outcome = async () => { const { ran, code, text } = await run(agent, 'bash', push); return { ran, code, text } }
  assert.deepEqual(await outcome(), failed)
  allowFirst(ctx)
  assert.deepEqual(await outcome(), failed, 'in the guard')
  assert.deepEqual(codes, ['hook-error', 'hook-error'])
  entry = undefined
  assert.equal((await outcome()).ran, true)
})

test('an error of another listener is not taken for an error of the rules', async (t) => {
  const { ctx, openImported, run, codes } = makePolicy(t, { rules: RULES })
  ctx.on('tools/pre-execute', async () => { throw new Error('other') })
  const agent = await openImported()
  for (const args of [push, { command: 'ls' }]) assert.equal((await run(agent, 'bash', args)).text, 'other')
  assert.ok(!codes.includes('hook-error'))
})
