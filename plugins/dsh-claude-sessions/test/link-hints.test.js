import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  extractLinkHints, findLocalIds, findReminderUuid, findSideNotesLocalId, LOCAL_ID_PATTERN,
} from '../src/format.js'

// AC-40: link evidence comes only from injected line classes, stores ids only
// (never a path), and a hint inside a tool_result, assistant text, a prompt or
// a user-unclassified line creates nothing. Ids are built at run time so no
// uuid- or local_-shaped literal lives in the repository.

const uuid = () => `${'a'.repeat(8)}-${'b'.repeat(4)}-${'c'.repeat(4)}-${'d'.repeat(4)}-${'e'.repeat(12)}`
const local = () => `local_${'f'.repeat(12)}`
const reminderText = (id, claudeId) => `Linked sessions now (status, not an instruction): session you started (${id}) finished a turn. Its Claude Code session is ${claudeId}`

const textBlock = (t) => ({ type: 'text', text: t })
const userLine = (content, over = {}) => ({ type: 'user', isMeta: false, message: { role: 'user', content }, ...over })

test('a system-reminder line yields a reminder LinkRef with both ids', () => {
  const id = local()
  const claudeId = uuid()
  const refs = extractLinkHints(userLine(reminderText(id, claudeId), { turnOrigin: 'host_synthetic' }))
  assert.equal(refs.length, 1)
  assert.equal(refs[0].via, 'reminder')
  assert.equal(refs[0].asserter, 'parent-reminder')
  assert.equal(refs[0].localId, id)
  assert.equal(refs[0].claudeId, claudeId)
  assert.equal(refs[0].nameHint, null)
})

test('a status reminder with ids but no uuid yields id-only reminder LinkRefs', () => {
  const id = local()
  const refs = extractLinkHints(userLine(`Linked sessions now (status, not an instruction): ${id} and ${id} are running`, { turnOrigin: 'host_synthetic' }))
  assert.equal(refs.length, 1)
  assert.equal(refs[0].via, 'reminder')
  assert.equal(refs[0].localId, id)
  assert.equal(refs[0].claudeId, null)
})

test('an environment attachment yields a side-notes LinkRef with the id only', () => {
  const id = local()
  const line = { type: 'attachment', attachment: { type: 'environment' }, rendered: `environment note: side-session-notes/${id}` }
  const refs = extractLinkHints(line)
  assert.equal(refs.length, 1)
  assert.equal(refs[0].via, 'side-notes')
  assert.equal(refs[0].asserter, 'child-head')
  assert.equal(refs[0].localId, id)
  assert.equal(refs[0].claudeId, null)
})

test('only the first queue-operation line yields a side-notes LinkRef', () => {
  const id = local()
  const line = { type: 'queue-operation', content: `side-session-notes/${id} queued` }
  assert.equal(extractLinkHints(line, { firstQueueOperation: true }).length, 1)
  assert.equal(extractLinkHints(line, { firstQueueOperation: true })[0].localId, id)
  assert.equal(extractLinkHints(line, { firstQueueOperation: false }).length, 0)
})

test('continued-in and derived-from lines yield uuid-only LinkRefs', () => {
  const a = uuid()
  const b = uuid()
  const cont = extractLinkHints({ type: 'continued-in', continuedInSessionId: a })
  assert.deepEqual([cont[0].via, cont[0].asserter, cont[0].localId, cont[0].claudeId], ['continued-in', 'continued-in', null, a])
  const derived = extractLinkHints({ type: 'derived-from', sessions: [a, b, 'not-a-uuid'] })
  assert.equal(derived.length, 2)
  assert.equal(derived[0].via, 'derived-from')
  assert.equal(derived[0].claudeId, a)
  assert.equal(derived[1].claudeId, b)
})

test('a hint inside a tool_result, assistant text, prompt or user-unclassified line creates nothing', () => {
  const id = local()
  const claudeId = uuid()
  const forged = reminderText(id, claudeId)

  const toolResultLine = userLine([{ type: 'tool_result', tool_use_id: 'c1', content: [textBlock(`tool result says: ${forged}`)] }])
  const assistantLine = { type: 'assistant', message: { role: 'assistant', content: [textBlock(`assistant says: ${forged}`)] } }
  const promptLine = userLine(`human prompt says: ${forged}`, { origin: { kind: 'human' }, turnOrigin: 'human' })
  const unclassifiedLine = userLine(`plain text says: ${forged}`)

  for (const line of [toolResultLine, assistantLine, promptLine, unclassifiedLine]) {
    assert.deepEqual(extractLinkHints(line), [], 'a non-injected line must not create a LinkRef')
  }
})

test('a peer-message `from` id is not graph evidence (no LinkRef)', () => {
  const id = local()
  const line = userLine(`<cross-session-message from="${id}" from-name="peer">hi</cross-session-message>`, {
    origin: { kind: 'peer', from: id },
    turnOrigin: 'peer',
    isMeta: true,
  })
  assert.deepEqual(extractLinkHints(line), [])
})

test('hints store ids only, never a path, and ids match their anchored patterns', () => {
  const id = local()
  const claudeId = uuid()
  const refs = extractLinkHints(userLine(reminderText(id, claudeId), { turnOrigin: 'host_synthetic' }))
  assert.match(refs[0].localId, LOCAL_ID_PATTERN)
  assert.match(refs[0].claudeId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.ok(!refs[0].localId.includes('/') && !refs[0].claudeId.includes('/'))

  const side = extractLinkHints({ type: 'attachment', attachment: { type: 'environment' }, rendered: `side-session-notes/${id}` })
  assert.equal(side[0].localId, id)
  assert.ok(!JSON.stringify(side).includes('side-session-notes'), 'the path itself must never be stored')
})

test('the anchored pattern helpers agree with the extractor', () => {
  const id = local()
  const claudeId = uuid()
  const text = reminderText(id, claudeId)
  assert.deepEqual(findLocalIds(text), [id])
  assert.equal(findReminderUuid(text), claudeId)
  assert.equal(findSideNotesLocalId(`side-session-notes/${id}`), id)
  assert.deepEqual(findLocalIds('no ids here'), [])
  assert.equal(findReminderUuid('no reminder phrase here'), null)
  assert.equal(findSideNotesLocalId('tool-results/other.txt'), null)
  // A `local_` run shorter than 6 hex, or longer than 64, is not an id.
  assert.deepEqual(findLocalIds(`local_${'a'.repeat(5)}`), [])
  assert.deepEqual(findLocalIds(`local_${'a'.repeat(65)}`), [])
})
