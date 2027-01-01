import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { localOf, transcript, uuidOf } from './fixtures/make-links.js'
import { buildWorld, inEnvironment, startPlugin } from './helpers/journey.js'
import { family } from './helpers/service.js'
import './helpers/umask.js'

// AC-06, INV-7: no text of a transcript, a settings file or an instruction file, and no
// path that only a transcript names, is in a log line, an error, a preview or a
// diagnostic. Every place has a sentinel of its own, so a leak names its source.
//
// Some outputs show such text on purpose, and the tests leave them out: the recorded
// directory in a list (T-32), the quoted pages of `links_read`, the title (without a
// title line it is the start of the last prompt, context-reconstruction 6) and the one
// word of a permission mode, such as `auto`.

const MARK = 'zqleak'
const mark = (place) => `${MARK}-${place}`
/** A path that exists nowhere. */
const lost = (place) => `/${MARK}/${place}/dir`

const settings = (place) => JSON.stringify({
  env: { TOKEN: mark(`${place}-env`), [mark(`${place}-env-name`)]: 'x' },
  hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: mark(`${place}-hook`) }] }] },
  apiKeyHelper: mark(`${place}-helper`), [mark(`${place}-key`)]: 1,
  permissions: { allow: [`Bash(${mark(`${place}-allow`)})`], deny: [`Bash(${mark(`${place}-deny`)}:*)`, `${mark(`${place}-bad`)} rule`], defaultMode: mark(`${place}-mode`) },
})

/** A transcript with a sentinel in every kind of line; `cwd` is where its project was. */
function hostile(cwd) {
  const root = transcript(uuidOf(0), { cwd, mtimeS: 1780000000 })
  root.prompt(mark('prompt')).call(mark('tool name'), { command: mark('input'), file_path: lost('input') }, mark('result')).reminder(mark('reminder')).peer(`<cross-session-message from="local_${MARK}" from-name="${mark('peer-name')}">${mark('peer')}</cross-session-message>`)
  root.call('Read', { [mark('input-key')]: lost('key') }, `Error: ENOENT ${lost('result')}`)
  root.add('assistant', { message: { role: 'assistant', id: mark('message-id'), model: mark('model'), content: [{ type: 'thinking', thinking: mark('thinking'), signature: mark('signature') }, { type: mark('block-type'), text: mark('block') }, { type: 'text', text: mark('answer') }] } })
  root.add('system', { subtype: mark('subtype'), content: mark('system') })
  root.add('attachment', { attachment: { type: mark('attachment-type'), [mark('attachment-key')]: 1 }, rendered: mark('rendered') })
  root.add('attachment', { attachment: { type: 'hook_blocking_error' }, rendered: mark('hook-output') })
  root.add(mark('line-type'), { payload: mark('payload') })
  root.add('last-prompt', { lastPrompt: mark('last-prompt') }).add('mode', { mode: mark('mode') }).add('permission-mode', { permissionMode: mark('permission mode') }).add('relocated', { relocatedCwd: lost('relocated') })
  root.add('user', { origin: { kind: mark('origin') }, turnOrigin: mark('turn-origin'), promptSource: mark('prompt-source'), message: { role: 'user', content: mark('unclassified') } })
  return root.add('custom-title', { customTitle: 'a title' }).prompt(mark('second prompt'))
}

const BAD_LINES = [`{"type":"user","text":"${mark('bad-json')}" oops}`, mark('no-json'), `{"${mark('cut')}`]

/** A world in which every file holds sentinels and some files cannot be read. */
function makeWorld(t, { cwd } = {}) {
  const outDir = mkdtempSync(join(tmpdir(), 'claude-leak-'))
  t.after(() => rmSync(outDir, { recursive: true, force: true }))
  const world = buildWorld(outDir, {
    files: {
      'work/app/CLAUDE.md': `${mark('instructions')}\n@${mark('missing-import')}.md\n@${lost('import')}.md\n@~/${mark('home-import')}.md\n@.env\n`,
      'work/app/.claude/settings.json': settings('project'),
      'work/app/.claude/settings.local.json': `{"env":{"A":"${mark('broken-settings')}"}`,
      'owner/.claude/settings.json': settings('user'),
      'work/app/.claude/agents/bad.md': `---\nname: ${mark('agent name!')}\nhooks: ${mark('agent-hook')}\n${mark('agent-key')}: 1\n---\n${mark('agent')}\n`,
      'work/app/.claude/skills/one/SKILL.md': `---\nname: one\ndescription: ${mark('skill-description')}\nallowed-tools: ${mark('skill-tools')}\n---\n${mark('skill')}\n`,
      'work/app/.env': mark('dotenv'),
      'owner/.claude/CLAUDE.md': mark('user-instructions'),
    },
    transcripts: (tree) => {
      const { children } = family(tree.project, 2)
      const root = hostile(cwd ?? tree.project)
      children.forEach((one, i) => { root.reminder(`session you started (${localOf(i + 1)}) finished a turn. Its Claude Code session is ${uuidOf(i + 1)}`); one.prompt(mark('child')) })
      return [root, ...children]
    },
  })
  appendFileSync(world.transcripts[0], `${BAD_LINES.join('\n')}\n`)
  return world
}

/** Replace what the process and the console print; gives the printed values. */
function capture(t) {
  const printed = []
  for (const name of ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'table']) t.mock.method(console, name, (...args) => { printed.push(args) })
  for (const stream of [process.stdout, process.stderr]) {
    const { write } = stream
    // The reporter of the test run writes here too, but not about these texts.
    t.mock.method(stream, 'write', function watched(chunk, ...rest) {
      if (String(chunk).includes(MARK)) printed.push([String(chunk)])
      return write.call(this, chunk, ...rest)
    })
  }
  const onWarning = (warning) => { printed.push([warning]) }
  process.on('warning', onWarning)
  t.after(() => process.off('warning', onWarning))
  return printed
}

/** The sentinels in a value of any kind, with errors and nested fields. */
const leaksIn = (value) => [...new Set((typeof value === 'string' ? value : inspect(value, { depth: Infinity, maxArrayLength: null, maxStringLength: null, showHidden: true })).match(/\/?zqleak[\w/ -]*/g) ?? [])]

function assertClean(outputs) {
  const found = Object.entries(outputs).flatMap(([name, { name: typed, ...output }]) => leaksIn(output).map((leak) => `${name}: ${leak}`))
  assert.deepEqual(found, [])
}

test('previews, questions, imports and links hold no sentinel of the files that were read', async (t) => {
  const printed = capture(t)
  const world = makeWorld(t)
  await inEnvironment(world, async () => {
    const { ctx, logged, openPlain, openStored, call, type } = startPlugin(world, { 'hooks.stopGate.enabled': true })
    const agent = await openPlain()
    const { value: { candidates } } = await call(agent, 'list')
    const session = candidates.find(({ transcriptId }) => transcriptId === uuidOf(0)).reference
    const options = { session, children: [localOf(1), localOf(2)] }
    const preview = await call(agent, 'preview', options)
    assert.equal(preview.value.ok, true, preview.text)
    assert.ok(preview.value.warnings.length > 5, 'the files were read and gave diagnostics')
    const outputs = { preview, 'preview without the directory': await call(agent, 'preview', { session, cwd: join(world.floor, 'missing') }) }
    await type(agent, 'list')
    outputs['typed preview'] = await type(agent, `preview #${candidates.findIndex(({ reference }) => reference === session) + 1}`)
    outputs.links = await call(agent, 'links', { session })
    ctx.approval.enqueue('allowed-once')
    const imported = await call(agent, 'import', { ...options, previewToken: preview.value.previewToken })
    assert.equal(imported.value.ok, true, imported.text)
    outputs.import = imported
    outputs.question = ctx.approval.requests.map(({ reason, displayReason }) => [reason, displayReason])
    const continued = await openStored(imported.value.sessionId)
    outputs.restore = await call(continued, 'restore_links')
    assert.equal(outputs.restore.value.ok, true)
    outputs.rebuild = await type(agent, 'rebuild')
    assertClean({ ...outputs, logged, printed })
  })
})

test('a transcript that names a lost directory does not get it shown in a preview', async (t) => {
  const printed = capture(t)
  const world = makeWorld(t, { cwd: lost('cwd') })
  await inEnvironment(world, async () => {
    const { logged, openPlain, call } = startPlugin(world)
    const agent = await openPlain()
    const { value: { candidates } } = await call(agent, 'list')
    const root = candidates.find(({ transcriptId }) => transcriptId === uuidOf(0))
    assert.equal(root.cwdRecorded, lost('cwd'), 'the list names it on purpose')
    const { value, text } = await call(agent, 'preview', { session: root.reference })
    assert.equal(value.previewToken, null)
    // The folder key is the name of the store folder, which holds the directory with dashes.
    assertClean({ value: { ...value, folderKey: null }, text: text.replace(value.folderKey, ''), logged, printed })
  })
})

test('files and folders that cannot be read give fixed codes without their names', async (t) => {
  const printed = capture(t)
  const world = makeWorld(t)
  const folder = join(world.store, mark('folder'))
  mkdirSync(join(folder, `${uuidOf(5)}.jsonl`), { recursive: true })
  symlinkSync(join(world.root, mark('target')), join(folder, `${uuidOf(6)}.jsonl`))
  execFileSync('mkfifo', [join(folder, `${uuidOf(7)}.jsonl`)])
  writeFileSync(join(folder, `${uuidOf(8)}.jsonl`), BAD_LINES.join('\n'))
  writeFileSync(join(folder, `${uuidOf(9)}.jsonl`), `${JSON.stringify({ type: 'user', uuid: uuidOf(90), parentUuid: null, cwd: world.project, message: { role: 'user', content: mark('open') } })}\n`)
  await inEnvironment(world, async () => {
    const { ctx, logged, openPlain, call, type } = startPlugin(world)
    const agent = await openPlain()
    const { value: { candidates } } = await call(agent, 'list')
    const outputs = {}
    for (const { transcriptId, reference } of candidates) {
      // After the list, so that its file is found and then refused.
      if (transcriptId === uuidOf(9)) chmodSync(join(folder, `${uuidOf(9)}.jsonl`), 0o666)
      const { value, text } = await call(agent, 'preview', { session: reference })
      if (!value.ok) outputs[transcriptId] = { value, text }
    }
    assert.equal(outputs[uuidOf(9)].value.code, 'denied')
    assert.ok(Object.keys(outputs).length >= 2, 'more than one file was refused')

    // Errors of DSH name paths and ids. None of their text is passed on.
    const fail = async () => { throw Object.assign(new Error(`ENOENT: open '${lost('dsh')}' ${mark('dsh')}`), { path: lost('dsh') }) }
    const session = (await call(agent, 'list')).value.candidates.find(({ transcriptId }) => transcriptId === uuidOf(0)).reference
    for (const [service, method] of [['approval', 'request'], ['sessionPersistence', 'create'], ['sessionPersistence', 'stat'], ['workspaceRegistry', 'create']]) {
      const real = ctx[service][method]
      const { value: { previewToken } } = await call(agent, 'preview', { session })
      ctx.approval.enqueue('allowed-once')
      ctx[service][method] = fail
      outputs[`${service}.${method}`] = await call(agent, 'import', { session, previewToken })
      assert.equal(outputs[`${service}.${method}`].value.ok, false, `${service}.${method}`)
      ctx[service][method] = real
    }
    for (const line of [`preview ${mark('reference')}`, `import "${lost('reference')}" --yes`, `${mark('verb')} x`, `preview #1 --${mark('flag')}`]) outputs[line.replaceAll(MARK, '')] = await type(agent, line)
    assertClean({ ...outputs, logged, printed })
  })
})

test('negative control: a wrapper that leaks is caught in every output', (t) => {
  const printed = capture(t)
  const leaky = (run) => { try { return run() } catch (error) { console.error(error); process.stderr.write(`${error.message}\n`); return { ok: false, message: error.message, cause: error } } }
  const result = leaky(() => JSON.parse(mark('control')))
  t.mock.restoreAll()
  assert.ok(leaksIn(result).length > 0)
  assert.ok(printed.length >= 2)
  assert.throws(() => assertClean({ result }), /zqleak/)
  assert.throws(() => assertClean({ printed }), /zqleak/)
  assert.ok(leaksIn({ a: [{ b: new Map([['k', lost('deep')]]) }] }).length > 0)
})
