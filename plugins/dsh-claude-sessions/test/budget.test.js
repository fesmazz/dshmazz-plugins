import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeConfig } from '../src/config.js'
import { buildModel } from '../src/normalize.js'
import { ok } from '../src/result.js'
import { toSeed, toSeedWithBreaks } from '../src/seed.js'
import { buildModelForScenario, runLines } from './fixtures/golden-harness.js'
import { makeService, plain } from './helpers/service.js'
import { startWork } from './helpers/work-time.js'
import './helpers/umask.js'

// AC-14 (context-reconstruction.md section 5): the size budget. Per-block caps
// cut with an omission note, tool results shrink to 2 KiB, whole turns are
// dropped oldest-first (never the summary, never the last turn), the entry cap
// holds, the truncation notes are recorded, and the model stays valid — with a
// fake clock supplied by the harness (all timestamps are synthetic).

const CWD = '/Users/example/work/demo-budget'
const VERSION = '2.1.353'

let seq = 0
const uid = () => `n${seq++}`

const base = (type, uuid, parent) => ({
  type, uuid, parentUuid: parent ?? null, isSidechain: false, isMeta: false,
  isCompactSummary: false, timestamp: '2026-01-01T00:00:00.000Z', cwd: CWD, version: VERSION,
})

const userPrompt = (uuid, parent, text) => ({
  ...base('user', uuid, parent), origin: { kind: 'human' }, turnOrigin: 'human',
  promptSource: 'sdk', message: { role: 'user', content: text },
})

const assistantText = (uuid, parent, text) => ({
  ...base('assistant', uuid, parent), isApiErrorMessage: false, apiBlockIndex: 0,
  message: { role: 'assistant', id: uid(), model: 'neutral-model', content: [{ type: 'text', text }] },
})

const toolResult = (uuid, parent, callId, text) => ({
  ...base('user', uuid, parent), message: {
    role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: [{ type: 'text', text }] }],
  },
})

const toolUse = (uuid, parent, callId, name = 'neutral-tool', input = {}) => ({
  ...base('assistant', uuid, parent), isApiErrorMessage: false, apiBlockIndex: 0,
  message: { role: 'assistant', id: uid(), model: 'neutral-model', content: [{ type: 'tool_use', id: callId, name, input }] },
})

/** Deterministic neutral text of `words` tokens. */
function bigText(words) {
  return Array.from({ length: words }, (_, i) => `word-${i}`).join(' ')
}

/** `turns` plain prompt/answer turns, each of `words` tokens. */
function transcript(turns, words) {
  const lines = []
  let parent = null
  for (let i = 0; i < turns; i++) {
    const u = userPrompt(uid(), parent, bigText(words))
    const a = assistantText(uid(), u.uuid, bigText(words))
    lines.push(u, a)
    parent = a.uuid
  }
  return lines
}

function warning(model, code) {
  return model.diagnostics.warnings.find((w) => w.code === code)
}

test('a text block over its cap is cut to 75%/25% with an omission note', async () => {
  const u = userPrompt(uid(), null, 'start')
  const lines = [u, assistantText(uid(), u.uuid, bigText(6000))] // ~40 KB
  const result = await runLines(lines, { opts: { assistantTextMaxBytes: 2000 } })
  assert.equal(result.ok, true, result.message)
  const model = result.value
  const assistant = model.entries.find((e) => e.kind === 'assistant')
  const text = assistant.blocks.find((b) => b.type === 'text').text
  assert.ok(/\[[0-9]+ bytes omitted by the import\]/.test(text), 'omission note missing')
  assert.ok(model.context.truncation.bytesCut > 0, 'bytesCut not recorded')
  assert.ok(model.context.truncation.reasons.includes('block-cap'), 'block-cap reason missing')
})

test('whole turns are dropped oldest-first, never the summary and never the last turn', async () => {
  // A small budget forces the oldest turns out; the last turn survives.
  const lines = transcript(8, 40) // 8 turns, ~250 bytes each
  const result = await runLines(lines, { opts: { budgetBytes: 700 } })
  assert.equal(result.ok, true, result.message)
  const model = result.value
  assert.ok(model.context.truncation.entriesDropped > 0, 'no turns dropped')
  assert.ok(model.context.truncation.reasons.includes('turn-drop'), 'turn-drop reason missing')
  const lastPrompt = [...model.entries].reverse().find((e) => e.kind === 'user')
  assert.ok(lastPrompt, 'last turn was dropped')
  // The dropped-entries notice sits right after the (absent) summary, i.e. first.
  assert.equal(model.entries[0].kind, 'notice')
  assert.equal(model.entries[0].noticeKind, 'other')
  assert.match(model.entries[0].text, /earlier entries from this conversation are not included/)
})

test('over-budget: a single turn larger than the budget is kept and flagged', async () => {
  const u = userPrompt(uid(), null, bigText(800))
  const lines = [u, assistantText(uid(), u.uuid, bigText(800))]
  const result = await runLines(lines, { opts: { budgetBytes: 100 } })
  assert.equal(result.ok, true, result.message)
  const model = result.value
  assert.equal(model.context.truncation.entriesDropped, 0, 'the only turn was dropped')
  assert.equal(model.entries.filter((e) => e.kind === 'user').length, 1, 'last turn must be kept')
  assert.equal(warning(model, 'over-budget')?.count, 1, 'over-budget not flagged')
})

test('tool results are shrunk to 2 KiB while over budget (result-cap)', async () => {
  const callId = uid()
  const u = userPrompt(uid(), null, 'run')
  const call = toolUse(uid(), u.uuid, callId)
  const res = toolResult(uid(), call.uuid, callId, bigText(1200)) // ~6 KB
  const lines = [u, call, res]
  const result = await runLines(lines, { opts: { budgetBytes: 4000 } })
  assert.equal(result.ok, true, result.message)
  const model = result.value
  const tr = model.entries.find((e) => e.kind === 'tool_result')
  assert.ok(tr.blocks[0].text.length <= 2048 + 64, 'tool result not shrunk to 2 KiB')
  assert.ok(model.context.truncation.reasons.includes('result-cap'), 'result-cap reason missing')
  assert.ok(tr.truncated.originalBytes > 6000, 'the uncut size is not recorded')
  assert.equal(tr.blocks.length, 2)
  assert.equal(tr.blocks[1].text, `[truncated: ${tr.truncated.originalBytes} bytes in the original; the start and the end of each cut text are shown]`)
})

test('the entry cap drops oldest turns and records max-entries', async () => {
  const lines = transcript(10, 10)
  const result = await runLines(lines, { opts: { maxEntries: 6 } })
  assert.equal(result.ok, true, result.message)
  const model = result.value
  assert.ok(model.context.truncation.entriesDropped > 0)
  assert.ok(model.context.truncation.reasons.includes('max-entries'), 'max-entries reason missing')
  assert.ok(model.entries.length <= 6 + 1, 'entry cap not honoured (plus the drop notice)')
})

test('a budgeted model stays valid', async () => {
  const lines = transcript(12, 60)
  const result = await runLines(lines, { opts: { budgetBytes: 1000, maxEntries: 20 } })
  assert.equal(result.ok, true, result.message)
  // The result is a validated NormalizedSession (buildModel validates last).
  assert.equal(result.value.schemaVersion, '1.1')
  assert.equal(result.value.context.truncation.entriesDropped >= 0, true)
})

test('a result cut by several rules keeps its first size and one whole note', async () => {
  const callId = uid()
  const u = userPrompt(uid(), null, 'run')
  const call = toolUse(uid(), u.uuid, callId)
  const res = toolResult(uid(), call.uuid, callId, 'z'.repeat(9000))
  const result = await runLines([u, call, res], { opts: { budgetBytes: 50, toolResultMaxBytes: 60 } })
  assert.equal(result.ok, true, result.message)
  const tr = result.value.entries.find((e) => e.kind === 'tool_result')
  assert.deepEqual(tr.truncated, { originalBytes: 9000 })
  assert.equal(tr.blocks.length, 2)
  assert.equal(tr.blocks[1].text, '[truncated: 9000 bytes in the original; the start and the end of each cut text are shown]')
})

test('scenario G18: 2000 turns under a small budget keep the newest whole turns', async () => {
  const budgetBytes = 64 * 1024
  const whole = await buildModelForScenario('G18')
  const { entries, context: { truncation } } = await buildModelForScenario('G18', { opts: { budgetBytes } })
  const [note, ...kept] = entries
  assert.deepEqual([note.kind, note.noticeKind], ['notice', 'other'])
  assert.deepEqual(truncation.reasons, ['turn-drop'])
  assert.equal(truncation.entriesDropped, whole.entries.length - kept.length)
  assert.match(note.text, new RegExp(`^${truncation.entriesDropped} earlier entries`))
  // The end of the history, from a prompt on, so no turn is cut in two.
  assert.deepEqual(kept, whole.entries.slice(-kept.length))
  assert.deepEqual([kept[0].kind, kept.at(-1).kind], ['user', 'assistant'])
  const bytes = kept.flatMap(({ blocks }) => blocks).reduce((sum, { text }) => sum + text.length, 0)
  assert.ok(bytes <= budgetBytes && bytes > budgetBytes / 2, `${bytes} bytes`)
})

// T-15: each step over the list must be linear. The work of one of these files took 18 s
// of processor time and more while the total was counted again after each cut.
test('the preview of a long session over the budget costs linear time', async (t) => {
  const result = 'y'.repeat(100)
  const shapes = {
    'one turn of many calls': (made, i) => made.call('Bash', { command: 'x'.repeat(400) }, result),
    'many turns': (made, i) => made.prompt(`go ${i}`).call('Bash', { command: 'x'.repeat(400) }, result),
    'many calls under the budget': (made, i) => made.call('Bash', { command: 'ls' }, 'y'),
    'results of 10 KB': (made) => made.call('Bash', { command: 'ls' }, 'a line of a result\n'.repeat(530)),
    'results of 10 KB that are not ASCII': (made) => made.call('Bash', { command: 'ls' }, 'uma li\u00E7\u00E3o \u2014 sim\n'.repeat(430)),
    'many tools without a safe name': (made, i) => made.call(`t\u00F6ol ${i}`, { command: 'x'.repeat(400) }, result),
  }
  for (const [name, add] of Object.entries(shapes)) {
    const setup = makeService(t, { transcripts: ({ project }) => {
      const made = plain(project)
      for (let i = 0; i < 2500; i++) add(made, i)
      return [made]
    } })
    const done = startWork()
    const shown = await setup.preview()
    done(name)
    assert.equal(shown.ok, true, shown.message)
  }
})

test('a turn that fits exactly is kept, and one byte less drops it', async () => {
  const lines = transcript(3, 10)
  const whole = await runLines(lines)
  const bytesOf = ({ blocks }) => blocks.reduce((sum, { text }) => sum + Buffer.byteLength(text), 0)
  const total = whole.value.entries.reduce((sum, entry) => sum + bytesOf(entry), 0)
  for (const [budgetBytes, entriesDropped] of [[total, 0], [total - 1, 2], [total / 3, 4], [1, 4]]) {
    const { value } = await runLines(lines, { opts: { budgetBytes } })
    assert.equal(value.context.truncation.entriesDropped, entriesDropped, String(budgetBytes))
  }
})

/** How often the event loop went round while `work` ran. */
async function roundsDuring(work) {
  let rounds = 0
  let isOver = false
  const count = () => { rounds++; if (!isOver) setImmediate(count) }
  setImmediate(count)
  const done = await work()
  isOver = true
  return { rounds, done }
}

test('the steps over a whole session let the event loop go on between the entries', async () => {
  const lines = [userPrompt(uid(), null, 'go')]
  for (let i = 0; i < 2000; i++) {
    const call = toolUse(uid(), lines.at(-1).uuid, `c${i}`)
    lines.push(call, toolResult(uid(), call.uuid, `c${i}`, 'z'.repeat(3000)))
  }
  // This store answers at once, so every round is a break of a step.
  const store = { readLine: async (ref, { i }) => ok(lines[i]), readCustomTitle: async () => ok(null) }
  const selection = { plan: { mode: 'whole' }, picks: lines.map(({ type, uuid }, i) => ({ segment: 'post', node: { i, type, uuid, tsMs: 0 } })) }
  const { rounds, done: model } = await roundsDuring(() => buildModel(store, { transcriptId: 't', folderKey: 'f' }, {}, selection))
  assert.equal(model.ok, true, model.message)
  assert.ok(rounds > 4000 / 100, `the budget: ${rounds} rounds`)

  const options = { sessionId: 'claude-x', cwdLocal: '/w', nowMs: 0, config: normalizeConfig({}).config }
  const seed = await roundsDuring(() => toSeedWithBreaks(model.value, options))
  assert.ok(seed.rounds > 4000 / 100, `the seed: ${seed.rounds} rounds`)
  assert.deepEqual(seed.done, toSeed(model.value, options))
})

test('one message with thousands of calls has breaks too', async () => {
  const prompt = userPrompt(uid(), null, 'go')
  const call = toolUse(uid(), prompt.uuid, 'c0')
  call.message.content = Array.from({ length: 2000 }, (_, i) => ({ type: 'tool_use', id: `c${i}`, name: i % 2 === 0 ? 'neutral-tool' : 'Bash', input: { command: 'ls' } }))
  const model = await runLines([prompt, call])
  const { rounds } = await roundsDuring(() => toSeedWithBreaks(model.value, { sessionId: 'claude-x', cwdLocal: '/w', nowMs: 0, config: normalizeConfig({}).config }))
  // A step for each of the 2000 calls and of their result entries, for 1000 answers of
  // `Bash` and for 1000 quoted results.
  assert.ok(rounds > 6000 / 70, `${rounds} rounds`)
})
