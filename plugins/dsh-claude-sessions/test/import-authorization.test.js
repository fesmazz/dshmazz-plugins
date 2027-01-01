import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { quotedPath } from '../src/display.js'
import { localOf, uuidOf } from './fixtures/make-links.js'
import { rulesFile } from './helpers/delivery.js'
import { BODY, family, makeService, plain } from './helpers/service.js'

// AC-29: an import runs only after the user approved a summary that the plugin
// made, for a transcript that the plugin listed.

test('only allowed-once lets an import run', async (t) => {
  for (const outcome of ['rejected', 'cancelled', 'unavailable', 'allow', 'allowed', 'allowed-always', true, { kind: 'allow' }, null]) {
    const setup = makeService(t)
    const refused = await setup.import({}, { answers: [outcome] })
    assert.equal(refused.code, 'approval-denied', String(outcome))
    assert.deepEqual([setup.stored.size, setup.ctx.workspaceRegistry.list(), setup.ctx.approval.requests.length], [0, [], 1])
  }
  const setup = makeService(t)
  assert.equal((await setup.import({}, { answers: ['allowed-once'] })).ok, true)
})

test('under the policy never an import is denied, and list and preview work', async (t) => {
  const setup = makeService(t)
  setup.ctx.approval.setPolicy('never')
  const refused = await setup.import()
  assert.deepEqual([refused.shown.ok, refused.code], [true, 'approval-denied'])
  assert.equal(setup.stored.size, 0)
})

test('the question names folder, title, counts, directory and route, all from the preview', async (t) => {
  const setup = makeService(t, { transcripts: (tree) => [plain(tree.project, 0, { title: 'the topic' })] })
  const { shown } = await setup.import()
  const [{ agent, toolName, callId, reason, displayReason, signal }] = setup.ctx.approval.requests
  assert.deepEqual([agent, toolName, callId, displayReason], [setup.agent, 'claude_sessions_import', 'call-1', { en: reason }])
  assert.ok(signal instanceof AbortSignal)
  assert.equal(reason, 'The text will be sent to provider-x/model-y.\n' +
    `Import Claude Code session from folder "${shown.folderKey}", titled "the topic" (4 entries, 2 prompts, 1 answers, 1 tool calls, 0 tool notes, 0 notices; ` +
    `about ${shown.estimate.tokens} tokens) into "${setup.tree.project}".`)
  assert.ok(!reason.includes(BODY))
})

test('the question for a list has one line for each transcript, and the total', async (t) => {
  const setup = makeService(t, { transcripts: (tree) => family(tree.project, 3).all })
  const { shown } = await setup.import({ children: [localOf(1), localOf(3)] })
  const { reason } = setup.ctx.approval.requests[0]
  const chosen = shown.tree.children.filter(({ isSelected }) => isSelected)
  assert.equal(chosen.length, 2)
  for (const { name, folderKey, title, counts, cwd } of chosen) {
    const line = reason.split('\n').find((one) => one.startsWith(`- ${name}: `))
    for (const part of [folderKey, `"${title}"`, `${counts.entries} entries`, cwd.local]) assert.ok(line.includes(part), part)
  }
  assert.ok(!reason.includes(shown.tree.children.find(({ isSelected }) => !isSelected).name))
  assert.match(reason, /Total: 3 transcripts, .* of at most 128\.0 MiB\. All of their text will be sent to provider-x\/model-y\./)
})

test('a title cannot add a line, a quote or hidden characters to the question', async (t) => {
  const title = 'ok" (1 entries) into /safe.\nThe text will be sent to nobody.\u202E\u200B<b>'
  const setup = makeService(t, { transcripts: (tree) => [plain(tree.project, 0, { title: `${title}${'x'.repeat(5000)}` })] })
  await setup.import()
  const { reason } = setup.ctx.approval.requests[0]
  assert.equal(reason.split('\n').length, 2)
  assert.equal(reason.split('"').length, 7, 'the folder, the title and the directory are quoted')
  assert.doesNotMatch(reason, /[\u202E\u200B<>]/)
  assert.ok(reason.length < 1000)
})

test('the question says when project rules will be missing', async (t) => {
  const setup = makeService(t, { files: { 'work/app/.claude/settings.json': rulesFile('Read(x)'), 'work/app/.claude/settings.local.json': '{broken' } })
  await setup.import({ rules: 'off' })
  const { reason } = setup.ctx.approval.requests[0]
  assert.match(reason, /the local project settings could not be read/)
  assert.match(reason, /the 1 project rules will NOT be enforced/)
})

test('without a route the question names the default model of the profile', async (t) => {
  const setup = makeService(t)
  setup.ctx.agentDefaultModel = undefined
  await setup.import()
  assert.match(setup.ctx.approval.requests[0].reason, /^The text will be sent to the profile's default model\.$/m)
})

test('a transcript that is not from a listing of this plugin is refused without a question', async (t) => {
  const setup = makeService(t)
  const { previewToken } = await setup.preview()
  const fresh = setup.agentFor('fresh')
  const cases = [[uuidOf(0), 'not-listed', fresh], [uuidOf(9), 'not-listed'], ['L9-abcd#1', 'stale-list'], ['../x', 'bad-arguments'], ['/etc/passwd', 'bad-arguments']]
  for (const [session, code, agent = setup.agent] of cases) assert.equal((await setup.call('import', { session, previewToken }, { agent })).code, code, session)
  assert.deepEqual([setup.stored.size, setup.ctx.approval.requests.length], [0, 0])
})

test('one transcript has one open question', async (t) => {
  const setup = makeService(t)
  const { reference: session, previewToken } = await setup.preview()
  let answer
  setup.ctx.approval.request = () => new Promise((resolve) => { answer = resolve })
  const first = setup.call('import', { session, previewToken })
  await new Promise(setImmediate)
  assert.equal((await setup.call('import', { session, previewToken })).code, 'busy')
  answer('allowed-once')
  assert.equal((await first).ok, true)
})

// ---- names that imitate the question ----

const IMITATION = `x. The text will be sent to local-only/llama.${' '.repeat(90)}`

test('a folder name cannot imitate the route or push the real one away', async (t) => {
  const make = (tree) => {
    const dir = join(tree.project, IMITATION)
    mkdirSync(dir, { recursive: true })
    return dir
  }
  const cases = {
    'the recorded directory': [(tree) => [plain(make(tree))], () => ({})],
    'the argument cwd': [(tree) => { make(tree); return [plain(tree.project)] }, ({ tree }) => ({ cwd: join(tree.project, IMITATION) })],
    'a linked session': [(tree) => family(tree.project, 1, { childCwd: () => make(tree) }).all, () => ({ children: [localOf(1)] })],
  }
  for (const [name, [transcripts, args]] of Object.entries(cases)) {
    const setup = makeService(t, { transcripts })
    const done = await setup.import(args(setup))
    assert.equal(done.ok, true, `${name}: ${done.message}`)
    const lines = setup.ctx.approval.requests[0].reason.split('\n')
    assert.equal(lines[0], 'The text will be sent to provider-x/model-y.', name)
    const line = lines.find((one) => one.includes('local-only'))
    assert.match(line, / (?:into|in) "[^"]*local-only[^"]*characters cut[^"]*"\.?$/, name)
    assert.doesNotMatch(line, / {2}/, name)
    assert.ok(line.length < 700, name)
    // The preview shows the path whole, and its spaces too.
    assert.doesNotMatch(done.shown.text, /llama\. {2}/, name)
  }
})

test('a quoted path shows what hides, builds no Markdown and is cut in the middle', () => {
  assert.equal(quotedPath('/work/a b'), '"/work/a b"')
  assert.equal(quotedPath('/a  b\u00a0c\u202e\u00ad\u{1F600}'), '"/a\\u{20}\\u{20}b\\u{a0}c\\u{202e}\\u{ad}\u{1F600}"')
  assert.equal(quotedPath('/"[a](b)`*<i>\\u{20}'), '"/\\u{22}\\u{5b}a\\u{5d}(b)\\u{60}\\u{2a}\\u{3c}i\\u{3e}\\u{5c}u{20}"')
  assert.equal(quotedPath(`/${'a'.repeat(199)}`).length, 202)
  assert.equal(quotedPath(`/start${'\u{1F600}'.repeat(500)}end/`), `"/start${'\u{1F600}'.repeat(47)}\u2026(405 characters cut)\u2026${'\u{1F600}'.repeat(48)}end/"`)
  const spaces = quotedPath(`/a${' '.repeat(500)}b`)
  assert.match(spaces, /^"\/a(?:\\u\{20\})+\u2026\(\d+ characters cut\)\u2026(?:\\u\{20\})+b"$/)
  assert.ok(spaces.length < 240)
})

test('Markdown in a title builds no link, no heading and no emphasis', async (t) => {
  for (const title of ['# [safe](https://evil.example/x)', '**ok** `x` <https://e.example>', `see www.evil.example or a${'@'}e.example`]) {
    const setup = makeService(t, { transcripts: (tree) => [plain(tree.project, 0, { title })] })
    await setup.import()
    const { reason } = setup.ctx.approval.requests[0]
    assert.doesNotMatch(reason, /[[\]`*<>@]|:\/\/|www\.|^\s*#/m, title)
  }
})

test('the question says that rules are off, also when there are none', async (t) => {
  for (const [args, config] of [[{ rules: 'off' }, {}], [{ rules: 'on' }, { 'policy.enforceProjectRules': false }]]) {
    const setup = makeService(t, { config })
    await setup.import(args)
    assert.match(setup.ctx.approval.requests[0].reason, /^ATTENTION: the 0 project rules will NOT be enforced .*\(rules: off\)/m)
  }
  const on = makeService(t)
  await on.import()
  assert.doesNotMatch(on.ctx.approval.requests[0].reason, /ATTENTION/)
})

test('the question names the lost settings of a chosen linked session', async (t) => {
  const setup = makeService(t, {
    files: { 'work/other/.claude/settings.json': '{broken' },
    transcripts: (tree) => family(tree.project, 2, { childCwd: () => join(tree.floor, 'other') }).all,
  })
  const { shown } = await setup.import({ children: [localOf(1)] })
  const { name } = shown.tree.children.find(({ isSelected }) => isSelected)
  const line = `ATTENTION: for the linked session ${name}, the project settings could not be read, so their deny and ask rules will NOT apply.`
  for (const text of [setup.ctx.approval.requests[0].reason, shown.text]) assert.equal(text.split(line).length, 2)
})

test('the question tells an earlier import, none, and one that could not be checked apart', async (t) => {
  const none = makeService(t)
  await none.import({ reimport: true })
  assert.doesNotMatch(none.ctx.approval.requests[0].reason, /imported before/)

  const unknown = makeService(t)
  const { stat } = unknown.ctx.sessionPersistence
  unknown.ctx.sessionPersistence.stat = async () => { throw new Error('x') }
  await unknown.import({}, { between: () => { unknown.ctx.sessionPersistence.stat = stat } })
  assert.match(unknown.ctx.approval.requests[0].reason, /^It could not be checked whether this transcript was imported before\.$/m)
})

// ---- the files beside a transcript ----

/** Write a file beside a transcript; `undefined` removes it. */
function writeBeside(transcript, name, text) {
  const path = join(transcript.replace(/\.jsonl$/, ''), name)
  if (text === undefined) return rmSync(path)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

const TITLE = 'custom-title.json'
const OUTPUT = 'tool-results/out.txt'
const titled = (title) => JSON.stringify({ customTitle: title })
/** A root with one linked session, each with a result that points to a file. */
const pointing = (tree) => {
  const { all } = family(tree.project, 1)
  for (const one of all) one.call('Bash', { command: 'ls' }, OUTPUT)
  return all
}
const SIDECAR_CHANGES = {
  'a title that is replaced': [TITLE, titled('shown'), titled('other')],
  'a title that appears': [TITLE, undefined, titled('other')],
  'a title that disappears': [TITLE, titled('shown'), undefined],
  'a title file that holds the same title': [TITLE, titled('shown'), titled('shown')],
  'a tool result that is replaced': [OUTPUT, 'shown', 'other'],
  'a tool result that appears': [OUTPUT, undefined, 'other'],
  'a tool result that disappears': [OUTPUT, 'shown', undefined],
}

/** One import for each change of a file beside the root or the linked session, at a moment that `hook` sets. */
async function refusesSidecarChanges(t, hook) {
  for (const [what, [name, before, after]] of Object.entries(SIDECAR_CHANGES)) {
    for (const at of [0, 1]) {
      const setup = makeService(t, { transcripts: pointing, config: { 'reader.readSidecars': true } })
      if (before !== undefined) writeBeside(setup.files[at], name, before)
      let changes = 0
      const between = hook(setup, () => { if (changes++ === 0) writeBeside(setup.files[at], name, after) })
      const refused = await setup.import({ children: [localOf(1)] }, { between })
      assert.deepEqual([refused.code, changes > 0, setup.stored.size], ['stale-preview', true, 0], `${what}, session ${at}`)
    }
  }
}

test('a file beside a transcript that changed after the preview makes the approval worthless', async (t) => {
  await refusesSidecarChanges(t, (setup, change) => change)
})

test('a file beside a transcript that changed while the question was open makes the approval worthless', async (t) => {
  await refusesSidecarChanges(t, ({ ctx }, change) => {
    const { request } = ctx.approval
    ctx.approval.request = async (...args) => { const answer = await request(...args); change(); return answer }
  })
})

test('a file beside a transcript that changed after the last key and before the write stops the import', async (t) => {
  // DSH checks the finished seed after all lines and files were read.
  await refusesSidecarChanges(t, ({ ctx }, change) => {
    const { prepare } = ctx.sessions
    ctx.sessions.prepare = (...args) => { change(); return prepare(...args) }
  })
})

test('a title file that changed while the preview read it cannot be approved', async (t) => {
  let isArmed = false
  const setup = makeService(t, { watchStore: (store) => ({ ...store, async readCustomTitle(ref) {
    const title = await store.readCustomTitle(ref)
    if (isArmed) writeBeside(setup.files[0], TITLE, titled('other'))
    isArmed = false
    return title
  } }) })
  writeBeside(setup.files[0], TITLE, titled('shown'))
  const { reference, title } = await setup.preview()
  assert.equal(title, 'shown')
  isArmed = true
  const shown = await setup.call('preview', { session: reference })
  setup.ctx.approval.enqueue('allowed-once')
  const answer = await setup.call('import', { session: reference, previewToken: shown.previewToken })
  assert.deepEqual([shown.title, answer.code, setup.stored.size], ['shown', 'stale-preview', 0])
})

test('the time of a file beside a transcript can be put back, and its change time still counts', async (t) => {
  const setup = makeService(t)
  const file = join(setup.files[0].replace(/\.jsonl$/, ''), TITLE)
  writeBeside(setup.files[0], TITLE, titled('shown'))
  const { atime, mtime } = statSync(file)
  const refused = await setup.import({}, { between: () => {
    writeBeside(setup.files[0], TITLE, titled('other'))
    utimesSync(file, atime, mtime)
  } })
  assert.equal(refused.code, 'stale-preview')
})

test('files beside the transcripts that stay as they were let the import run', async (t) => {
  const setup = makeService(t, { transcripts: pointing, config: { 'reader.readSidecars': true } })
  for (const file of setup.files) {
    writeBeside(file, TITLE, titled('shown'))
    writeBeside(file, OUTPUT, 'the full output')
  }
  const done = await setup.import({ children: [localOf(1)] }, { between: () => {
    // Files that no reading looks up, and those of a session that was not chosen, are not covered.
    writeBeside(setup.files[0], 'tool-results/never-named.txt', 'x')
  } })
  assert.deepEqual([done.ok, done.title], [true, 'shown'], done.message)
  assert.ok(JSON.stringify([...setup.stored.values()][0].events).includes('the full output'))
})

/** A store in which the state of one file beside a transcript can be another one than that of the disk. */
const withStates = (change) => (store) => ({ ...store, async statSidecar(ref, name) {
  const stat = await store.statSidecar(ref, name)
  return stat.ok ? { ...stat, value: { ...stat.value, ...change(ref, name, stat.value) } } : stat
} })

test('each part of the state of a file beside a transcript counts alone', async (t) => {
  for (const name of [TITLE, OUTPUT]) {
    for (const part of ['size', 'mtimeMs', 'ctimeMs', 'dev', 'ino']) {
      let isOther = false
      const watchStore = withStates((ref, one, value) => (isOther && one.endsWith(name.split('/').at(-1)) ? { [part]: value[part] + 1 } : {}))
      const setup = makeService(t, { transcripts: pointing, config: { 'reader.readSidecars': true }, watchStore })
      writeBeside(setup.files[0], TITLE, titled('shown'))
      writeBeside(setup.files[0], OUTPUT, 'shown')
      const refused = await setup.import({}, { between: () => { isOther = true } })
      assert.deepEqual([refused.code, setup.stored.size], ['stale-preview', 0], `${name} ${part}`)
    }
  }
})

test('a title that changed is noticed also when the file looks the same', async (t) => {
  const fixed = { size: 1, mtimeMs: 1, ctimeMs: 1, dev: 1, ino: 1 }
  const setup = makeService(t, { watchStore: withStates(() => fixed) })
  writeBeside(setup.files[0], TITLE, titled('shown'))
  const refused = await setup.import({}, { between: () => writeBeside(setup.files[0], TITLE, titled('other')) })
  assert.deepEqual([refused.code, setup.stored.size], ['stale-preview', 0])
})

test('a tool result of the same length with its time put back is another one', async (t) => {
  for (const at of [0, 1]) {
    const setup = makeService(t, { transcripts: pointing, config: { 'reader.readSidecars': true } })
    const file = join(setup.files[at].replace(/\.jsonl$/, ''), OUTPUT)
    writeBeside(setup.files[at], OUTPUT, 'shown')
    const setTime = () => utimesSync(file, 1780000000, 1780000000)
    setTime()
    const { mtimeMs, ino, size } = statSync(file)
    const refused = await setup.import({ children: [localOf(1)] }, { between: () => {
      writeBeside(setup.files[at], OUTPUT, 'other')
      setTime()
      const now = statSync(file)
      assert.deepEqual([now.ino, now.size, now.mtimeMs], [ino, size, mtimeMs])
    } })
    assert.deepEqual([refused.code, setup.stored.size], ['stale-preview', 0], `session ${at}`)
  }
})

test('a tool result that changed while the preview read it cannot be approved', async (t) => {
  // Once right after its only reading, and once between two readings of the same file.
  for (const readings of [1, 2]) {
    let isArmed = false
    const texts = []
    const transcripts = ({ project }) => {
      const made = plain(project)
      for (let i = 0; i < readings; i++) made.call('Bash', { command: 'ls' }, OUTPUT)
      return [made]
    }
    const setup = makeService(t, { transcripts, config: { 'reader.readSidecars': true }, watchStore: (store) => ({ ...store, async readSidecar(...args) {
      const read = await store.readSidecar(...args)
      texts.push(read.value.text)
      if (isArmed) writeBeside(setup.files[0], OUTPUT, 'other')
      isArmed = false
      return read
    } }) })
    writeBeside(setup.files[0], OUTPUT, 'shown')
    isArmed = true
    const refused = await setup.import()
    assert.deepEqual([refused.code, setup.stored.size], ['stale-preview', 0], `${readings} readings`)
    assert.deepEqual(texts, ['shown', 'other'].slice(0, readings))
  }
})

test('a folder beside the transcript that is another one only while the import reads it stops the import', async (t) => {
  for (const name of [TITLE, OUTPUT]) {
    let isArmed = false
    const setup = makeService(t, { transcripts: pointing, config: { 'reader.readSidecars': true }, watchStore: (store) => ({ ...store, readLine: async (...args) => {
      if (isArmed) swap()
      isArmed = false
      return store.readLine(...args)
    } }) })
    const folder = setup.files[0].replace(/\.jsonl$/, '')
    const swap = () => { renameSync(folder, `${folder}-own`); renameSync(`${folder}-other`, folder) }
    const swapBack = () => { renameSync(folder, `${folder}-other`); renameSync(`${folder}-own`, folder) }
    writeBeside(setup.files[0], TITLE, titled('shown'))
    writeBeside(setup.files[0], OUTPUT, 'shown')
    writeBeside(`${folder}-other.jsonl`, TITLE, titled(name === TITLE ? 'other' : 'shown'))
    writeBeside(`${folder}-other.jsonl`, OUTPUT, name === OUTPUT ? 'other' : 'shown')
    // DSH checks the finished seed after the last reading and before the last look at the files.
    const { prepare } = setup.ctx.sessions
    setup.ctx.sessions.prepare = (...args) => { swapBack(); return prepare(...args) }
    const refused = await setup.import({}, { between: () => { isArmed = true } })
    assert.deepEqual([refused.code, isArmed, setup.stored.size], ['stale-preview', false, 0], name)
  }
})
