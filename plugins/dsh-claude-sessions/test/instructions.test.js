import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import '../src/reader.js'
import { hasCode } from '../src/codes.js'
import { dshRenderedFiles, loadPack, loadPackMany, mapCwd, parseImports } from '../src/instructions.js'
import { load, makeProject } from './helpers/project.js'

// instructions-and-settings.md sections 3 and 4: import syntax, the delta to
// what DSH renders, the section order and the budget.

const tokens = (text) => parseImports(text).map((item) => item.token)

test('an import is an @ path at the start or after whitespace, without trailing punctuation', () => {
  assert.deepEqual(parseImports('@a.md and @docs/b.md, (@c.md) see @./d.md).'), [
    { token: 'a.md', index: 0 }, { token: 'docs/b.md', index: 10 }, { token: './d.md', index: 34 },
  ])
  assert.deepEqual(tokens(['mail a@b @ @. @!', '@x.md\t@~/.claude/y.md @/abs/z.md'].join('\n')), ['x.md', '~/.claude/y.md', '/abs/z.md'])
  assert.deepEqual(tokens(''), [])
})

test('tokens in code blocks and code spans are not imports, also with CRLF line ends', () => {
  const lines = [
    '@one.md', '```md', '@in-fence.md', '~~~', '```', '~~~~', '@in-tilde.md', '~~~', '~~~~',
    'text `@span.md` and ``a ` @span2.md`` then @two.md', 'an open ` tick @three.md', '', 'other ` tick @four.md',
    '````', '```', '@still-inside.md', '````', '@five.md',
  ]
  for (const end of ['\n', '\r\n']) {
    assert.deepEqual(tokens(lines.join(end)), ['one.md', 'two.md', 'three.md', 'four.md', 'five.md'])
  }
  assert.deepEqual(tokens(['```', '@never-closed.md'].join('\n')), [])
})

test('relative and absolute forms resolve; a scoped package name is only counted', async (t) => {
  const tree = makeProject(t, {
    files: {
      'work/app/docs/a.md': 'a @sub/d.md @../e.md', 'work/app/b.txt': 'b', 'work/app/c.markdown': 'c',
      'work/app/docs/sub/d.md': 'd', 'work/app/e.md': 'e',
    },
  })
  writeFileSync(join(tree.project, 'CLAUDE.md'), `@docs/a.md @./b.txt @${tree.project}/c.markdown @scope/name`)
  const loaded = await load(tree)
  assert.deepEqual(loaded.ofKind('import'), ['docs/a.md', 'docs/sub/d.md', 'e.md', 'b.txt', 'c.markdown'])
  assert.deepEqual(loaded.sections[1], { origin: 'import via docs/a.md', kind: 'import', relPath: 'docs/sub/d.md', text: 'd', bytes: 1, truncated: false })
  assert.deepEqual(loaded.counts, { 'import-missing': 1 })
})

test('a home-relative import names a file of the user Claude folder', async (t) => {
  const tree = makeProject(t, { files: { 'work/app/CLAUDE.md': '@~/.claude/notes.md', 'owner/.claude/notes.md': 'notes' } })
  assert.deepEqual((await load(tree)).ofKind('import'), ['~/.claude/notes.md'])
})

test('five hops are followed and the sixth is counted', async (t) => {
  const files = { 'work/app/CLAUDE.md': '@h1.md' }
  for (let i = 1; i <= 7; i++) files[`work/app/h${i}.md`] = `hop ${i} @h${i + 1}.md`
  const loaded = await load(makeProject(t, { files }))
  assert.deepEqual(loaded.ofKind('import'), ['h1.md', 'h2.md', 'h3.md', 'h4.md', 'h5.md'])
  assert.deepEqual(loaded.counts, { 'import-depth': 1 })
})

test('a cycle is skipped and a file reached twice is delivered once', async (t) => {
  const loaded = await load(makeProject(t, {
    files: {
      'work/app/CLAUDE.md': '@a.md @b.md', 'work/app/a.md': 'a @b.md @a.md @CLAUDE.md', 'work/app/b.md': 'b @a.md',
    },
  }))
  assert.deepEqual(loaded.ofKind('import'), ['a.md', 'b.md'])
  assert.deepEqual(loaded.counts, { 'import-cycle': 3, 'import-duplicate': 1 })
})

test('files DSH renders are listed, not delivered, and their imports are followed', async (t) => {
  const loaded = await load(makeProject(t, {
    files: {
      'work/app/AGENTS.md': 'agents @unread.md', 'work/app/unread.md': 'x', 'work/app/CLAUDE.md': '@AGENTS.md\nmore @a.md',
      'work/app/a.md': 'a', 'work/app/pkg/CLAUDE.md': 'below the working directory',
    },
  }))
  assert.deepEqual(loaded.skipped, ['AGENTS.md', 'CLAUDE.md'])
  // `AGENTS.md` has no import semantics, so `unread.md` stays out.
  assert.deepEqual(loaded.sections.map((section) => section.relPath), ['a.md'])
  assert.deepEqual(loaded.counts, {})
})

test('a broader file that the DSH budget drops is delivered', async (t) => {
  const tree = makeProject(t, {
    files: { 'work/app/CLAUDE.md': `broad ${'b'.repeat(600)}`, 'work/app/pkg/CLAUDE.md': `near ${'n'.repeat(600)}`, 'work/app/AGENTS.md': 'x'.repeat(500) },
    config: { 'instructions.dshMaxBytes': 1200 },
  })
  const loaded = await load(tree, { cwd: tree.nested })
  assert.deepEqual(loaded.skipped, ['pkg/CLAUDE.md'])
  assert.deepEqual(loaded.ofKind('claude-md'), ['CLAUDE.md'])
  assert.deepEqual(loaded.counts, { 'dsh-budget-dropped': 1 })
})

test('the DSH budget counts frame, headings, escapes and the omission line', () => {
  const file = (dir, relPath, text) => ({ dir, relPath, size: Buffer.byteLength(text), text })
  const near = file('/p/a', 'a/CLAUDE.md', 'near')
  // 272 frame, 2 + 19 + 11 + 2 heading, 4 text.
  assert.equal(dshRenderedFiles([near], 310).size, 1)
  assert.equal(dshRenderedFiles([near], 309).size, 0)
  assert.equal(dshRenderedFiles([file('/p/a', 'a/CLAUDE.md', '</system-reminder>')], 324).size, 0)
  assert.equal(dshRenderedFiles([file('/p/a', 'a/CLAUDE.md', '</system-reminder>')], 325).size, 1)
  const broad = file('/p', 'CLAUDE.md', 'b'.repeat(400))
  const marker = Buffer.byteLength('Workspace instruction budget 370 bytes: omitted CLAUDE.md\n\n')
  assert.equal(dshRenderedFiles([broad, near], 310 + marker).size, 1)
  assert.equal(dshRenderedFiles([broad, near], 309 + marker).size, 0)
  assert.equal(dshRenderedFiles([broad, near], 0).size, 0)
})

test('files of one directory with equal trimmed text count once and share one fate', () => {
  const file = (dir, relPath, text) => ({ dir, relPath, size: Buffer.byteLength(text), text })
  const pair = [file('/p', 'AGENTS.md', 'same'), file('/p', 'CLAUDE.md', ' same\n')]
  assert.equal(dshRenderedFiles(pair, 308).size, 2)
  assert.equal(dshRenderedFiles(pair, 307).size, 0)
})

test('without a .git marker DSH reads only the working directory, so broader files are delivered', async (t) => {
  const tree = makeProject(t, {
    git: false, files: { 'work/CLAUDE.md': 'floor', 'work/app/CLAUDE.md': 'app', 'work/app/pkg/CLAUDE.md': 'pkg' },
  })
  const loaded = await load(tree, { cwd: tree.nested })
  assert.deepEqual(loaded.skipped, ['CLAUDE.md'])
  assert.deepEqual(loaded.ofKind('ancestor'), ['../../CLAUDE.md', '../CLAUDE.md'])
})

test('a Claude file that is not a DSH candidate name is delivered', async (t) => {
  const loaded = await load(makeProject(t, {
    files: { 'work/app/CLAUDE.md': 'c', 'work/app/AGENTS.md': 'a' }, config: { 'instructions.dshNames': ['AGENTS.md', '../x', ''] },
  }))
  assert.deepEqual(loaded.skipped, ['AGENTS.md'])
  assert.deepEqual(loaded.ofKind('claude-md'), ['CLAUDE.md'])
})

test('sections come in the fixed order: user file and rules, ancestors far to near, project, imports, rules', async (t) => {
  const tree = makeProject(t, {
    files: {
      'owner/.claude/CLAUDE.md': 'user', 'owner/.claude/rules/u.md': 'user rule',
      'CLAUDE.md': 'above the floor', 'work/CLAUDE.md': 'far', 'work/mid/CLAUDE.md': 'near', 'work/mid/CLAUDE.local.md': 'near local',
      'work/mid/app/.git/x': '', 'work/mid/app/CLAUDE.md': '@i.md', 'work/mid/app/i.md': 'imported',
      'work/mid/app/.claude/CLAUDE.md': 'project', 'work/mid/app/.claude/rules/b.md': '---\npaths: src\n---\nb',
      'work/mid/app/.claude/rules/a.md': 'a', 'work/mid/app/.claude/rules/skip.txt': 'no', 'work/mid/app/.claude/rules/sub/c.md': 'no',
    },
  })
  const loaded = await load(tree, { cwd: join(tree.floor, 'mid', 'app') })
  assert.deepEqual(loaded.sections.map(({ kind, relPath }) => [kind, relPath]), [
    ['user-claude-md', '~/.claude/CLAUDE.md'], ['rule', '~/.claude/rules/u.md'], ['ancestor', '../../CLAUDE.md'], ['ancestor', '../CLAUDE.md'],
    ['ancestor', '../CLAUDE.local.md'], ['claude-md', '.claude/CLAUDE.md'], ['import', 'i.md'],
    ['rule', '.claude/rules/a.md'], ['rule', '.claude/rules/b.md'],
  ])
  assert.deepEqual(loaded.counts, {})
})

test('ancestors and the user file can be switched off, and maxAncestors keeps the nearest', async (t) => {
  const files = { 'owner/.claude/CLAUDE.md': 'user', 'work/CLAUDE.md': 'far', 'work/m/CLAUDE.md': 'near', 'work/m/app/.git/x': '' }
  const kinds = async (config) => {
    const tree = makeProject(t, { files, config })
    return (await load(tree, { cwd: join(tree.floor, 'm', 'app') })).sections.map((section) => section.relPath)
  }
  assert.deepEqual(await kinds({ 'instructions.maxAncestors': 1 }), ['~/.claude/CLAUDE.md', '../CLAUDE.md'])
  assert.deepEqual(await kinds({ 'instructions.maxAncestors': 0, 'instructions.loadUserClaudeMd': false }), [])
  assert.deepEqual(await kinds({ 'instructions.loadAncestors': false }), ['~/.claude/CLAUDE.md'])
})

test('sections with equal text are delivered once, the first in order', async (t) => {
  const loaded = await load(makeProject(t, { files: { 'owner/.claude/CLAUDE.md': 'same', 'work/CLAUDE.md': 'same', 'work/app/.claude/CLAUDE.md': ' \n' } }))
  assert.deepEqual(loaded.ofKind('user-claude-md'), ['~/.claude/CLAUDE.md'])
  assert.equal(loaded.sections.length, 1)
  assert.deepEqual(loaded.counts, { 'section-duplicate': 1 })
})

test('over the pack budget the later sections are dropped whole, with a marker inside the budget', async (t) => {
  const files = { 'work/app/CLAUDE.md': '@a.md @b.md @c.md' }
  for (const name of ['a', 'b', 'c']) files[`work/app/${name}.md`] = name.repeat(100)
  const run = async (budget) => load(makeProject(t, { files, config: { 'instructions.packBudgetBytes': budget } }))
  const size = (loaded) => loaded.sections.reduce((sum, section) => sum + section.bytes, 0)

  const exact = await run(300)
  assert.deepEqual([exact.ofKind('import').length, exact.counts], [3, {}])

  const over = await run(299)
  assert.deepEqual(over.ofKind('import'), ['a.md', 'b.md'])
  assert.deepEqual(over.counts, { 'pack-budget': 1 })
  assert.equal(over.sections.at(-1).kind, 'marker')
  assert.match(over.sections.at(-1).text, /^\[1 instruction section/)
  assert.ok(size(over) <= 299)

  // The marker needs the room of one more section.
  const tight = await run(205)
  assert.deepEqual([tight.ofKind('import'), tight.counts['pack-budget'], size(tight) <= 205], [['a.md'], 2, true])

  const none = await run(0)
  assert.deepEqual([none.sections, none.counts], [[], { 'pack-budget': 3 }])
})

test('the same directory gives the same result again', async (t) => {
  const tree = makeProject(t, { files: { 'work/app/CLAUDE.md': '@a.md', 'work/app/a.md': 'a', 'work/CLAUDE.md': 'up' } })
  const [first, second] = [await load(tree), await load(tree)]
  assert.deepEqual([first.sections, first.skipped, first.counts], [second.sections, second.skipped, second.counts])
})

test('a rule with a paths header says what it applies to; other headers stay as written', async (t) => {
  const rules = {
    a: ['---\npaths: src/**/*.ts\n---\nA', 'applies to: src/**/*.ts\n\nA'],
    b: ['---\npaths:\n  - "lib/**/*.{js,ts}"\n  - docs/*.md\n---\nB', 'applies to: lib/**/*.{js,ts}, docs/*.md\n\nB'],
    c: ['---\npaths: *anchor\n---\nC'], d: ['---\ntitle: x\n---\nD'], e: ['---\nE'], f: ['---\npaths: []\n---\nF'],
  }
  const files = Object.fromEntries(Object.entries(rules).map(([name, [text]]) => [`work/app/.claude/rules/${name}.md`, text]))
  const loaded = await load(makeProject(t, { files }))
  assert.deepEqual(loaded.sections.map((section) => section.text), Object.values(rules).map(([text, delivered = text]) => delivered))
  assert.deepEqual(loaded.sections.map((section) => section.bytes), loaded.sections.map((section) => Buffer.byteLength(section.text)))
})

const packOf = (tree, cwdLocal) => loadPack({ cwdLocal, config: tree.config, home: tree.home }, tree.seam)

test('loadPack takes the header cwd only: a resume gives the same pack as the import with an explicit choice', async (t) => {
  const tree = makeProject(t, {
    files: {
      'work/app/CLAUDE.md': '@a.md', 'work/app/a.md': 'a', 'other/CLAUDE.md': 'above', 'other/p/.git/x': '', 'other/p/.claude/CLAUDE.md': 'chosen',
      'other/p/.claude/settings.json': '{"permissions":{"deny":["Bash"]}}', 'other/p/sub/x': '',
    },
    config: { 'instructions.pathMap': [{ from: '/Users/example/w', to: '/nowhere' }] },
  })
  // The choice lies outside every allowed root and differs from what the map gives.
  const chosen = join(tree.root, 'other', 'p', 'sub')
  const input = { recorded: '/Users/example/w/app', pathMap: tree.config['instructions.pathMap'], allowedRoots: [tree.floor], userDir: tree.userClaude, storeRoot: tree.store, home: tree.home }
  const plan = (await mapCwd({ ...input, userChoice: chosen }, tree.seam)).value
  const first = await packOf(tree, plan.cwdLocal)
  assert.deepEqual([first.value.cwdLocal, first.value.projectRoot], [chosen, plan.projectRoot])
  assert.deepEqual(await packOf(tree, plan.cwdLocal), first)

  const project = await packOf(tree, join(tree.root, 'other', 'p'))
  assert.deepEqual(project.value.sections.map((section) => section.text), ['chosen'])
  assert.equal(project.value.permissions.deny.length, 1)
  assert.deepEqual(Object.keys(project.value), ['cwdLocal', 'projectRoot', 'sections', 'skippedDsh', 'permissions', 'ignored', 'agents', 'skills', 'warnings'])
  assert.deepEqual(JSON.parse(JSON.stringify(project.value)), project.value)
})

test('loadPack refuses a forged header cwd and one that is gone', async (t) => {
  const tree = makeProject(t, { files: { 'work/file': 'x' } })
  for (const cwd of ['/', tree.home, tree.root, tree.userClaude, tree.store, join(tree.floor, 'file'), 'work', undefined]) {
    assert.equal((await packOf(tree, cwd)).code, 'cwd-not-allowed', String(cwd))
  }
  assert.equal((await packOf(tree, join(tree.floor, 'gone'))).code, 'cwd-missing')
})

test('loadPackMany loads each real directory once, from its own project, and a failing one alone', async (t) => {
  const settings = (rule) => JSON.stringify({ permissions: { deny: [rule] } })
  const tree = makeProject(t, {
    files: {
      'work/app/.claude/settings.json': settings('Bash(a)'), 'work/app/.claude/agents/one.md': '---\nname: one\n---\n',
      'work/two/.git/x': '', 'work/two/.claude/settings.json': settings('Bash(b)'), 'work/two/.claude/CLAUDE.md': 'two',
    },
    links: { 'work/link': 'app' },
  })
  const [two, link, gone] = ['two', 'link', 'gone'].map((name) => join(tree.floor, name))
  const { value } = await loadPackMany([tree.project, two, link, tree.project, gone], tree.config, tree.seam, { home: tree.home })
  assert.deepEqual([...value.keys()], [tree.project, two, link, gone])
  assert.equal(value.get(link), value.get(tree.project))
  assert.deepEqual([value.get(tree.project), value.get(two)].map(({ value: pack }) => [pack.permissions.deny[0].raw, pack.agents.length, pack.sections.length]), [
    ['Bash(a)', 1, 0], ['Bash(b)', 0, 1],
  ])
  assert.equal(value.get(gone).code, 'cwd-missing')
})

test('loadPackMany stops at the node cap and at an abort', async (t) => {
  const tree = makeProject(t, { config: { 'links.maxNodes': 2 } })
  const dirs = ['a', 'b', 'c'].map((name) => join(tree.floor, name))
  for (const dir of dirs) mkdirSync(dir)
  const { value } = await loadPackMany([dirs[0], dirs[1], dirs[2], dirs[0]], tree.config, tree.seam, { home: tree.home })
  assert.deepEqual(dirs.map((dir) => value.get(dir).code ?? 'ok'), ['ok', 'ok', 'pack-limit'])
  assert.equal((await loadPackMany(dirs, tree.config, tree.seam, { home: tree.home, signal: AbortSignal.abort() })).code, 'aborted')
})

test('every code the module returns is registered', () => {
  const own = ['cwd-unmapped', 'cwd-missing', 'cwd-not-allowed', 'binary', 'dsh-budget-dropped', 'import-credential', 'import-cycle',
    'import-depth', 'import-duplicate', 'import-escape', 'import-extension', 'import-hidden', 'import-invalid', 'import-limit',
    'import-missing', 'pack-budget', 'pack-files', 'section-duplicate']
  const shared = ['denied', 'file-too-large', 'changed-during-read', 'io-error', 'foreign-owner', 'group-writable']
  assert.deepEqual([...own, ...shared].filter((code) => !hasCode(code)), [])
})

test('a file first reached at the depth limit and then imported directly has its imports followed', async (t) => {
  const files = { 'work/app/CLAUDE.md': '@h1.md @h4.md', 'work/app/x.md': 'x @y.md @gone.md', 'work/app/y.md': 'y' }
  for (let i = 1; i <= 5; i++) files[`work/app/h${i}.md`] = `hop ${i} @${i === 5 ? 'x' : `h${i + 1}`}.md`
  const loaded = await load(makeProject(t, { files }))
  assert.deepEqual(loaded.ofKind('import'), ['h1.md', 'h2.md', 'h3.md', 'h4.md', 'h5.md', 'x.md', 'y.md'])
  // The token that was stopped first is followed later, so it is no longer counted.
  assert.deepEqual(loaded.counts, { 'import-duplicate': 1, 'import-missing': 1 })
})

test('a project import cannot push the rules of the user out of the budget or the file count', async (t) => {
  const files = { 'owner/.claude/rules/u.md': 'user rule', 'work/app/CLAUDE.md': '@big.md', 'work/app/big.md': 'b'.repeat(900), 'work/app/.claude/rules/r.md': 'r'.repeat(900) }
  const loaded = await load(makeProject(t, { files, config: { 'instructions.packBudgetBytes': 1000 } }))
  assert.deepEqual([loaded.ofKind('rule'), loaded.ofKind('import')], [['~/.claude/rules/u.md'], ['big.md']])
  assert.deepEqual((await load(makeProject(t, { files, config: { 'instructions.maxPackFiles': 1 } }))).ofKind('rule'), ['~/.claude/rules/u.md'])
})

test('a dropped CLAUDE.md that links to a file DSH renders is not delivered', async (t) => {
  const tree = makeProject(t, {
    files: { 'work/app/pkg/AGENTS.md': 'n'.repeat(600) }, links: { 'work/app/CLAUDE.md': 'pkg/AGENTS.md' }, config: { 'instructions.dshMaxBytes': 1100 },
  })
  const loaded = await load(tree, { cwd: tree.nested })
  assert.deepEqual([loaded.skipped, loaded.sections], [['pkg/AGENTS.md'], []])
})
