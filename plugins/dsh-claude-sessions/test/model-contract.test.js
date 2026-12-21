import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { validateModel, SCHEMA_VERSION } from '../src/model.js'

// The frozen synthetic 1.1 model (plan 4 "Frozen models"). It is the single
// byte-stable representative of the current schemaVersion and passes every
// invariant; each mutation below breaks exactly one invariant.
const frozen = JSON.parse(readFileSync(new URL('./fixtures/models/1.1.json', import.meta.url), 'utf8'))

const clone = (value) => JSON.parse(JSON.stringify(value))
const reject = (model, invariant) => {
  const result = validateModel(model)
  assert.equal(result.ok, false, 'expected the model to be rejected')
  assert.equal(result.code, 'model-invalid')
  assert.match(result.message, new RegExp(`invariant ${invariant}`))
}

test('SCHEMA_VERSION is 1.1', () => {
  assert.equal(SCHEMA_VERSION, '1.1')
})

test('the frozen 1.1 model validates', () => {
  assert.deepEqual(validateModel(frozen), { ok: true, value: true })
})

test('a newer minor is accepted and unknown fields are ignored', () => {
  const model = clone(frozen)
  model.schemaVersion = '1.2'
  model.extraUnknownField = { anything: true }
  assert.equal(validateModel(model).ok, true)
})

test('a missing or malformed schemaVersion gives model-version', () => {
  for (const badVersion of [undefined, '', '1', '1.0.0', 'abc', 'one.two']) {
    const model = clone(frozen)
    model.schemaVersion = badVersion
    const result = validateModel(model)
    assert.equal(result.ok, false, `schemaVersion ${JSON.stringify(badVersion)} should be rejected`)
    assert.equal(result.code, 'model-version')
  }
})

test('an older minor or another major gives model-version', () => {
  const older = clone(frozen)
  older.schemaVersion = '1.0'
  assert.equal(validateModel(older).code, 'model-version')

  const otherMajor = clone(frozen)
  otherMajor.schemaVersion = '2.0'
  assert.equal(validateModel(otherMajor).code, 'model-version')
})

test('a non-object model is model-invalid, never a throw', () => {
  for (const value of [null, undefined, 42, 'text', []]) {
    const result = validateModel(value)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'model-invalid')
  }
})

test('invariant 1: duplicate entry id is rejected', () => {
  const model = clone(frozen)
  model.entries[1].id = model.entries[0].id
  reject(model, 1)
})

test('invariant 1: a summary that is not the first entry is rejected', () => {
  const model = clone(frozen)
  const summary = model.entries[0]
  model.entries[0] = model.entries[1]
  model.entries[1] = summary
  reject(model, 1)
})

test('invariant 1: more than one summary is rejected', () => {
  const model = clone(frozen)
  model.entries.push({ kind: 'summary', id: 'entry-summary-2', tsMs: 1700000000600, text: 'second summary' })
  reject(model, 1)
})

test('invariant 2: a call without a result is rejected', () => {
  const model = clone(frozen)
  model.entries = model.entries.filter((e) => e.kind !== 'tool_result')
  reject(model, 2)
})

test('invariant 2: an orphan result is rejected', () => {
  const model = clone(frozen)
  const result = model.entries.find((e) => e.kind === 'tool_result')
  result.callId = 'call-never-made'
  reject(model, 2)
})

test('invariant 2: a duplicate call id is rejected', () => {
  const model = clone(frozen)
  const assistant = model.entries.find((e) => e.kind === 'assistant')
  assistant.blocks.push({ type: 'tool_use', callId: 'call-read-1', name: 'Read', input: {} })
  reject(model, 2)
})

test('invariant 2: a result that precedes its call is rejected', () => {
  const model = clone(frozen)
  const assistant = model.entries.find((e) => e.kind === 'assistant')
  const result = model.entries.find((e) => e.kind === 'tool_result')
  const ai = model.entries.indexOf(assistant)
  const ri = model.entries.indexOf(result)
  model.entries[ai] = result
  model.entries[ri] = assistant
  reject(model, 2)
})

test('invariant 3: authority "user" only on human prompts', () => {
  const notice = clone(frozen)
  const n = notice.entries.find((e) => e.kind === 'notice')
  n.authority = 'user'
  reject(notice, 3)

  const user = clone(frozen)
  const u = user.entries.find((e) => e.kind === 'user')
  u.authority = 'none'
  reject(user, 3)
})

test('invariant 3: notice kinds are limited to those a line class produces', () => {
  const model = clone(frozen)
  const notice = model.entries.find((e) => e.kind === 'notice')
  notice.noticeKind = 'injected-instruction'
  reject(model, 3)
})

test('invariant 4: an absolute storeKey is rejected', () => {
  const model = clone(frozen)
  model.source.storeKey = '/absolute/store-key'
  reject(model, 4)
})

test('invariant 4: an absolute sidecar name is rejected', () => {
  const model = clone(frozen)
  const result = model.entries.find((e) => e.kind === 'tool_result')
  result.sidecar = '/absolute/sidecar.txt'
  reject(model, 4)
})

test('invariant 5: malformed truncation accounting is rejected', () => {
  const negative = clone(frozen)
  negative.context.truncation.bytesCut = -1
  reject(negative, 5)

  const missing = clone(frozen)
  delete missing.context.truncation
  reject(missing, 5)
})

test('invariant 6: a non-integer number is rejected', () => {
  const model = clone(frozen)
  model.source.byteLength = 12.5
  reject(model, 6)
})

test('invariant 6: NUL in text is rejected', () => {
  const model = clone(frozen)
  model.entries[0].text = 'sum\u0000mary'
  reject(model, 6)
})

test('invariant 6: a lone surrogate in text is rejected', () => {
  for (const text of ['bad \ud800 surrogate', 'trailing lone high \ud800', 'trailing lone low \udc00']) {
    const model = clone(frozen)
    model.entries[0].text = text
    reject(model, 6)
  }
})

test('invariant 7: a tool_result holding a non text/image block is rejected', () => {
  const model = clone(frozen)
  const result = model.entries.find((e) => e.kind === 'tool_result')
  result.blocks.push({ type: 'tool_use', callId: 'x', name: 'Read', input: {} })
  reject(model, 7)
})

test('invariant 7: a LinkRef with neither localId nor claudeId is rejected', () => {
  const model = clone(frozen)
  model.links.push({ localId: null, claudeId: null, via: 'reminder', asserter: 'parent-reminder', ambiguous: false, nameHint: null })
  reject(model, 7)
})

test('a storeKey or sidecar with a dot or dot-dot segment is model-invalid (C3)', () => {
  const toolEntry = frozen.entries.findIndex((e) => e.kind === 'tool_result')
  for (const bad of ['.', '..', '../x', 'a/../b', 'a//b', '/abs']) {
    const m = clone(frozen)
    m.source.storeKey = bad
    assert.equal(validateModel(m).code, 'model-invalid', `storeKey ${bad}`)
    if (toolEntry !== -1) {
      const n = clone(frozen)
      n.entries[toolEntry].sidecar = bad
      assert.equal(validateModel(n).code, 'model-invalid', `sidecar ${bad}`)
    }
  }
})
