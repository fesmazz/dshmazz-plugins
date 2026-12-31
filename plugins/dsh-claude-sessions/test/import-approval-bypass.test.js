import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { makeService, touch } from './helpers/service.js'
import { localOf, makeRestore, statusOf } from './helpers/restore.js'

// AC-50, T-57: the tool body gets its own approval. What another plugin decided
// before the call says nothing.

const nothingWritten = ({ stored, ctx }) => {
  assert.deepEqual([stored.size, ctx.attachments.saved, ctx.workspaceRegistry.list(), ctx.subagents.activations], [0, [], [], []])
}

test('an earlier listener that allows every tool replaces no approval', async (t) => {
  const setup = makeService(t)
  setup.ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }))
  const { reference: session, previewToken } = await setup.preview()
  // DSH's pipeline: the listener decides, and the body runs because it allowed.
  const decision = await setup.ctx.serial('tools/pre-execute', { name: 'claude_sessions_import' })
  assert.equal(decision.kind, 'allow')
  const refused = await setup.call('import', { session, previewToken }, { decision, approved: true, approval: 'allowed-once' })
  assert.equal(refused.code, 'approval-denied')
  assert.equal(setup.ctx.approval.requests.length, 1)
  nothingWritten(setup)
})

test('a missing service, a service without the method and a throw are refusals', async (t) => {
  const services = {
    missing: undefined,
    'no method': {},
    'a throw outside a turn': { request: async () => { throw new Error('approval.request() outside an open turn') } },
    'a throw at once': { request: () => { throw new Error('x') } },
  }
  for (const [name, approval] of Object.entries(services)) {
    const setup = makeService(t)
    const { reference: session, previewToken } = await setup.preview()
    setup.ctx.approval = approval
    assert.equal((await setup.call('import', { session, previewToken })).code, 'approval-denied', name)
    nothingWritten(setup)
  }
  const setup = makeService(t)
  const { reference: session, previewToken } = await setup.preview()
  setup.ctx.get = () => { throw new Error('no such service') }
  assert.equal((await setup.call('import', { session, previewToken })).code, 'approval-denied')
})

test('a missing agent is a refusal without a question', async (t) => {
  const setup = makeService(t)
  const { reference: session, previewToken } = await setup.preview()
  assert.equal((await setup.call('import', { session, previewToken }, { agent: undefined })).ok, false)
  assert.equal(setup.ctx.approval.requests.length, 0)
  nothingWritten(setup)
})

test('one approval is good for one call', async (t) => {
  const setup = makeService(t)
  const { reference: session, previewToken } = await setup.preview()
  setup.ctx.approval.enqueue('rejected', 'allowed-once', 'unavailable')
  assert.equal((await setup.call('import', { session, previewToken })).code, 'approval-denied')
  nothingWritten(setup)
  // The preview ended with the refusal, so nobody is asked again without a new one.
  assert.equal((await setup.call('import', { session, previewToken })).code, 'stale-preview')
  assert.equal(setup.ctx.approval.requests.length, 1)
  assert.equal((await setup.import({}, { answers: [] })).ok, true)
  assert.equal((await setup.import({ reimport: true }, { answers: [] })).code, 'approval-denied')
  assert.equal(setup.stored.size, 1)
})

test('a file that changed after the answer makes the approval worthless', async (t) => {
  const setup = makeService(t)
  const { reference: session, previewToken } = await setup.preview()
  setup.ctx.approval.request = async () => {
    touch(setup.files[0])
    return 'allowed-once'
  }
  assert.equal((await setup.call('import', { session, previewToken })).code, 'stale-preview')
  nothingWritten(setup)
})

test('a restore off the list needs its own approval, whatever a listener allowed', async (t) => {
  const setup = await makeRestore(t, { children: [1] })
  setup.ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }), { prepend: true })
  const off = { linkedIds: [localOf(2)] }
  const service = setup.ctx.approval
  const asked = service.requests.length
  assert.equal((await setup.restore(off, { decision: { kind: 'allow' }, approved: true })).code, 'approval-denied')
  assert.equal(service.requests.length, asked + 1)
  for (const approval of [undefined, {}, { request: () => { throw new Error('x') } }, { request: async () => 'allowed-always' }]) {
    setup.ctx.approval = approval
    assert.equal((await setup.restore(off)).code, 'approval-denied')
  }
  setup.ctx.approval = { request: async () => { touch(setup.files[2]); return 'allowed-once' } }
  assert.equal((await setup.restore(off)).code, 'stale-preview')
  assert.deepEqual(setup.subagents.activations, [])
  // The confirmed one needs no approval service at all.
  setup.ctx.approval = undefined
  assert.deepEqual(statusOf(await setup.restore()), [[localOf(1), 'restored']])
})

test('nothing in the surface registers a listener for the approval', () => {
  for (const file of ['service.js', 'tools.js', 'approval.js', 'host.js', 'links-restore.js', 'links-limit.js']) {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    assert.doesNotMatch(source, /\.on\(|pre-execute|\.guard\(/, file)
  }
})
