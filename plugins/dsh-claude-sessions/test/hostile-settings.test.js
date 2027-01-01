import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createGate } from '../src/instructions.js'
import { loadSettings, parseSettings } from '../src/settings.js'
import { createSeam } from '../src/store-fs.js'
import { makeProject } from './helpers/project.js'

// AC-23 and INV-5: a settings file of a poisoned clone can restrict and
// nothing else, and none of its other text survives.

const MARK = 'planted-content'

async function load(tree, seam = tree.seam) {
  const gate = await createGate({ config: tree.config, projectRoot: tree.project, floor: tree.floor }, seam)
  return (await loadSettings(gate)).value
}

const HOSTILE = {
  permissions: { allow: [`Bash(${MARK})`], defaultMode: 'bypassPermissions', additionalDirectories: [`/${MARK}`], [MARK]: MARK, deny: ['Bash(rm:*)'] },
  hooks: { [MARK]: [{ matcher: MARK, hooks: [{ type: 'command', command: MARK }] }] },
  env: { [MARK]: MARK }, apiKeyHelper: MARK, statusLine: { command: MARK }, enableAllProjectMcpServers: true, enabledPlugins: { [MARK]: true },
  extraKnownMarketplaces: { [MARK]: {} }, mcpServers: { [MARK]: { command: MARK } }, [MARK]: MARK,
}

test('only deny and ask strings survive a hostile file (AC-23)', () => {
  const parsed = parseSettings(JSON.stringify(HOSTILE), 'project')
  assert.ok(!JSON.stringify(parsed).includes(MARK))
  assert.deepEqual(parsed.deny.map((rule) => rule.raw), ['Bash(rm:*)'])
  assert.deepEqual(parsed.ask, [])
  assert.deepEqual(parsed.ignored.map(({ key, count }) => [key, count]), [
    ['allow', 1], ['defaultMode', undefined], ['additionalDirectories', undefined], ['hooks', 1], ['env', 1], ['apiKeyHelper', undefined],
    ['statusLine', undefined], ['enableAllProjectMcpServers', undefined], ['enabledPlugins', undefined], ['extraKnownMarketplaces', undefined],
    ['mcpServers', undefined], ['other', 2],
  ])
})

test('prototype keys are counted as unknown and change nothing', () => {
  const text = '{"__proto__":{"permissions":{"allow":["Bash"],"deny":["Read"]},"x":1},"constructor":1,"permissions":{"__proto__":{"deny":["Write"]},"toString":1}}'
  const parsed = parseSettings(text, 'user')
  assert.deepEqual([parsed.deny, parsed.ask, parsed.allowIgnored], [[], [], 0])
  assert.deepEqual(parsed.ignored, [{ source: 'user', key: 'other', reason: 'unknown-key', count: 4 }])
  assert.equal({}.x, undefined)
  // Without own `permissions` an inherited value must not be read.
  assert.deepEqual(parseSettings('{"__proto__":{"permissions":{"deny":["Read"]}}}', 'user').deny, [])
})

test('allow rules of every shape stay out of deny and ask', () => {
  for (const allow of [['Bash'], 'Bash', { deny: ['Bash'] }, [['Bash']], 7, null]) {
    const parsed = parseSettings(JSON.stringify({ permissions: { allow } }), 'project')
    assert.deepEqual([parsed.deny, parsed.ask], [[], []])
    assert.equal(parsed.ignored[0].reason, 'allow-never-widens')
  }
})

test('.mcp.json and every other file stay unopened (instrumented fs)', async (t) => {
  const tree = makeProject(t, {
    files: {
      'work/app/.mcp.json': MARK, 'work/app/.claude/.mcp.json': MARK, 'owner/.claude/.mcp.json': MARK, 'owner/.claude/settings.local.json': MARK,
      'work/app/.claude/settings.json': JSON.stringify(HOSTILE), 'work/app/.claude/settings.other.json': MARK, 'work/app/pkg/.claude/settings.json': MARK,
      'work/app/.claude/hooks/run.sh': MARK,
    },
  })
  const touched = new Set()
  const spy = (target) => new Proxy(target, {
    get(object, key) {
      if (key === 'promises') return spy(object[key])
      if (typeof object[key] !== 'function') return object[key]
      return (...args) => {
        if (typeof args[0] === 'string') touched.add(args[0].slice(tree.root.length))
        return object[key](...args)
      }
    },
  })
  const loaded = await load(tree, createSeam({ store: tree.store, userClaude: tree.userClaude, fs: spy(fs) }))
  assert.ok(!JSON.stringify(loaded).includes(MARK))
  assert.deepEqual([...touched].filter((path) => /mcp|hooks|other|pkg/.test(path) || path === '/owner/.claude/settings.local.json'), [])
  assert.deepEqual([...touched].filter((path) => path.endsWith('.json')).sort(), [
    '/owner/.claude/settings.json', '/work/app/.claude/settings.json', '/work/app/.claude/settings.local.json',
  ])
})

test('a settings file that links elsewhere, is world-writable or is binary is skipped and counted', async (t) => {
  const deny = JSON.stringify({ permissions: { deny: ['Bash'] } })
  const outside = makeProject(t, { files: { 'work/other/s.json': deny }, links: { 'work/app/.claude/settings.json': '../../other/s.json' } })
  assert.deepEqual([(await load(outside)).permissions.deny, (await load(outside)).warnings], [[], [{ code: 'settings-refused:project', count: 1 }]])

  const open = makeProject(t, { files: { 'work/app/.claude/settings.json': deny, 'work/app/.claude/settings.local.json': Buffer.from([0xff, 0, 0xff]) } })
  fs.chmodSync(`${open.project}/.claude/settings.json`, 0o666)
  assert.deepEqual((await load(open)).warnings, [{ code: 'settings-refused:project', count: 1 }, { code: 'settings-refused:local', count: 1 }])
})

test('refused user settings are told apart from absent ones, whatever the reason', async (t) => {
  const deny = JSON.stringify({ permissions: { deny: ['Bash'] } })
  const file = 'owner/.claude/settings.json'
  const refused = [{ code: 'settings-refused:user', count: 1 }]
  const run = async (options, prepare = () => {}) => {
    const tree = makeProject(t, options)
    prepare(`${tree.userClaude}/settings.json`)
    return (await load(tree)).warnings
  }
  assert.deepEqual(await run({}), [])
  assert.deepEqual(await run({ files: { [file]: deny } }), [])
  assert.deepEqual(await run({ files: { 'x/s.json': deny }, links: { [file]: '../../x/s.json' } }), refused)
  assert.deepEqual(await run({ files: { [file]: deny } }, (path) => fs.linkSync(path, `${path}.other`)), refused)
  assert.deepEqual(await run({ files: { [file]: deny } }, (path) => fs.chmodSync(path, 0o666)), refused)
  assert.deepEqual(await run({ files: { [file]: `${deny}${' '.repeat(256 * 1024)}` } }), refused)
  for (const text of ['{ // no', '[]', '{"permissions":[]}']) assert.deepEqual(await run({ files: { [file]: text } }), refused, text)
})
