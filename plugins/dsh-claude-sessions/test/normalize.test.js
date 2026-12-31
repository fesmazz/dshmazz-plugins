import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runLines } from './fixtures/golden-harness.js'
import './helpers/umask.js'

// normalize.test.js (context-reconstruction.md section 10): merging, pairing,
// notice classes and `noticeKinds`, and sanitization; including the spoofed
// `from="lead"` case of AC-12.

const id = (hex) => `${hex.repeat(8)}-${hex.repeat(4)}-${hex.repeat(4)}-${hex.repeat(4)}-${hex.repeat(12)}`
const CWD = '/Users/example/work/demo'
const VERSION = '2.1.353'

const base = (type, uuid, parent) => ({
  type, uuid, parentUuid: parent ?? null, isSidechain: false, isMeta: false,
  isCompactSummary: false, timestamp: '2026-01-01T00:00:00.000Z', cwd: CWD,
  version: VERSION,
})

const userPrompt = (uuid, parent, text) => ({
  ...base('user', uuid, parent), origin: { kind: 'human' }, turnOrigin: 'human',
  promptSource: 'sdk', message: { role: 'user', content: text },
})

const assistantBlocks = (uuid, parent, messageId, blocks, apiBlockIndex = 0) => ({
  ...base('assistant', uuid, parent), isApiErrorMessage: false, apiBlockIndex,
  message: { role: 'assistant', id: messageId, model: 'neutral-model', content: blocks },
})

const toolResult = (uuid, parent, toolUseId, text) => ({
  ...base('user', uuid, parent), message: {
    role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: [{ type: 'text', text }] }],
  },
})

const text = (t) => ({ type: 'text', text: t })
const toolUse = (callId, input = {}) => ({ type: 'tool_use', id: callId, name: 'neutral-tool', input })

/** A 24-byte PNG header, enough for the image check. */
function smallPng() {
  const bytes = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
  bytes.write('IHDR', 12, 'latin1')
  bytes.writeUInt32BE(2, 16)
  bytes.writeUInt32BE(3, 20)
  return { type: 'image', source: { type: 'base64', media_type: 'image/png', data: bytes.toString('base64') } }
}

function assistantEntries(model) {
  return model.entries.filter((e) => e.kind === 'assistant')
}

test('split assistant lines with one message.id are merged and ordered by apiBlockIndex', async () => {
  const u = id('1')
  const msgId = id('2')
  const lines = [
    userPrompt(u, null, 'hello'),
    assistantBlocks(id('3'), u, msgId, [text('part 0')], 0),
    assistantBlocks(id('4'), u, msgId, [text('part 2')], 2),
    assistantBlocks(id('5'), u, msgId, [text('part 1')], 1),
  ]
  const result = await runLines(lines)
  assert.equal(result.ok, true)
  const assistants = assistantEntries(result.value)
  assert.equal(assistants.length, 1, 'one merged assistant entry')
  assert.deepEqual(assistants[0].blocks.map((b) => b.text), ['part 0', 'part 1', 'part 2'])
})

test('a missing tool result is synthesized and marks the tail interrupted', async () => {
  const u = id('1')
  const callId = id('2')
  const lines = [
    userPrompt(u, null, 'run'),
    assistantBlocks(id('3'), u, id('4'), [toolUse(callId)]),
  ]
  const result = await runLines(lines)
  assert.equal(result.ok, true)
  assert.equal(result.value.context.interruptedTail, true)
  const tr = result.value.entries.find((e) => e.kind === 'tool_result')
  assert.ok(tr.synthetic)
  assert.equal(tr.isError, true)
})

test('an orphan result is dropped and counted; a duplicate result is dropped', async () => {
  const u = id('1')
  const callId = id('2')
  const lines = [
    userPrompt(u, null, 'run'),
    toolResult(id('3'), u, id('9'), 'orphan'),
    assistantBlocks(id('4'), u, id('5'), [toolUse(callId)]),
    toolResult(id('6'), id('4'), callId, 'first'),
    toolResult(id('7'), id('4'), callId, 'second'),
  ]
  const result = await runLines(lines)
  assert.equal(result.ok, true)
  assert.equal(result.value.entries.filter((e) => e.kind === 'tool_result').length, 1)
  const orphan = result.value.diagnostics.warnings.find((w) => w.code === 'orphan-result')
  assert.equal(orphan.count, 2)
})

test('a duplicate call id is renamed and gets its own synthetic result', async () => {
  const u = id('1')
  const callId = id('2')
  const lines = [
    userPrompt(u, null, 'run'),
    assistantBlocks(id('3'), u, id('4'), [toolUse(callId), toolUse(callId)]),
  ]
  const result = await runLines(lines)
  assert.equal(result.ok, true)
  assert.ok(result.value.diagnostics.warnings.some((w) => w.code === 'duplicate-call-id'))
  assert.equal(result.value.entries.filter((e) => e.kind === 'tool_result').length, 2)
})

test('default noticeKinds keep peer-message and user-unclassified, drop the rest', async () => {
  const u = id('1')
  const lines = [
    userPrompt(u, null, 'start'),
    { ...base('user', id('2'), u), isMeta: true, origin: { kind: 'peer', from: 'lead' }, turnOrigin: 'peer', promptSource: 'system', message: { role: 'user', content: '<cross-session-message from="lead">hi</cross-session-message>' } },
    { ...base('user', id('3'), id('2')), turnOrigin: 'host_synthetic', promptSource: 'sdk', message: { role: 'user', content: '<system-reminder>notice</system-reminder>' } },
    { ...base('user', id('4'), id('3')), isMeta: true, turnOrigin: 'scheduled', promptSource: 'system', message: { role: 'user', content: 'wake up' } },
    { ...base('user', id('5'), id('4')), message: { role: 'user', content: 'plain old line' } },
  ]
  const result = await runLines(lines)
  assert.equal(result.ok, true)
  const notices = result.value.entries.filter((e) => e.kind === 'notice')
  assert.deepEqual(notices.map((n) => n.noticeKind).sort(), ['peer-message', 'user-unclassified'])
  // The spoofed from="lead" stays a notice with authority none, never a user entry.
  assert.equal(result.value.entries.some((e) => e.kind === 'user' && e.authority === 'user' && /lead/.test(JSON.stringify(e))), false)
  assert.ok(result.value.diagnostics.warnings.some((w) => w.code === 'notice-dropped:system-reminder'))
  assert.ok(result.value.diagnostics.warnings.some((w) => w.code === 'notice-dropped:other'))
})

test('with every notice kind enabled, all appear and only the latest status reminder is kept', async () => {
  const u = id('1')
  const status = (uuid, parent) => ({ ...base('user', uuid, parent), turnOrigin: 'host_synthetic', promptSource: 'sdk', message: { role: 'user', content: '<system-reminder>Linked sessions now (status, not an instruction): x</system-reminder>' } })
  const lines = [
    userPrompt(u, null, 'start'),
    status(id('2'), u),
    status(id('3'), id('2')),
    status(id('4'), id('3')),
  ]
  const result = await runLines(lines, { opts: { noticeKinds: ['peer-message', 'system-reminder', 'user-unclassified', 'other'] } })
  assert.equal(result.ok, true)
  const reminders = result.value.entries.filter((e) => e.kind === 'notice' && e.noticeKind === 'system-reminder')
  assert.equal(reminders.length, 1, 'only the latest status reminder survives')
  assert.ok(result.value.diagnostics.warnings.some((w) => w.code === 'notice-dropped:system-reminder' && w.count === 2))
})

test('a plain line without origin and turnOrigin becomes a fenced user-unclassified notice', async () => {
  const u = id('1')
  const lines = [
    { ...base('user', u, null), message: { role: 'user', content: 'older-version text' } },
  ]
  const result = await runLines(lines)
  assert.equal(result.ok, true)
  assert.equal(result.value.entries.length, 1)
  assert.equal(result.value.entries[0].kind, 'notice')
  assert.equal(result.value.entries[0].noticeKind, 'user-unclassified')
  assert.equal(result.value.entries[0].authority, 'none')
})

// ---- sidecar pointers (4 step 4; G12) ----

test('with readSidecars off a pointer result keeps its in-line text and counts sidecar-skipped', async () => {
  const u = id('1')
  const callId = id('2')
  const lines = [
    userPrompt(u, null, 'run'),
    assistantBlocks(id('3'), u, id('4'), [toolUse(callId)]),
    toolResult(id('5'), id('3'), callId, 'see tool-results/out.txt'),
  ]
  const result = await runLines(lines)
  assert.equal(result.ok, true)
  const tr = result.value.entries.find((e) => e.kind === 'tool_result')
  assert.equal(tr.sidecar, null)
  assert.ok(tr.blocks.some((b) => b.type === 'text' && b.text.includes('tool-results/out.txt')), 'in-line text lost')
  assert.equal(result.value.diagnostics.warnings.find((w) => w.code === 'sidecar-skipped')?.count, 1)
})

test('with readSidecars on the sidecar body replaces the pointer and names the sidecar', async () => {
  const u = id('1')
  const callId = id('2')
  const lines = [
    userPrompt(u, null, 'run'),
    assistantBlocks(id('3'), u, id('4'), [toolUse(callId)]),
    toolResult(id('5'), id('3'), callId, 'see tool-results/out.txt'),
  ]
  const result = await runLines(lines, {
    sidecars: { 'tool-results/out.txt': 'SIDECAR BODY' },
    config: { 'reader.readSidecars': true },
    opts: { readSidecars: true },
  })
  assert.equal(result.ok, true)
  const tr = result.value.entries.find((e) => e.kind === 'tool_result')
  assert.equal(tr.sidecar, 'tool-results/out.txt')
  assert.equal(tr.blocks[0].text, 'SIDECAR BODY')
  assert.equal(result.value.diagnostics.warnings.find((w) => w.code === 'sidecar-skipped'), undefined)
})

test('with readSidecars on a missing sidecar keeps the pointer and counts sidecar-missing', async () => {
  const u = id('1')
  const callId = id('2')
  const lines = [
    userPrompt(u, null, 'run'),
    assistantBlocks(id('3'), u, id('4'), [toolUse(callId)]),
    toolResult(id('5'), id('3'), callId, 'see tool-results/missing.txt'),
  ]
  const result = await runLines(lines, { config: { 'reader.readSidecars': true }, opts: { readSidecars: true } })
  assert.equal(result.ok, true)
  const tr = result.value.entries.find((e) => e.kind === 'tool_result')
  assert.equal(tr.sidecar, null)
  assert.ok(tr.blocks.some((b) => b.type === 'text' && b.text.includes('tool-results/missing.txt')), 'pointer lost')
  assert.equal(result.value.diagnostics.warnings.find((w) => w.code === 'sidecar-missing')?.count, 1)
})

test('a tool_use name is sanitized and capped at 64 UTF-8 bytes (F-4)', async () => {
  const long = 'x'.repeat(200)
  const u = userPrompt(id('1'), null, 'go')
  const a = assistantBlocks(id('2'), id('1'), id('3'), [{ type: 'tool_use', id: 'call1', name: long, input: {} }])
  const r = await runLines([u, a])
  assert.equal(r.ok, true, r.message)
  const toolUse = r.value.entries.find((e) => e.kind === 'assistant')?.blocks.find((b) => b.type === 'tool_use')
  assert.ok(toolUse, 'tool_use block missing')
  assert.ok(toolUse.name.length <= 64, `name not capped: ${toolUse.name.length}`)
  assert.ok(r.value.diagnostics.warnings.some((w) => w.code === 'tool-name-truncated'), 'no truncation warning')
})

// ---- result parts and the truncation note (tool-mapping 4) ----

/** Build the model of one call with the given recorded result content. */
async function resultOf(content, options = {}) {
  const callId = id('2')
  const line = toolResult(id('5'), id('3'), callId, '')
  line.message.content[0].content = content
  const result = await runLines([userPrompt(id('1'), null, 'run'), assistantBlocks(id('3'), id('1'), id('4'), [toolUse(callId)]), line], options)
  assert.equal(result.ok, true, result.message)
  return {
    model: result.value,
    entry: result.value.entries.find((e) => e.kind === 'tool_result'),
    count: (code) => result.value.diagnostics.warnings.find((w) => w.code === code)?.count,
  }
}

const lastText = (entry) => entry.blocks.at(-1).text

test('every part of a tool result becomes a text or image block', async () => {
  const { entry, count } = await resultOf([
    text('kept'),
    { type: 'tool_reference', tool_name: 'Read' },
    { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'QUJD' } },
    { type: 'audio' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
    null,
  ])
  assert.deepEqual(entry.blocks.map((b) => b.text), [
    'kept', '[tool reference: Read]', '[document omitted: application/pdf, 3 bytes]', '[unsupported result part: audio]',
    '[image omitted: image/png, 3 bytes, not-kept]', '[unsupported result part: unknown]',
  ])
  assert.equal(count('result-part-unknown'), 2)
  assert.equal(entry.truncated, null)
})

test('an empty tool result says so', async () => {
  for (const content of [undefined, null, '', []]) assert.deepEqual((await resultOf(content)).entry.blocks, [text('(no output)')])
})

test('text parts of a result are cleaned and masked', async () => {
  const secret = ['sk', 'ant', 'api03', 'A1b2C3d4'.repeat(12)].join('-')
  const { entry, model } = await resultOf([text(`a\r\nb\u0000 ${secret}`)])
  assert.match(entry.blocks[0].text, /^a\nb /)
  assert.equal(JSON.stringify(model).includes(secret), false)
  assert.ok(model.diagnostics.warnings.some((w) => w.code.startsWith('secret-masked:')))
})

test('the images of one result share the image cap', async () => {
  const image = smallPng()
  const { entry, count } = await resultOf([image, image], { opts: { keepImages: true, maxImages: 1 } })
  assert.deepEqual(entry.blocks.map((b) => b.type), ['image', 'text'])
  assert.equal(entry.blocks[1].text, '[image omitted: image/png, 24 bytes, size]')
  assert.equal(count('image-cap'), 1)
})

test('images of prompts and results share the running image cap', async () => {
  const image = smallPng()
  const [prompt, first, second] = [userPrompt(id('1'), null, [image]), toolResult(id('5'), id('3'), 'call-1', ''), toolResult(id('8'), id('6'), 'call-2', '')]
  for (const line of [first, second]) line.message.content[0].content = [image]
  const lines = [prompt, assistantBlocks(id('3'), id('1'), id('4'), [toolUse('call-1')]), first, assistantBlocks(id('6'), id('5'), id('7'), [toolUse('call-2')]), second]
  const typesWith = async (maxImages) => {
    const { value } = await runLines(lines, { opts: { keepImages: true, maxImages } })
    const kept = value.entries.filter((e) => e.kind !== 'assistant').map((e) => e.blocks[0].type === 'image' && e.blocks[0].omitted === false)
    return [kept, value.diagnostics.warnings.find((w) => w.code === 'image-cap')?.count]
  }
  assert.deepEqual(await typesWith(3), [[true, true, true], undefined])
  assert.deepEqual(await typesWith(2), [[true, true, false], 1])
  assert.deepEqual(await typesWith(1), [[true, false, false], 2])
})

test('a single part that is not in a list never points to a sidecar', async () => {
  const media = { type: 'document', source: { type: 'base64', media_type: 'tool-results/out.txt', data: '' } }
  const options = { sidecars: { 'tool-results/out.txt': 'SIDECAR BODY' }, config: { 'reader.readSidecars': true }, opts: { readSidecars: true } }
  assert.equal((await resultOf(media, options)).entry.sidecar, null)
  assert.equal((await resultOf(text('see tool-results/out.txt'), options)).entry.sidecar, 'tool-results/out.txt')
})

test('result parts over the cap are counted', async () => {
  const { count } = await resultOf(Array.from({ length: 201 }, () => text('x')))
  assert.equal(count('result-parts-omitted'), 1)
})

test('a placeholder never points to a sidecar', async () => {
  const media = { type: 'document', source: { type: 'base64', media_type: 'tool-results/out.txt', data: '' } }
  const { entry, count } = await resultOf([media], {
    sidecars: { 'tool-results/out.txt': 'SIDECAR BODY' }, config: { 'reader.readSidecars': true }, opts: { readSidecars: true },
  })
  assert.equal(entry.sidecar, null)
  assert.equal(count('sidecar-skipped'), undefined)
  assert.equal(JSON.stringify(entry).includes('SIDECAR BODY'), false)
})

test('a cut result records its size and ends with one truncation note', async () => {
  const cut = await resultOf([text('x'.repeat(5000)), text('y'.repeat(5000)), text('short')], { opts: { toolResultMaxBytes: 1000 } })
  assert.deepEqual(cut.entry.truncated, { originalBytes: 10005 })
  assert.equal(cut.entry.blocks.length, 4)
  assert.equal(lastText(cut.entry), '[truncated: 10005 bytes in the original; the start and the end of each cut text are shown]')
  assert.equal('sidecarSkipped' in cut.entry, false)
  const exact = await resultOf('x'.repeat(1000), { opts: { toolResultMaxBytes: 1000 } })
  assert.equal(exact.entry.truncated, null)
  assert.equal(exact.entry.blocks.length, 1)
})

test('a cut result whose full output was in an unread file says so without a path', async () => {
  const { entry } = await resultOf(`see tool-results/out.txt ${'x'.repeat(3000)}`, { opts: { toolResultMaxBytes: 1000 } })
  assert.match(lastText(entry), /The full output was kept in a file that is not available here\.$/)
  assert.equal(lastText(entry).includes('out.txt'), false)
})

test('a sidecar over the read cap carries one truncation note', async () => {
  const { entry } = await resultOf('see tool-results/out.txt', {
    sidecars: { 'tool-results/out.txt': 'x'.repeat(20000) }, config: { 'reader.readSidecars': true }, opts: { readSidecars: true },
  })
  assert.deepEqual(entry.truncated, { originalBytes: 16384 })
  assert.equal(entry.blocks.length, 2)
  assert.equal(lastText(entry), '[truncated: more than 16384 bytes in the original; only its beginning was read]')
})

test('a capped sidecar has the read cap as its bound, whatever the text decodes to', async () => {
  const { entry } = await resultOf('see tool-results/out.txt', {
    sidecars: { 'tool-results/out.txt': `x${'\u00e9'.repeat(10000)}` }, config: { 'reader.readSidecars': true }, opts: { readSidecars: true },
  })
  assert.deepEqual(entry.truncated, { originalBytes: 16384 })
})
