import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_IMPORTS } from '../src/continuation.js'
import { utf8ByteLength } from '../src/text.js'
import { SESSION, makeImport, writesOf } from './helpers/import.js'
import { assistant, messageOf, modelOf, prompt, result, seedOf, text, use } from './helpers/seed.js'

// The caps of session-import 4.4: each holds exactly at its limit and refuses one
// step beyond it, before anything is written.

/** Import once to learn the real size, then at the limit and one below it. */
async function assertCap(t, key, sizeOf) {
  const probe = makeImport(t)
  await probe.run()
  const size = sizeOf(probe.stored.get(SESSION))
  const at = makeImport(t, { config: { [key]: size } })
  assert.equal(at.tree.config[key], size, 'the configuration took the limit')
  assert.equal((await at.run()).ok, true, `${key} at the cap`)
  const over = makeImport(t, { config: { [key]: size - 1 } })
  const refused = await over.run()
  assert.equal(refused.code, 'too-large', `${key} over the cap`)
  assert.deepEqual([writesOf(over.journal), over.journal.includes('prepare'), over.stored.size], [[], false, 0])
}

test('import.maxEvents', (t) => assertCap(t, 'import.maxEvents', ({ events }) => events.length))

test('import.maxSeedBytes counts UTF-8 bytes of the stored lines', (t) => assertCap(t, 'import.maxSeedBytes',
  ({ events }) => events.reduce((sum, event) => sum + utf8ByteLength(JSON.stringify(event)) + 1, 0)))

test('import.seedNoticeMaxBytes refuses a notice that cannot be cut far enough', async (t) => {
  const { run, journal } = makeImport(t, { config: { 'import.seedNoticeMaxBytes': 100 } })
  assert.equal((await run()).code, 'too-large')
  assert.deepEqual(writesOf(journal), [])
  // A model without anything to cut fits exactly its own size.
  const model = modelOf([prompt('hello')])
  const { noticeBytes } = seedOf(model).stats
  for (const [limit, ok] of [[noticeBytes, true], [noticeBytes - 1, false]]) {
    const setup = makeImport(t, { config: { 'import.seedNoticeMaxBytes': limit } })
    model.identity.cwdRecorded = setup.tree.project
    setup.services.readModel = async () => ({ ok: true, value: model })
    assert.equal((await setup.run()).ok, ok, String(limit))
  }
})

test('the number of imports of one transcript is bounded', () => {
  assert.equal(MAX_IMPORTS, 9)
})

// ---- images ----

function png(width, padding = 0) {
  const bytes = Buffer.alloc(33 + padding)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'latin1')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(1, 20)
  return bytes.toString('base64')
}
const image = (bytesBase64, extra = {}) => ({ type: 'image', mediaType: 'image/png', bytesBase64, omitted: false, ...extra })

/** Import a prompt and a tool result with the given images. */
async function importImages(t, blocks, options = {}) {
  const setup = makeImport(t, options)
  const model = modelOf([prompt('look', ...blocks.slice(0, -1)), assistant(use('c', 'Read', { file_path: 'a' })), result('c', [blocks.at(-1)])])
  model.identity.cwdRecorded = setup.tree.project
  setup.services.readModel = async () => ({ ok: true, value: model })
  const imported = await setup.run()
  assert.equal(imported.ok, true, imported.message)
  const { events } = setup.stored.get(SESSION)
  const content = events.map(messageOf).flatMap((message) => message?.content ?? [])
  return {
    ...setup, imported, events,
    kept: content.filter(({ type }) => type === 'image'),
    placeholders: content.filter((block) => block.text === '[image omitted]').length,
  }
}

const KEEP = { 'import.keepImages': true }
const NOT_STORED = (count) => [{ code: 'image-not-stored', count }]

test('without import.keepImages no image is stored, whatever the model holds', async (t) => {
  const { journal, kept, placeholders, events } = await importImages(t, [image(png(1)), image(png(2))])
  assert.deepEqual([journal.includes('saveImage'), kept.length, placeholders], [false, 0, 2])
  assert.ok(!JSON.stringify(events).includes(png(1)))
})

test('kept images are stored before the Session and only their references are written', async (t) => {
  const { journal, kept, placeholders, events, ctx, imported } = await importImages(t, [image(png(1)), image(png(2))], { config: KEEP })
  assert.ok(journal.lastIndexOf('saveImage') < journal.indexOf('prepare'))
  assert.deepEqual([kept.map(({ attachment }) => attachment), placeholders], [ctx.attachments.saved.map(({ ref }) => ref), 0])
  assert.deepEqual(ctx.attachments.saved.map(({ name, mediaType, data }) => [name, mediaType, Buffer.from(data).toString('base64')]), [['image-1.png', 'image/png', png(1)], ['image-2.png', 'image/png', png(2)]])
  assert.ok(!JSON.stringify(events).includes(png(1)))
  assert.deepEqual(imported.value.warnings, [])
})

test('the image caps are checked again before an image is stored', async (t) => {
  const size = Buffer.from(png(1), 'base64').length
  const cases = [
    [{ 'context.maxImages': 2 }, 2],
    [{ 'context.maxImages': 1 }, 1],
    [{ 'context.imageTotalBytes': 2 * size }, 2],
    [{ 'context.imageTotalBytes': 2 * size - 1 }, 1],
    [{ 'context.imageMaxBytes': size }, 2],
    [{ 'context.imageMaxBytes': size - 1 }, 0],
  ]
  for (const [config, stored] of cases) {
    const { kept, placeholders, ctx, imported } = await importImages(t, [image(png(1)), image(png(2))], { config: { ...KEEP, ...config } })
    assert.deepEqual([kept.length, placeholders, ctx.attachments.saved.length], [stored, 2 - stored, stored], JSON.stringify(config))
    assert.deepEqual(imported.value.warnings, stored === 2 ? [] : NOT_STORED(2 - stored))
  }
})

test('an image of a wrong type, refused by DSH or without a store becomes a placeholder', async (t) => {
  const fake = Buffer.from('<svg onload="x">').toString('base64')
  const disguised = await importImages(t, [image(fake), image(fake, { mediaType: 'image/svg+xml' })], { config: KEEP })
  assert.deepEqual([disguised.kept.length, disguised.placeholders, disguised.ctx.attachments.saved.length], [0, 2, 0])
  assert.deepEqual(disguised.imported.value.warnings, NOT_STORED(2))
  for (const options of [{ fail: { saveImage: true } }, { services: { attachments: undefined } }]) {
    const { kept, placeholders, imported } = await importImages(t, [image(png(1)), image(png(2))], { config: KEEP, ...options })
    assert.deepEqual([kept.length, placeholders], [0, 2])
    assert.deepEqual(imported.value.warnings, NOT_STORED(2))
  }
})

test('text beside a dropped image is kept', async (t) => {
  const { events } = await importImages(t, [image(png(1)), image(png(2))])
  assert.ok(events.some((event) => event.type === 'user/message' && JSON.stringify(event.data.content) === JSON.stringify([text('look'), text('[image omitted]')])))
})
