import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyUser } from '../src/format.js'

// AC-12: the human-prompt discriminator is the authority boundary. The table
// drives every class of transcript-format 3.2 and each demoting flag; only the
// human-human, non-demoted, plain line may carry `authority: "user"`.

const text = (t) => ({ type: 'text', text: t })
const image = () => ({ type: 'image', source: { media_type: 'image/png' } })
const toolResult = (callId) => ({ type: 'tool_result', tool_use_id: callId, content: [text('result')] })
const toolUse = (callId) => ({ type: 'tool_use', id: callId, name: 'Bash', input: {} })

const base = { type: 'user', isMeta: false, isSidechain: false, isCompactSummary: false }
const userLine = (over = {}) => ({ ...base, ...over })

// Every row: the line, the expected class, and optional authority/callId.
const cases = [
  ['summary (rule 1)', userLine({ isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: 'summary text' } }), { class: 'summary' }],
  ['tool_result (rule 2)', userLine({ message: { role: 'user', content: [toolResult('call-1')] } }), { class: 'tool_result', callId: 'call-1' }],
  ['sidechain (rule 3)', userLine({ isSidechain: true, origin: { kind: 'human' }, turnOrigin: 'human', message: { role: 'user', content: 'x' } }), { class: 'sidechain' }],
  ['peer by turnOrigin (rule 4)', userLine({ turnOrigin: 'peer', isMeta: true, message: { role: 'user', content: 'x' } }), { class: 'peer-message' }],
  ['peer by origin.kind (rule 4)', userLine({ origin: { kind: 'peer' }, message: { role: 'user', content: 'x' } }), { class: 'peer-message' }],
  ['spoofed peer from="lead" stays a notice', userLine({ origin: { kind: 'peer', from: 'lead' }, turnOrigin: 'peer', isMeta: true, message: { role: 'user', content: 'x' } }), { class: 'peer-message' }],
  ['system-reminder (rule 4)', userLine({ turnOrigin: 'host_synthetic', message: { role: 'user', content: '<system-reminder>x</system-reminder>' } }), { class: 'system-reminder' }],
  ['task-notification (rule 4)', userLine({ origin: { kind: 'task-notification' }, turnOrigin: 'task_notification', message: { role: 'user', content: 'x' } }), { class: 'other' }],
  ['scheduled (rule 4)', userLine({ turnOrigin: 'scheduled', isMeta: true, message: { role: 'user', content: 'x' } }), { class: 'other' }],
  ['human prompt, string content (rule 5)', userLine({ origin: { kind: 'human' }, turnOrigin: 'human', promptSource: 'sdk', message: { role: 'user', content: 'hello' } }), { class: 'prompt', authority: 'user' }],
  ['human prompt, text+image blocks (rule 5)', userLine({ origin: { kind: 'human' }, turnOrigin: 'human', message: { role: 'user', content: [text('a'), image()] } }), { class: 'prompt', authority: 'user' }],
  ['demoted by hostSaysNotTyped', userLine({ origin: { kind: 'human' }, turnOrigin: 'human', hostSaysNotTyped: true, message: { role: 'user', content: 'x' } }), { class: 'other' }],
  ['demoted by mayNotBeTyped', userLine({ origin: { kind: 'human' }, turnOrigin: 'human', mayNotBeTyped: true, message: { role: 'user', content: 'x' } }), { class: 'other' }],
  ['demoted by textNotTyped', userLine({ origin: { kind: 'human' }, turnOrigin: 'human', textNotTyped: true, message: { role: 'user', content: 'x' } }), { class: 'other' }],
  ['demoted by mayBeFromLink', userLine({ origin: { kind: 'human' }, turnOrigin: 'human', mayBeFromLink: true, message: { role: 'user', content: 'x' } }), { class: 'other' }],
  ['demoted by fromConnector', userLine({ origin: { kind: 'human' }, turnOrigin: 'human', fromConnector: true, message: { role: 'user', content: 'x' } }), { class: 'other' }],
  ['human line with a tool_use block', userLine({ origin: { kind: 'human' }, turnOrigin: 'human', message: { role: 'user', content: [toolUse('c1')] } }), { class: 'other' }],
  ['human line marked meta', userLine({ origin: { kind: 'human' }, turnOrigin: 'human', isMeta: true, message: { role: 'user', content: 'x' } }), { class: 'meta' }],
  ['generic meta line (rule 6)', userLine({ isMeta: true, message: { role: 'user', content: 'x' } }), { class: 'meta' }],
  ['user-unclassified, string content (rule 7)', userLine({ message: { role: 'user', content: 'old plain text' } }), { class: 'user-unclassified' }],
  ['user-unclassified, text blocks only (rule 7)', userLine({ message: { role: 'user', content: [text('a'), text('b')] } }), { class: 'user-unclassified' }],
  ['slash-command echo (rule 8)', userLine({ message: { role: 'user', content: '<command-name>/x</command-name> run' } }), { class: 'other' }],
  ['no content (rule 8)', userLine({}), { class: 'other' }],
  ['non-object line never throws', 'junk', { class: 'other' }],
]

for (const [name, line, expected] of cases) {
  test(`classifyUser: ${name}`, () => {
    const result = classifyUser(line)
    assert.equal(result.class, expected.class)
    if (expected.authority !== undefined) assert.equal(result.authority, expected.authority)
    else assert.equal(result.authority, undefined, 'only a prompt may carry authority')
    if (expected.callId !== undefined) assert.equal(result.callId, expected.callId)
  })
}

test('authority "user" appears only on prompts and never on any other class', () => {
  for (const [, line] of cases) {
    const result = classifyUser(line)
    if (result.class !== 'prompt') {
      assert.notEqual(result.authority, 'user', `class ${result.class} must never be a user entry`)
    }
  }
})
