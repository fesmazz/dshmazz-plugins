import { test } from 'node:test'
import assert from 'node:assert/strict'
import { unlinkSync } from 'node:fs'
import { join } from 'node:path'
import '../src/reader.js'
import { createSkillExposure, isSkillEntry } from '../src/agents-skills.js'
import { hasCode } from '../src/codes.js'
import { loadPack, openProject } from '../src/instructions.js'
import { makeProject } from './helpers/project.js'
import { fakeAgent } from './helpers/skill-registry.js'

// instructions-and-settings.md section 6: the agent catalog, the skill list and
// the two ways to offer skills to DSH.

const md = (header, body = 'body') => `---\n${header}\n---\n${body}`
const skill = (name, description = 'does it', extra = '') => md(`name: ${name}\ndescription: ${description}${extra}`, `use ${name}`)

async function pack(tree) {
  const { value } = await loadPack({ cwdLocal: tree.project, config: tree.config, home: tree.home }, tree.seam)
  return { ...value, counts: Object.fromEntries(value.warnings.map(({ code, count }) => [code, count])) }
}
const exposureOf = (tree) => createSkillExposure({
  config: tree.config, openProject: (cwdLocal) => openProject({ cwdLocal, config: tree.config, home: tree.home }, tree.seam),
})

test('agents are cataloged with display data and without their body', async (t) => {
  const text = md('name: reviewer\ndescription: Reads code\ntools: Read, Bash(git diff:*, x), mcp__s__t, Unknown\nmodel: opus', 'PROMPT')
  const loaded = await pack(makeProject(t, {
    files: { 'work/app/.claude/agents/r.md': text, 'work/app/.claude/agents/list.md': md('tools: [Grep, Edit]'), 'owner/.claude/agents/mine.md': md('description: d\ncolor: red') },
  }))
  assert.deepEqual(loaded.agents, [
    { name: 'list', description: '', tools: ['grep', 'edit'], model: null, relPath: '.claude/agents/list.md', bytes: 32 },
    { name: 'reviewer', description: 'Reads code', tools: ['read', 'bash', 'unmapped'], model: 'opus', relPath: '.claude/agents/r.md', bytes: Buffer.byteLength(text) },
    { name: 'mine', description: 'd', tools: null, model: null, relPath: '~/.claude/agents/mine.md', bytes: 38 },
  ])
  assert.ok(!JSON.stringify(loaded).includes('PROMPT'))
  assert.deepEqual(loaded.counts, { 'frontmatter-unknown-key': 1 })
})

test('an agent name falls back to the file stem, is unique and keeps the project one', async (t) => {
  const loaded = await pack(makeProject(t, {
    files: {
      'work/app/.claude/agents/good-stem.md': md('name: Not Valid'), 'work/app/.claude/agents/Bad_Stem.md': md('name: Also Bad'),
      'work/app/.claude/agents/same.md': md('description: project'), 'owner/.claude/agents/other.md': md('name: same\ndescription: user'),
      'work/app/.claude/agents/plain.md': 'no header', 'work/app/.claude/agents/note.txt': 'x', 'work/app/.claude/agents/sub/deep.md': md('name: deep'),
      'work/app/.claude/agents/long.md': md(`description: ${'d'.repeat(301)}`),
    },
  }))
  assert.deepEqual(loaded.agents.map(({ name, description }) => [name, description.slice(0, 7)]), [['good-stem', ''], ['long', 'ddddddd'], ['same', 'project']])
  assert.equal(loaded.agents[1].description.length, 300)
  assert.deepEqual(loaded.counts, { 'agent-name-invalid': 1, 'agent-shadowed': 1, 'frontmatter-invalid': 1 })
})

test('at most 64 agents and 128 skills are read, project files first', async (t) => {
  const files = { 'owner/.claude/agents/z.md': md('name: z'), 'owner/.claude/skills/z/SKILL.md': skill('z') }
  for (let i = 0; i < 64; i++) files[`work/app/.claude/agents/a${i}.md`] = md('description: x')
  for (let i = 0; i < 128; i++) files[`work/app/.claude/skills/s${i}/SKILL.md`] = skill(`s${i}`)
  const loaded = await pack(makeProject(t, { files }))
  assert.deepEqual([loaded.agents.length, loaded.skills.length], [64, 128])
  assert.ok(![...loaded.agents, ...loaded.skills].some(({ name }) => name === 'z'))
  assert.deepEqual(loaded.counts, { 'agents-limit': 1, 'skills-limit': 1 })
})

test('skills need a name DSH accepts and a description; keys DSH cannot honor are listed', async (t) => {
  const loaded = await pack(makeProject(t, {
    files: {
      'work/app/.claude/skills/a/SKILL.md': skill('My_Skill one', 'text', '\nallowed-tools: Bash\nmodel: opus\nhooks:\n  Stop: x\nlicense: MIT'),
      'work/app/.claude/skills/b/SKILL.md': skill('double--hyphen'), 'work/app/.claude/skills/c/SKILL.md': skill('\u00e9t\u00e9'),
      'work/app/.claude/skills/d/SKILL.md': md('name: d'), 'work/app/.claude/skills/e/SKILL.md': md('description: no name'),
      'work/app/.claude/skills/f/other.md': 'x', 'work/app/.claude/skills/loose.md': skill('loose'), 'work/app/.claude/skills/g/h/SKILL.md': skill('deep'),
      'owner/.claude/skills/x/SKILL.md': skill('my-skill-one'), 'owner/.claude/skills/y/SKILL.md': skill('y'),
    },
  }))
  assert.deepEqual(loaded.skills.map(({ name, relPath, ignoredKeys }) => [name, relPath, ignoredKeys]), [
    ['my-skill-one', '.claude/skills/a/SKILL.md', ['allowed-tools', 'model', 'hooks']], ['y', '~/.claude/skills/y/SKILL.md', []],
  ])
  assert.deepEqual(loaded.counts, { 'frontmatter-unknown-key': 1, 'skill-name-invalid': 3, 'skill-description-missing': 1, 'skill-shadowed': 1 })
})

test('the catalog and the skill list can be switched off, and commands are only counted', async (t) => {
  const files = { 'work/app/.claude/agents/a.md': md('name: a'), 'work/app/.claude/skills/s/SKILL.md': skill('s'), 'work/app/.claude/commands/c.md': 'x' }
  const loaded = await pack(makeProject(t, { files, config: { 'agents.catalog': false, 'skills.expose': 'off' } }))
  assert.deepEqual([loaded.agents, loaded.skills, loaded.counts], [[], [], { 'commands-not-supported': 1 }])
})

/** The preview entry of a skill in a folder of its own name. */
const entry = (name, source = 'project') => ({ name, source, relPath: `${source === 'user' ? '~/' : ''}.claude/skills/${name}/SKILL.md` })
const SKILLS = { 'work/app/.claude/skills/one/SKILL.md': skill('one'), 'work/app/.claude/skills/two/SKILL.md': skill('two'), 'owner/.claude/skills/mine/SKILL.md': skill('mine') }

test('imported: the named skills are registered in the context of the agent', async (t) => {
  const tree = makeProject(t, { files: SKILLS })
  const agent = fakeAgent()
  const { value } = await exposureOf(tree).exposeSkills(agent, [entry('mine', 'user'), entry('one'), entry('gone')], tree.project)
  assert.deepEqual(value, { exposed: ['one', 'mine'], warnings: [] })
  assert.deepEqual(agent.registered[0], {
    name: 'one', description: 'does it', content: 'use one', source: 'claude-project', provider: 'claude-sessions',
    invocation: { modelInvocable: true, userInvocable: true }, path: join(tree.project, '.claude/skills/one/SKILL.md'),
    resourceBase: { kind: 'directory', path: join(tree.project, '.claude/skills/one') },
  })
  assert.equal(agent.registered[1].source, 'claude-user')
})

test('imported: the limit of 128 is not used up by files or entries outside the preview', async (t) => {
  const files = { 'owner/.claude/skills/mine/SKILL.md': skill('mine') }
  for (let i = 0; i < 128; i++) files[`work/app/.claude/skills/a${i}/SKILL.md`] = skill(`a${i}`)
  const tree = makeProject(t, { files })
  const entries = [...Array(128).fill({ name: 'no file' }), entry('mine', 'user')]
  const { value } = await exposureOf(tree).exposeSkills(fakeAgent(), entries, tree.project)
  assert.deepEqual(value, { exposed: ['mine'], warnings: [] })
})

test('imported: a name that DSH ranks higher is left alone, a weaker one is not', async (t) => {
  const tree = makeProject(t, { files: SKILLS })
  const agent = fakeAgent([{ name: 'one', source: 'project-dsh' }, { name: 'two', source: 'user-dsh' }])
  const { value } = await exposureOf(tree).exposeSkills(agent, [entry('one'), entry('two')], tree.project)
  assert.deepEqual(value, { exposed: ['two'], warnings: [{ code: 'skill-shadowed', count: 1 }] })
})

test('imported: the two invocation switches are honored because they only restrict', async (t) => {
  const tree = makeProject(t, {
    files: {
      'work/app/.claude/skills/a/SKILL.md': skill('a', 'x', '\ndisable-model-invocation: true'),
      'work/app/.claude/skills/b/SKILL.md': skill('b', 'x', '\nuser-invocable: False\ndisable-model-invocation: maybe'),
    },
  })
  const agent = fakeAgent()
  await exposureOf(tree).exposeSkills(agent, [entry('a'), entry('b')], tree.project)
  assert.deepEqual(agent.registered.map(({ invocation }) => invocation), [
    { modelInvocable: false, userInvocable: true }, { modelInvocable: true, userInvocable: false },
  ])
})

test('a DSH without the registry, or one that fails, gives a code and never a throw', async (t) => {
  const tree = makeProject(t, { files: SKILLS })
  const { exposeSkills } = exposureOf(tree)
  const throwing = { get ctx() { throw new Error('no') } }
  for (const agent of [{}, { ctx: {} }, { ctx: { skills: {} } }, { ctx: { skills: { register() {} } } }, throwing]) {
    assert.equal((await exposeSkills(agent, [entry('one')], tree.project)).code, 'skills-unavailable')
  }
  const refusing = { ctx: { skills: { list: async () => [], register() { throw new Error('no') } } } }
  assert.deepEqual((await exposeSkills(refusing, [entry('one')], tree.project)).value, { exposed: [], warnings: [{ code: 'skill-not-registered', count: 1 }] })
  assert.equal((await exposeSkills(fakeAgent(), [entry('one')], join(tree.floor, 'gone'))).code, 'cwd-missing')
})

test('always: the provider lists the skills of a Claude project and reads a body on demand', async (t) => {
  const tree = makeProject(t, { files: SKILLS, config: { 'skills.expose': 'always' } })
  const { provider, exposeSkills } = exposureOf(tree)
  const { candidates, complete } = await provider.list({ cwd: tree.project })
  assert.equal(complete, true)
  assert.deepEqual(candidates.map(({ name, rank, provider: owner }) => [name, rank, owner]), [
    ['one', 260, provider.name], ['two', 260, provider.name], ['mine', 260, provider.name],
  ])
  assert.ok(candidates.every((candidate) => !('content' in candidate)))
  assert.equal((await provider.get(candidates[0], { cwd: tree.project })).content, 'use one')

  unlinkSync(join(tree.project, '.claude/skills/one/SKILL.md'))
  assert.equal(await provider.get(candidates[0], { cwd: tree.project }), undefined)
  // The provider answers for every agent, so nothing is registered for one.
  const agent = fakeAgent()
  assert.deepEqual([(await exposeSkills(agent, [entry('two')], tree.project)).value.exposed, agent.registered], [[], []])
})

test('always: a directory without Claude skills, a refused one and an aborted call list nothing', async (t) => {
  const tree = makeProject(t, { files: { 'owner/.claude/skills/mine/SKILL.md': skill('mine') }, config: { 'skills.expose': 'always' } })
  const { provider } = exposureOf(tree)
  for (const cwd of [tree.project, tree.home, tree.userClaude, '/', undefined]) {
    assert.deepEqual(await provider.list({ cwd }), { candidates: [], complete: true }, String(cwd))
  }
  assert.equal((await provider.list({ cwd: tree.project, signal: AbortSignal.abort() })).complete, false)
})

test('every code the module returns is registered', () => {
  const codes = ['skills-unavailable', 'agent-name-invalid', 'agent-shadowed', 'agents-limit', 'frontmatter-invalid', 'frontmatter-refused-key',
    'frontmatter-unknown-key', 'skill-description-missing', 'skill-name-invalid', 'skill-not-registered', 'skill-shadowed', 'skills-limit',
    'commands-not-supported', 'pack-limit', 'aborted']
  assert.deepEqual(codes.filter((code) => !hasCode(code)), [])
})

test('a listed skill carries the three fields of its preview entry', async (t) => {
  const { skills } = await pack(makeProject(t, { files: SKILLS }))
  const entries = skills.map(({ name, source, relPath }) => ({ name, source, relPath }))
  assert.deepEqual(entries, [entry('one'), entry('two'), entry('mine', 'user')])
  assert.ok(entries.every(isSkillEntry))
})

test('a preview entry has exactly three fields and a path that belongs to its source', () => {
  const good = entry('one')
  for (const bad of [
    null, 'one', ['one'], {}, { name: 'one' }, { ...good, extra: 1 }, { ...good, name: 'One' }, { ...good, name: 'a--b' }, { ...good, name: 7 },
    { ...good, source: 'user' }, { ...good, source: 'local' }, { ...good, relPath: '~/.claude/skills/one/SKILL.md' },
    { ...good, relPath: '.claude/skills/../SKILL.md' }, { ...good, relPath: '.claude/skills/a/b/SKILL.md' }, { ...good, relPath: '/x/.claude/skills/one/SKILL.md' },
    { ...good, relPath: '.claude/skills/one/other.md' }, { ...good, relPath: '.claude/skills/one/SKILL.md\n' },
  ]) assert.equal(isSkillEntry(bad), false, JSON.stringify(bad))
})
