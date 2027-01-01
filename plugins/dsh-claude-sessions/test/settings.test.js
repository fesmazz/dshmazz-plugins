import { test } from 'node:test'
import assert from 'node:assert/strict'
import '../src/reader.js'
import { hasCode } from '../src/codes.js'
import { createGate } from '../src/instructions.js'
import { loadSettings, parseSettings } from '../src/settings.js'
import { makeProject } from './helpers/project.js'

// instructions-and-settings.md section 5, parsing: what is kept, what is
// reported and the limits.

const parse = (settings, source = 'project') => parseSettings(typeof settings === 'string' ? settings : JSON.stringify(settings), source)
const raws = (rules) => rules.map((rule) => rule.raw)
const countsOf = ({ warnings }) => Object.fromEntries(warnings.map(({ code, count }) => [code, count]))

async function load(tree) {
  const gate = await createGate({ config: tree.config, projectRoot: tree.project, floor: tree.floor }, tree.seam)
  return (await loadSettings(gate)).value
}

test('deny and ask become rules; allow is only counted', () => {
  const parsed = parse({ permissions: { deny: ['Bash(rm:*)'], ask: ['WebFetch'], allow: ['Read', 'Bash(*)'] } })
  assert.deepEqual(parsed.deny, [{ tool: 'bash', claudeTool: 'Bash', specifier: 'rm:*', source: 'project', raw: 'Bash(rm:*)' }])
  assert.deepEqual(parsed.ask, [{ tool: 'web_fetch', claudeTool: 'WebFetch', specifier: null, source: 'project', raw: 'WebFetch' }])
  assert.equal(parsed.allowIgnored, 2)
  assert.deepEqual(parsed.ignored, [{ source: 'project', key: 'allow', reason: 'allow-never-widens', count: 2 }])
  assert.deepEqual(parsed.warnings, [])
})

test('a permission mode has no effect and is reported by name only', () => {
  for (const mode of ['bypassPermissions', 'acceptEdits', 'plan']) {
    const parsed = parse({ permissions: { defaultMode: mode, deny: ['Bash'], additionalDirectories: ['/x'], disableBypassPermissionsMode: 'disable' } })
    assert.deepEqual(raws(parsed.deny), ['Bash'])
    assert.deepEqual(parsed.ignored, ['defaultMode', 'additionalDirectories', 'disableBypassPermissionsMode'].map((key) => ({ source: 'project', key, reason: 'not-applied' })))
    assert.ok(!JSON.stringify(parsed).includes(mode))
  }
})

test('hooks and env are reported with a count, known keys by name, the rest together', () => {
  const parsed = parse({
    $schema: 'x', model: 'm', disableAllHooks: false, hooks: { PreToolUse: [{}, {}], Stop: [] }, env: { A: '1', B: '2', C: '3' },
    allow: ['Bash'], permissions: { deny: [], hooks: {}, extra: 1 },
  }, 'local')
  assert.deepEqual(parsed.ignored, [
    { source: 'local', key: 'model', reason: 'not-applied' }, { source: 'local', key: 'disableAllHooks', reason: 'not-applied' },
    { source: 'local', key: 'hooks', reason: 'hooks-not-executed', count: 2 }, { source: 'local', key: 'env', reason: 'env-not-applied', count: 3 },
    // `$schema`, the misplaced `allow`, and `hooks` and `extra` below `permissions`.
    { source: 'local', key: 'other', reason: 'unknown-key', count: 4 },
  ])
  assert.equal(parsed.allowIgnored, 0)
})

test('text that is not a JSON object is invalid; a byte-order mark is accepted', () => {
  for (const text of ['', '[]', 'null', '7', '{"a":1,}', '{ // c\n}', `${'['.repeat(100000)}`]) {
    assert.deepEqual([parse(text).deny, countsOf(parse(text))], [[], { 'settings-invalid': 1 }], text.slice(0, 10))
  }
  assert.deepEqual(countsOf(parse({ permissions: ['Bash'] })), { 'settings-invalid': 1 })
  assert.deepEqual(raws(parse('\uFEFF{"permissions":{"deny":["Bash"]}}').deny), ['Bash'])
  assert.deepEqual(countsOf(parse({})), {})
})

test('at most 1,000 entries per list and 512 characters per rule', () => {
  const many = (n) => Array.from({ length: n }, (_, i) => `Bash(c${i})`)
  assert.deepEqual([parse({ permissions: { deny: many(1000) } }).deny.length, countsOf(parse({ permissions: { deny: many(1000) } }))], [1000, {}])
  const over = parse({ permissions: { deny: many(1003), ask: many(1001) } })
  assert.deepEqual([over.deny.length, over.ask.length, countsOf(over)], [1000, 1000, { 'rules-limit': 4 }])
  const sized = (n) => `Bash(${'a'.repeat(n - 6)})`
  const long = parse({ permissions: { deny: [sized(512), sized(513)] } })
  assert.deepEqual([long.deny.length, countsOf(long)], [1, { 'rules-limit': 1 }])
})

test('entries that are not rules, and tools without a DSH tool, are dropped and counted', () => {
  const parsed = parse({ permissions: { deny: ['Bash', 7, null, 'rm -rf', 'Bash(x', '', 'a\0b', 'mcp__s__t', 'NotebookEdit'], ask: 'Bash' } })
  assert.deepEqual([raws(parsed.deny), parsed.ask, countsOf(parsed)], [['Bash'], [], { 'rule-invalid': 7, 'rule-unmapped-tool': 2 }])
})

test('the three files add up in order; an invalid one does not stop the others', async (t) => {
  const rule = (raw) => JSON.stringify({ permissions: { deny: [raw], allow: ['Read'] } })
  const files = { 'owner/.claude/settings.json': rule('Bash(u)'), 'work/app/.claude/settings.json': '{', 'work/app/.claude/settings.local.json': rule('Bash(l)') }
  const loaded = await load(makeProject(t, { files }))
  assert.deepEqual(loaded.permissions.deny.map(({ raw, source }) => [raw, source]), [['Bash(u)', 'user'], ['Bash(l)', 'local']])
  assert.equal(loaded.permissions.allowIgnored, 2)
  assert.deepEqual(loaded.warnings, [{ code: 'settings-refused:project', count: 1 }])
  assert.deepEqual(await load(makeProject(t)), { permissions: { deny: [], ask: [], allowIgnored: 0 }, ignored: [], warnings: [] })
})

test('the settings cap is 256 KiB whatever the instruction file cap is', async (t) => {
  const sized = (bytes) => {
    const text = JSON.stringify({ permissions: { deny: ['Bash'] }, pad: '' })
    return text.replace('"pad":""', `"pad":"${'x'.repeat(bytes - text.length)}"`)
  }
  const run = (bytes) => load(makeProject(t, {
    files: { 'work/app/.claude/settings.json': sized(bytes) }, config: { 'instructions.maxFileBytes': 10 },
  }))
  assert.equal((await run(256 * 1024)).permissions.deny.length, 1)
  const over = await run(256 * 1024 + 1)
  assert.deepEqual([over.permissions.deny, over.warnings], [[], [{ code: 'settings-refused:project', count: 1 }]])
})

test('every code the module returns is registered', () => {
  assert.deepEqual(['settings-invalid', 'settings-refused', 'rules-limit', 'rule-invalid', 'rule-unmapped-tool'].filter((code) => !hasCode(code)), [])
})
