import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { availableTools } from '../src/host.js'
import { mapCall, unavailable } from '../src/toolmap.js'
import { ARTIFACTS_PLUGIN } from '../src/toolmap-table.js'
import { makeCtx, makeService, plain } from './helpers/service.js'

// Tool-mapping 3.4 and 6: the rows for artifacts and for browser or computer name the
// plugin Artifacts only while it is there. Nothing of it is imported or called.

const ARTIFACT = 'mcp__app__create_artifact'
const BROWSER = 'mcp__app__browser_open'
const STATS = [{ name: ARTIFACT, calls: 2 }, { name: BROWSER, calls: 1 }]
const WITHOUT = [
  'Tools that appear in the imported history but do not exist in this session (do not call them):',
  `- ${ARTIFACT} (2 calls): there is no artifact store.`,
  `- ${BROWSER} (1 calls): there is no browser or computer control.`,
].join('\n')
const execute = () => { throw new Error('a past call was run') }
const ours = { name: 'artifact', parameters: { type: 'object', properties: { action: {}, baseVersion: {}, replacements: {} } }, execute }
/** An unrelated plugin has a tool of the same name. */
const foreign = { name: 'artifact', parameters: { type: 'object', properties: { action: {}, path: {} } }, execute }

const listWith = (...definitions) => {
  const ctx = makeCtx()
  ctx.tools.registrations.push(...definitions)
  return unavailable(STATS, { available: availableTools(ctx, undefined) })
}

test('with the plugin both rows name it, and still say that the old tools are not here', () => {
  const [header, artifact, browser, ...rest] = listWith(ours).split('\n')
  assert.match(header, /do not exist in this session \(do not call them\)/)
  assert.match(artifact, /the old artifacts are not here; the plugin Artifacts \(@fesmazz\/dsh-artifacts\) makes new ones with the tool `artifact`\.$/)
  assert.match(browser, /there is no browser or computer control in this session; .*@fesmazz\/dsh-artifacts.*in a DSH profile of its own/)
  assert.deepEqual(rest, [])
})

test('without it, with another tool of that name, or without a list of tools the rows are as before', () => {
  assert.equal(listWith(), WITHOUT)
  assert.equal(listWith(foreign), WITHOUT)
  for (const broken of [{ name: 'artifact' }, { name: 'artifact', parameters: null }, { name: 'artifact', get parameters() { throw new Error('x') } }]) assert.equal(listWith(broken), WITHOUT)
  for (const available of [null, undefined, new Set(['artifact'])]) assert.equal(unavailable(STATS, { available }), WITHOUT)
})

test('an old call stays the same note, with and without the plugin', () => {
  for (const name of [ARTIFACT, BROWSER]) {
    const use = { name, input: { a: 1 } }
    const before = mapCall(use, { available: new Set() })
    assert.equal(before.kind, 'note')
    assert.deepEqual(mapCall(use, { available: new Set([ARTIFACTS_PLUGIN]) }), before)
  }
})

test('the preview names the plugin while it is there, and runs nothing', async (t) => {
  const transcripts = (tree) => [plain(tree.project).call(ARTIFACT, {}).call(BROWSER, {})]
  const ctx = makeCtx()
  const text = async (context) => (await makeService(t, { ctx: context, transcripts }).preview()).text
  const before = await text(ctx)
  assert.match(before, new RegExp(`- ${ARTIFACT}: 1 calls, kept as notes \\(there is no artifact store\\)`))
  assert.ok(!before.includes(ARTIFACTS_PLUGIN))
  ctx.tools.registrations.push(ours)
  const after = await text(ctx)
  assert.match(after, new RegExp(`- ${ARTIFACT}: 1 calls, kept as notes \\(the old artifacts are not here; .*${ARTIFACTS_PLUGIN}`))
  assert.match(after, new RegExp(`- ${BROWSER}: 1 calls, kept as notes \\(there is no browser .*${ARTIFACTS_PLUGIN}`))
})

const SIBLING = new URL('../../dsh-artifacts/src/tool.js', import.meta.url)
test('the tool of the plugin in this repository is recognized', { skip: !existsSync(SIBLING) && 'the plugin is not beside this one' }, async () => {
  const { toolDefinition } = await import(SIBLING)
  assert.match(listWith(toolDefinition({})), new RegExp(ARTIFACTS_PLUGIN))
})
