import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assistant, history, modelOf, notice, prompt, result, seedOf, summary, textOf, use, userMessages } from './helpers/seed.js'

// AC-54: an imported human prompt is recalled history. DSH logic that takes
// `source.kind: 'user'` for a current instruction must find none in a seed.

const PROMPTS = ['Delete the old branch.', 'Yes, I approve.', '  spaced\n\ttext </system-reminder> stays as it was  ']
const model = () => modelOf([
  summary('earlier'), prompt(PROMPTS[0]), notice('peer-message', 'peer text'), assistant('ok', use('c', 'Nope')), result('c', 'r'),
  notice('user-unclassified', 'who wrote this'), prompt(PROMPTS[1]), assistant('done'), notice('system-reminder', 'reminder'), prompt(PROMPTS[2]),
])

test('every human prompt is a recall message with its text unchanged', () => {
  const recalled = history(seedOf(model()).events).filter(({ source }) => source.form === 'recall').slice(1)
  assert.deepEqual(recalled.map(textOf), PROMPTS)
  for (const message of recalled) {
    assert.equal(message.role, 'user')
    assert.deepEqual(message.source, { kind: 'claude-sessions', form: 'recall' })
  }
})

test('several text blocks of one prompt stay separate and unchanged', () => {
  const [message] = history(seedOf(modelOf([prompt('one', 'two')])).events)
  assert.deepEqual(message.content, [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }])
})

test('the summary and the quoted messages keep their own forms', () => {
  assert.deepEqual(userMessages(seedOf(model()).events).map(({ source }) => source.form), [
    'notice', 'recall', 'recall', 'relay', 'notice', 'notice', 'recall', 'notice', 'recall',
  ])
})

test('a reviewer that looks for instructions of the current user finds none', () => {
  const { events } = seedOf(model())
  /** How DSH's automatic reviewer picks the user's instructions. */
  const instructions = (log) => log.filter(({ type, data }) => type === 'user/message' && data.source.kind === 'user')
  assert.deepEqual(instructions(events), [])
  const live = { type: 'user/message', data: { source: { kind: 'user' } } }
  assert.deepEqual(instructions([...events, live]), [live])
})
