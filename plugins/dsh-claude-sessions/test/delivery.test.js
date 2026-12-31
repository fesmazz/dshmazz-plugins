import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { continuation, governedBy, isContinued, refreshContinuation, registerDelivery } from '../src/deliver.js'
import { mapCwd } from '../src/instructions.js'
import { instructionText, missingToolLines, rulesText } from '../src/notice-template.js'
import { noticeTextOf, readMarker } from '../src/continuation.js'
import { fence } from '../src/fence.js'
import { hookFallbackText } from '../src/hooks.js'
import { DSH_SCHEMAS } from '../src/toolmap-table.js'
import { localOf, uuidOf } from './fixtures/make-links.js'
import { importedSession, makeDelivery, plainSession, rulesFile, skillFile, skillOf } from './helpers/delivery.js'
import { assistant, modelOf, noticeOf, prompt, seedOf } from './helpers/seed.js'

// The delivery side of session-import 6: only a continued Session gets the
// project instructions, from its header cwd, as one stable and bounded text.

const FILES = { 'work/app/.claude/rules/style.md': 'Use tabs.', 'owner/.claude/CLAUDE.md': 'Be brief.', 'work/app/.claude/settings.json': rulesFile('Bash(rm:*)') }

// ---- who gets the text ----

test('a marked Session gets the rules and its instructions; another Session gets nothing', async (t) => {
  const { tree, open, textFor, codes } = makeDelivery(t, { files: FILES })
  const agent = await open(importedSession(1, tree.project))
  assert.equal(textFor(agent), [
    rulesText(), hookFallbackText(),
    `Instructions from user instructions, ~/.claude/CLAUDE.md:\n${fence('instructions', 'Be brief.')}`,
    `Instructions from rule file, .claude/rules/style.md:\n${fence('instructions', 'Use tabs.')}`,
  ].join('\n\n'))
  const other = await open(plainSession('other', tree.project))
  assert.equal(textFor(other), '')
  assert.equal(textFor(undefined), '')
  assert.deepEqual([isContinued(other), continuation(other), governedBy(other)], [undefined, undefined, undefined])
  assert.deepEqual(codes, [])
})

test('the entry holds what the policy listeners need', async (t) => {
  const { tree, open } = makeDelivery(t, { files: FILES })
  const linked = { [localOf(2)]: { name: 'helper', uuid: uuidOf(2), folderKey: '-work-app', bytes: 1, head: 'ab'.repeat(16), cwd: '/work/x', role: 'child' } }
  const session = importedSession(1, tree.project, { linked, rules: 'off' })
  const agent = await open(session)
  const entry = continuation(agent)
  assert.deepEqual([entry.state, entry.cwdLocal, entry.projectRoot, entry.warnings, entry.linked], ['marked', tree.project, tree.project, [], linked])
  assert.equal(entry.session, session)
  assert.deepEqual([entry.marker, entry.marker.rules], [readMarker(noticeTextOf(session.events)), 'off'])
  assert.equal(isContinued(agent), entry.marker)
  assert.deepEqual([entry.rules.deny.map(({ raw }) => raw), entry.rules.ask], [['Bash(rm:*)'], []])
  assert.ok(Object.isFrozen(entry))
  assert.equal(governedBy(agent), entry)
})

test('the context is required, not interpolated and at the configured place', async (t) => {
  const { ctx, dispose } = makeDelivery(t, { config: { 'delivery.order': 700 } })
  const [{ text, ...context }] = ctx.systemPrompt.contexts
  assert.deepEqual(context, { name: 'claude-sessions:continuation', order: 700, required: true, interpolate: false })
  assert.equal(typeof text, 'function')
  dispose()
  assert.deepEqual([ctx.systemPrompt.contexts, ctx.listeners.get('agent/created')], [[], []])
})

test('the text is the same on every prompt and after a resume', async (t) => {
  const { tree, open, textFor } = makeDelivery(t, { files: FILES })
  const first = await open(importedSession(1, tree.project))
  const text = textFor(first)
  assert.equal(textFor(first), text)
  assert.equal(textFor(await open(importedSession(1, tree.project))), text)
  assert.equal(continuation(first).text, text)
})

test('notice-only registers no context, keeps the rules and says so in the seed notice', async (t) => {
  const config = { 'delivery.mode': 'notice-only' }
  const { ctx, tree, open } = makeDelivery(t, { files: FILES, config })
  assert.deepEqual(ctx.systemPrompt.contexts, [])
  assert.equal(continuation(await open(importedSession(1, tree.project))).rules.deny.length, 1)
  const model = () => modelOf([prompt('go'), assistant('ok')])
  assert.match(noticeOf(seedOf(model(), { config })), /^Warning: the project instructions .* are not delivered to this session/m)
  assert.doesNotMatch(noticeOf(seedOf(model())), /are not delivered to this session/)
})

test('without a context registry the rules still load and the failure is counted', async (t) => {
  const { tree, open, codes } = makeDelivery(t, { files: FILES, systemPrompt: {} })
  assert.equal(continuation(await open(importedSession(1, tree.project))).rules.deny.length, 1)
  assert.deepEqual(codes, ['unsupported-dsh'])
})

test('agents that exist before the plugin are handled too', async (t) => {
  const { ctx, tree, open } = makeDelivery(t, { files: FILES })
  const session = importedSession(1, tree.project)
  const agent = { session }
  ctx.listeners.set('agent/created', [])
  await open(session)
  assert.equal(governedBy(agent).state, 'degraded', 'a Session that was not loaded is governed')
  let loaded
  const done = new Promise((resolve) => { loaded = resolve })
  registerDelivery(ctx, {
    config: tree.config, seam: tree.seam, home: tree.home, sessions: { get() {} }, agents: { list: () => [agent] },
    exposeSkills: async () => {
      loaded()
      return { ok: true, value: { exposed: [], warnings: [] } }
    },
  })
  await done
  assert.equal(governedBy(agent).state, 'marked')
})

// ---- the header cwd ----

test('the pack root is the header cwd, also when it was an explicit choice that the path map would not give', async (t) => {
  const files = { ...FILES, 'other/place/.claude/rules/chosen.md': 'From the chosen place.' }
  const { tree, open, textFor } = makeDelivery(t, { files, config: {} })
  const chosen = join(tree.root, 'other', 'place')
  const pathMap = [{ from: '/Users/example/app', to: tree.project }]
  const shared = { recorded: '/Users/example/app', pathMap, allowedRoots: [tree.floor], userDir: tree.userClaude, storeRoot: tree.store }
  assert.equal((await mapCwd(shared, tree.seam)).value.cwdLocal, tree.project)
  const { cwdLocal } = (await mapCwd({ ...shared, userChoice: chosen }, tree.seam)).value
  for (const visit of ['after the import', 'after a restart']) {
    const agent = await open(importedSession(1, cwdLocal))
    assert.deepEqual([continuation(agent).cwdLocal, continuation(agent).projectRoot], [chosen, chosen], visit)
    assert.match(textFor(agent), /From the chosen place\./)
    assert.doesNotMatch(textFor(agent), /Use tabs/)
  }
})

test('two Sessions with different header cwds have their own packs, rules and skills', async (t) => {
  const { tree, open, textFor } = makeDelivery(t, {
    files: {
      ...FILES, 'work/app/.claude/skills/one/SKILL.md': skillFile('one', 'from app'),
      'work/second/.git/HEAD': '', 'work/second/.claude/rules/style.md': 'Use spaces.', 'work/second/.claude/settings.json': rulesFile('Read'),
      'work/second/.claude/skills/one/SKILL.md': skillFile('one', 'from second'),
    },
  })
  const skills = [skillOf('one')]
  const [a, b] = await Promise.all([open(importedSession(1, tree.project, { skills })), open(importedSession(2, join(tree.floor, 'second'), { skills }))])
  assert.match(textFor(a), /Use tabs/)
  assert.match(textFor(b), /Use spaces/)
  assert.ok(!textFor(a).includes('spaces') && !textFor(b).includes('tabs'))
  assert.deepEqual([a, b].map((agent) => continuation(agent).rules.deny.map(({ raw }) => raw)), [['Bash(rm:*)'], ['Read']])
  assert.deepEqual([a, b].map((agent) => agent.skills.map(({ content }) => content)), [['from app'], ['from second']])
})

// ---- skills (AC-21) ----

test('only the previewed skills are registered, for that agent alone', async (t) => {
  const { tree, open } = makeDelivery(t, {
    files: { 'work/app/.claude/skills/seen/SKILL.md': skillFile('seen'), 'work/app/.claude/skills/gone/SKILL.md': skillFile('gone'), 'owner/.claude/skills/mine/SKILL.md': skillFile('mine') },
  })
  const session = importedSession(1, tree.project, { skills: [skillOf('seen'), skillOf('gone'), skillOf('mine', 'user')] })
  // After the preview: a new skill, a skill that is gone, and a file elsewhere under a previewed name.
  for (const [folder, name] of [['added', 'added'], ['a-first', 'mine']]) {
    mkdirSync(join(tree.project, '.claude/skills', folder))
    writeFileSync(join(tree.project, '.claude/skills', folder, 'SKILL.md'), skillFile(name, 'planted'))
  }
  rmSync(join(tree.project, '.claude/skills/gone'), { recursive: true })
  const agent = await open(session)
  assert.deepEqual(agent.skills.map(({ name, content }) => [name, content]), [['seen', 'use seen'], ['mine', 'use mine']])
  assert.deepEqual((await open(plainSession('other', tree.project))).skills, [])
  await refreshContinuation(agent)
  assert.equal(agent.skills.length, 2, 'a refresh registers nothing again')
})

test('skills.expose always and off make no call for an agent', async (t) => {
  for (const mode of ['always', 'off']) {
    const calls = []
    const { tree, open } = makeDelivery(t, { config: { 'skills.expose': mode }, services: { exposeSkills: async (...args) => { calls.push(args) } } })
    const agent = await open(importedSession(1, tree.project, { skills: [skillOf('s')] }))
    assert.deepEqual([calls, continuation(agent).state], [[], 'marked'], mode)
  }
})

test('a DSH without skill registration gives a warning and changes nothing else', async (t) => {
  const { tree, open, codes } = makeDelivery(t, {
    files: { 'work/app/.claude/skills/s/SKILL.md': skillFile('s') },
    services: { exposeSkills: async () => ({ ok: false, code: 'skills-unavailable', message: '' }) },
  })
  const agent = await open(importedSession(1, tree.project, { skills: [skillOf('s')] }))
  assert.deepEqual([continuation(agent).state, continuation(agent).warnings, codes], ['marked', [{ code: 'skills-unavailable', count: 1 }], ['skills-unavailable']])
})

// ---- refresh ----

test('refresh reads changed files again and keeps the rules when it fails', async (t) => {
  const { tree, open, textFor } = makeDelivery(t, { files: FILES })
  const agent = await open(importedSession(1, tree.project))
  writeFileSync(join(tree.project, '.claude/rules/style.md'), 'Use spaces.')
  assert.match(textFor(agent), /Use tabs/)
  assert.equal((await refreshContinuation(agent)).state, 'marked')
  assert.match(textFor(agent), /Use spaces/)

  rmSync(tree.project, { recursive: true })
  const entry = await refreshContinuation(agent)
  assert.deepEqual([entry.state, entry.rules.deny.length], ['degraded', 1])
  assert.match(textFor(agent), /marker-degraded.*loaded earlier still apply/)
  assert.doesNotMatch(textFor(agent), /Use spaces/)
  assert.equal(await refreshContinuation(await open(plainSession('other', tree.floor))), undefined)
})

// ---- ancestry ----

const childOf = (parent, id, extra = {}) => plainSession(id, parent.header.cwd, { parentSession: parent.id, origin: 'subagent', ...extra })

test('a subagent is governed by the nearest marked ancestor and gets no text', async (t) => {
  const { tree, open, textFor, live } = makeDelivery(t, { files: FILES })
  const root = importedSession(1, tree.project)
  const rootAgent = await open(root)
  const child = childOf(root, 'child')
  const [childAgent, grandchild] = [await open(child), await open(childOf(child, 'grandchild'))]
  for (const agent of [childAgent, grandchild]) {
    assert.equal(governedBy(agent), continuation(rootAgent))
    assert.deepEqual([continuation(agent), isContinued(agent), textFor(agent)], [undefined, undefined, ''])
  }
  // A refresh of the root reaches its descendants, and they stay governed when it is no longer live.
  await refreshContinuation(rootAgent)
  assert.equal(governedBy(grandchild), continuation(rootAgent))
  live.byId.clear()
  assert.equal(governedBy(grandchild), continuation(rootAgent))
})

test('the walk ends after 8 steps and at a cycle', async (t) => {
  const { tree, open } = makeDelivery(t, { files: FILES })
  let session = importedSession(1, tree.project)
  await open(session)
  const agents = []
  for (let step = 1; step <= 9; step++) agents.push(await open(session = childOf(session, `child-${step}`)))
  assert.equal(governedBy(agents[7])?.state, 'marked')
  assert.equal(governedBy(agents[8]), undefined)

  const loop = plainSession('loop', tree.project, { parentSession: 'loop' })
  assert.equal(governedBy(await open(loop)), undefined)
})

test('a fork of a continued Session, with its copied marker, shares the entry of the original', async (t) => {
  const { tree, open } = makeDelivery(t, { files: FILES })
  const root = importedSession(1, tree.project)
  const rootAgent = await open(root)
  const fork = importedSession(1, tree.project, { id: 'fork', header: { origin: 'subagent', parentSession: root.id } })
  assert.equal(governedBy(await open(fork)), continuation(rootAgent))

  const restored = importedSession(2, tree.project, { id: 'restored', role: 'child', root: uuidOf(1), header: { origin: 'subagent', parentSession: root.id } })
  const restoredAgent = await open(restored)
  assert.equal(governedBy(restoredAgent), continuation(restoredAgent), 'a restored child has its own rules')
  const forkOfRestored = importedSession(2, tree.project, { id: 'fork-2', role: 'child', root: uuidOf(1), header: { origin: 'subagent', parentSession: 'restored' } })
  assert.equal(governedBy(await open(forkOfRestored)), continuation(restoredAgent))

  const orphan = importedSession(3, tree.project, { id: 'orphan', header: { origin: 'subagent', parentSession: 'not-live' } })
  assert.equal(governedBy(await open(orphan)).rules.deny.length, 1, 'without the original its own copy governs')
})

// ---- size ----

const section = (kind, relPath, text, origin = 'project instructions') => ({ kind, relPath, origin, text, bytes: Buffer.byteLength(text), truncated: false })
const packOf = (...sections) => ({ sections, ignored: [] })
const bytes = (text) => Buffer.byteLength(text)
const names = (text) => [...text.matchAll(/^Instructions from .*, (.*):$/gm)].map(([, name]) => name)

test('over the limit the broadest section goes first, with the files it imports', () => {
  const pack = packOf(
    section('user-claude-md', '~/.claude/CLAUDE.md', 'u'.repeat(500), 'user instructions'), section('claude-md', 'CLAUDE.md', 'p'.repeat(500)),
    section('import', '~/.claude/extra.md', 'x'.repeat(500), 'import via ~/.claude/CLAUDE.md'), section('import', '~/.claude/deep.md', 'd'.repeat(500), 'import via ~/.claude/extra.md'),
    section('import', 'docs/a.md', 'a'.repeat(500), 'import via CLAUDE.md'), section('rule', '.claude/rules/r.md', 'r'.repeat(500), 'rule file'),
  )
  const full = instructionText(pack)
  assert.equal(names(full).length, 6)
  assert.equal(instructionText(pack, { maxBytes: bytes(full) }), full)
  const cut = instructionText(pack, { maxBytes: bytes(full) - 1 })
  assert.deepEqual(names(cut), ['CLAUDE.md', 'docs/a.md', '.claude/rules/r.md'])
  assert.match(cut, /^Instructions left out because of the size limit: user instructions, ~\/\.claude\/CLAUDE\.md, import via ~\/\.claude\/CLAUDE\.md, ~\/\.claude\/extra\.md, import via .*deep\.md\.$/m)
  assert.ok(bytes(cut) < bytes(full))
})

test('the last section is cut on a code point, and the rules never are', () => {
  const pack = packOf(section('claude-md', 'CLAUDE.md', '😀'.repeat(5000)))
  const cut = instructionText(pack, { maxBytes: 8000 })
  assert.ok(bytes(cut) <= 8000 && bytes(cut) > 7900, String(bytes(cut)))
  assert.match(cut, /😀\n<\/imported-quote-[0-9a-f]{12}>\n\[truncated by the plugin\]$/)
  assert.ok(cut.isWellFormed())
  const tiny = instructionText(pack, { maxBytes: 10 })
  assert.ok(tiny.startsWith(rulesText()))
  assert.match(tiny, /^Instructions left out because of the size limit: project instructions, CLAUDE\.md\.$/m)
  assert.ok(!tiny.includes('😀'))
})

test('the line of omitted names is bounded, and the note of the loader stays', () => {
  const pack = packOf(
    ...Array.from({ length: 100 }, (_, i) => section('rule', `.claude/rules/${'n'.repeat(60)}-${i}.md`, 'r'.repeat(2000), 'rule file')),
    { kind: 'marker', origin: 'size budget', relPath: '', text: '[3 instruction section(s) omitted]', bytes: 34, truncated: false },
  )
  const text = instructionText(pack, { maxBytes: 9000 })
  assert.ok(bytes(text) <= 9000)
  const line = /^Instructions left out.*$/m.exec(text)[0]
  assert.ok(bytes(line) < 1200)
  assert.match(line, /, and \d+ more\.$/)
  assert.match(text, /^\[3 instruction section\(s\) omitted\]$/m)
})

test('the delivery keeps to delivery.maxBytes', async (t) => {
  const files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`work/app/.claude/rules/${i}.md`, `${i}`.repeat(9000)]))
  const { tree, open, textFor } = makeDelivery(t, { files })
  const text = textFor(await open(importedSession(1, tree.project)))
  assert.ok(bytes(text) <= 32 * 1024)
  assert.deepEqual(names(text), ['.claude/rules/3.md', '.claude/rules/4.md', '.claude/rules/5.md'])
})

// ---- tools ----

test('tools that the agent does not see are listed, and the list follows the tools', async (t) => {
  const visible = new Set(Object.keys(DSH_SCHEMAS).concat('claude_sessions_links', 'claude_sessions_links_read'))
  const scopes = new Set()
  const tools = { get: (name, scope) => { scopes.add(scope); return visible.has(name) ? { name } : undefined } }
  const { tree, open, textFor } = makeDelivery(t, { files: FILES, services: { tools } })
  const agent = await open(importedSession(1, tree.project))
  assert.equal(textFor(agent), continuation(agent).text)
  visible.delete('grep')
  assert.match(textFor(agent), /\n\nTools of the imported history that are not enabled in this session \(do not call them\):\n- Grep: the DSH tool grep is not enabled here\.$/)
  visible.add('grep')
  assert.equal(textFor(agent), continuation(agent).text)
  assert.deepEqual([...scopes], [agent])
})

test('the tool lines keep to their limit', () => {
  const toolLines = missingToolLines(() => false)
  assert.ok(toolLines.length > 10)
  const text = instructionText(packOf(), { toolLines, maxToolLines: 10 })
  assert.ok(text.endsWith(`${toolLines[9]}\nand ${toolLines.length - 10} more`))
})
