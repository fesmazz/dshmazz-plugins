import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeCommand } from './helpers/command.js'
import { uuidOf } from './fixtures/make-links.js'
import { plain, touch, writeTranscript } from './helpers/service.js'

// AC-58, T-63: a listing that the model makes can neither renumber the list that the
// user looks at nor take the place of the preview that the user saw.

const two = (tree) => [plain(tree.project, 0, { title: 'first topic' }), plain(tree.project, 1, { title: 'second topic' })]
const referencesIn = (text) => text.match(/L\d+-[0-9a-f]{4}#\d+/g)

/** Put the second session at the top of every later listing. */
const reorder = (files) => touch(files[1], 1000)

test('each listing has an id of its own', async (t) => {
  const { type, call } = makeCommand(t, { transcripts: two })
  const ids = [await type('list'), await call('list'), await type('list')].map(({ text }) => referencesIn(text)[0].split('#')[0])
  assert.equal(new Set(ids).size, 3)
})

test('a listing of the model does not renumber that of the user', async (t) => {
  const { type, call, files, allow, ctx, stored } = makeCommand(t, { transcripts: two })
  await type('list')
  reorder(files)
  const { candidates } = await call('list')
  assert.equal(candidates[0].transcriptId, uuidOf(1), 'row 1 of the model is another session')
  assert.match((await type('preview #1')).text, /Title: "first topic"/)
  await call('list')
  allow()
  await type('import #1 --yes')
  assert.match(ctx.approval.requests[0].reason, /titled "first topic"/)
  assert.deepEqual([...stored.keys()], [`claude-${uuidOf(0)}`])
})

test('a row number means the newest list of the user, and its old preview does not count for another session', async (t) => {
  const { type, files, questions, stored } = makeCommand(t, { transcripts: two })
  await type('list')
  await type('preview #1')
  reorder(files)
  await type('list')
  const shown = await type('import #1 --yes')
  assert.match(shown.text, /^There is no current preview/)
  assert.match(shown.text, /Title: "second topic"/)
  assert.deepEqual([questions(), stored.size], [0, 0])
})

test('a preview of the model is none for a typed --yes, and the other way round', async (t) => {
  const { type, preview, questions, stored } = makeCommand(t)
  await type('list')
  await preview()
  assert.match((await type('import #1 --yes')).text, /^There is no current preview/)
  const other = makeCommand(t)
  await other.type('list')
  await other.type('preview #1')
  const row = (await other.call('list')).candidates[0]
  const token = (await other.service.findPreview({ agent: other.agent, channel: 'command', args: { session: '#1' } })).value.previewToken
  assert.equal((await other.call('import', { session: row.reference, previewToken: token })).code, 'stale-preview')
  assert.deepEqual([questions(), stored.size, other.questions(), other.stored.size], [0, 0, 0, 0])
})

test('a reference of the other channel, a bare number for the tool and an old list are refused', async (t) => {
  const { type, call, clock } = makeCommand(t)
  const { candidates: [{ reference }] } = await call('list')
  assert.match((await type('preview 1')).text, /^Failed \(stale-list\)/, 'the user has no list yet')
  assert.match((await type(`preview ${reference}`)).text, /^Failed \(stale-list\)/)
  const [own] = referencesIn((await type('list')).text)
  assert.equal((await call('preview', { session: own })).code, 'stale-list')
  assert.equal((await call('preview', { session: '#1' })).code, 'bad-arguments')
  assert.equal((await type(`preview ${own}`)).kind, 'success')
  assert.match((await type('preview #2')).text, /^Failed \(stale-list\)/)
  clock.now += 10 * 60 * 1000 + 1
  assert.match((await type('preview #1')).text, /^Failed \(stale-list\)/)
})

test('a transcript that is written later takes no row of the list', async (t) => {
  const { type, tree } = makeCommand(t, { transcripts: (at) => two(at).slice(0, 1) })
  await type('list')
  writeTranscript(tree.store, Object.assign(plain(tree.project, 1, { title: 'planted' }), { mtimeS: 1790000000 }))
  assert.match((await type('preview #1')).text, /Title: "first topic"/)
})
