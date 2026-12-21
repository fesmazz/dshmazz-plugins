import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { CONFIG_KEYS, normalizeConfig } from '../src/config.js'
import { parseConfigTable, CONFIG_TABLE_PATH, CONFIG_FIXTURE_PATH } from '../scripts/check-config-table.js'

/** A synthetic, hygiene-clean home (no personal path shape). */
const HOME = '/tmp/example'
const STORE_DIR = `${HOME}/.claude/projects`
const USER_CLAUDE_DIR = `${HOME}/.claude`

const fixture = JSON.parse(readFileSync(CONFIG_FIXTURE_PATH, 'utf8'))
const table = parseConfigTable(readFileSync(CONFIG_TABLE_PATH, 'utf8'))

function resolveHomeDefault(value) {
  return typeof value === 'string' && value.startsWith('<home>') ? HOME + value.slice('<home>'.length) : value
}

test('CONFIG_KEYS equals the fixture generated from the union table', () => {
  assert.deepEqual(CONFIG_KEYS, fixture)
})

test('the fixture equals the table in ui.md section 5', () => {
  assert.deepEqual(fixture, table)
})

test('an empty raw config yields every default, with no warning', () => {
  const { config, warnings } = normalizeConfig({}, { home: HOME })
  assert.deepEqual(warnings, [])
  assert.deepEqual(Object.keys(config).sort(), CONFIG_KEYS.map((e) => e.key).sort())
  for (const entry of CONFIG_KEYS) {
    assert.deepEqual(config[entry.key], resolveHomeDefault(entry.default), `default for ${entry.key}`)
  }
  assert.equal(config['store.dir'], STORE_DIR)
  assert.equal(config['instructions.userClaudeDir'], USER_CLAUDE_DIR)
  assert.equal(config['limits.lineCapBytes'], 4 * 1024 * 1024)
})

test('a non-object raw config still normalizes to defaults without throwing', () => {
  for (const raw of [null, undefined, 'x', 3, []]) {
    const { config } = normalizeConfig(raw, { home: HOME })
    assert.equal(config['store.dir'], STORE_DIR)
  }
})

test('the result is deeply frozen', () => {
  const { config } = normalizeConfig({}, { home: HOME })
  assert.ok(Object.isFrozen(config))
  assert.ok(Object.isFrozen(config['instructions.dshNames']))
  assert.throws(() => { config.extra = 1 })
  assert.throws(() => { config['instructions.dshNames'].push('x') })
})

test('unknown keys warn and are not added to the config', () => {
  const { config, warnings } = normalizeConfig({ 'unknown.key': 1, nested: { a: 2 } }, { home: HOME })
  assert.ok(warnings.some((w) => w === 'unknown key "unknown.key"'))
  assert.ok(warnings.some((w) => w === 'unknown key "nested"'))
  assert.equal(config['unknown.key'], undefined)
  assert.equal(config.nested, undefined)
})

test('removed keys warn with their new name', () => {
  const { warnings } = normalizeConfig({ storeDir: '/x', storeRoot: '/y', pathMap: [], 'import.noticeMaxBytes': 100 }, { home: HOME })
  const text = warnings.join('\n')
  assert.ok(text.includes('"storeDir"') && text.includes('store.dir'), text)
  assert.ok(text.includes('"storeRoot"') && text.includes('store.dir'), text)
  assert.ok(text.includes('"pathMap"') && text.includes('instructions.pathMap'), text)
  assert.ok(text.includes('"import.noticeMaxBytes"') && text.includes('import.seedNoticeMaxBytes'), text)
})

test('a removed key with no replacement warns about the removal', () => {
  const { warnings } = normalizeConfig({ createMissingCwd: true }, { home: HOME })
  assert.ok(warnings.some((w) => w.includes('createMissingCwd') && w.includes('never creates a directory')), warnings.join('; '))
})

test('wrong types fall back to the default with a warning', () => {
  const { config, warnings } = normalizeConfig({
    'reader.readSidecars': 'yes',
    'redact.mode': 'shout',
    'instructions.dshNames': 'AGENTS.md',
    'roots.allowedCwd': ['relative/not/absolute'],
    'import.titlePrefix': 'x'.repeat(17),
    'ui.command': 'Bad Name!',
    'hooks.stopGate.tools': 'write',
  }, { home: HOME })
  assert.equal(config['reader.readSidecars'], false)
  assert.equal(config['redact.mode'], 'mask')
  assert.deepEqual(config['instructions.dshNames'], ['AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md'])
  assert.deepEqual(config['roots.allowedCwd'], [])
  assert.equal(config['import.titlePrefix'], '')
  assert.equal(config['ui.command'], 'claude-sessions')
  assert.deepEqual(config['hooks.stopGate.tools'], ['write', 'edit'])
  assert.equal(warnings.length, 7)
})

test('out-of-range and non-integer numbers clamp to the default with a warning', () => {
  const { config, warnings } = normalizeConfig({
    'limits.lineCapBytes': -5,
    'limits.maxNodes': 3.5,
    'ui.listLimit': 1.5,
  }, { home: HOME })
  assert.equal(config['limits.lineCapBytes'], 4 * 1024 * 1024)
  assert.equal(config['limits.maxNodes'], 500000)
  assert.equal(config['ui.listLimit'], 20)
  assert.equal(warnings.length, 3)
})

test('a valid in-range value is kept without a warning', () => {
  const { config, warnings } = normalizeConfig({ 'limits.lineCapBytes': 100, 'ui.listLimit': 5 }, { home: HOME })
  assert.equal(config['limits.lineCapBytes'], 100)
  assert.equal(config['ui.listLimit'], 5)
  assert.deepEqual(warnings, [])
})

test('store.dir and the user Claude folder refuse "/" and the home directory', () => {
  const slash = normalizeConfig({ 'store.dir': '/', 'instructions.userClaudeDir': '/' }, { home: HOME })
  assert.equal(slash.config['store.dir'], STORE_DIR)
  assert.equal(slash.config['instructions.userClaudeDir'], USER_CLAUDE_DIR)
  assert.equal(slash.warnings.length, 2)

  const homeDir = normalizeConfig({ 'store.dir': HOME, 'instructions.userClaudeDir': `${HOME}/` }, { home: HOME })
  assert.equal(homeDir.config['store.dir'], STORE_DIR)
  assert.equal(homeDir.config['instructions.userClaudeDir'], USER_CLAUDE_DIR)
  assert.equal(homeDir.warnings.length, 2)
})

test('a ledger path inside the store is rejected through an injected realpath (AC-07)', () => {
  const identity = (p) => p
  const { config, warnings } = normalizeConfig(
    { 'ledger.path': `${STORE_DIR}/x/ledger.json` },
    { home: HOME, realpath: identity },
  )
  assert.ok(warnings.some((w) => w.startsWith('ledger-path-refused') && w.includes('store')), warnings.join('; '))
  assert.equal(config['ledger.enabled'], false)
  assert.equal(config['ledger.path'], '')
})

test('a ledger path inside the user Claude folder is rejected (AC-07)', () => {
  const identity = (p) => p
  const { config, warnings } = normalizeConfig(
    { 'ledger.path': `${USER_CLAUDE_DIR}/ledger.json` },
    { home: HOME, realpath: identity },
  )
  assert.ok(warnings.some((w) => w.startsWith('ledger-path-refused') && w.includes('user Claude folder')), warnings.join('; '))
  assert.equal(config['ledger.enabled'], false)
  assert.equal(config['ledger.path'], '')
})

test('a ledger path inside a repository is rejected through an injected check (AC-07)', () => {
  const identity = (p) => p
  const isInRepository = (dir) => dir === `${HOME}/work/app`
  const { config, warnings } = normalizeConfig(
    { 'ledger.path': `${HOME}/work/app/ledger.json` },
    { home: HOME, realpath: identity, isInRepository },
  )
  assert.ok(warnings.some((w) => w.startsWith('ledger-path-refused') && w.includes('repository')), warnings.join('; '))
  assert.equal(config['ledger.enabled'], false)
  assert.equal(config['ledger.path'], '')
})

test('a ledger path outside the store and user Claude folder is kept', () => {
  const identity = (p) => p
  const { config, warnings } = normalizeConfig(
    { 'ledger.path': `${HOME}/.local/share/claude-sessions/ledger.json` },
    { home: HOME, realpath: identity },
  )
  assert.ok(!warnings.some((w) => w.includes('ledger-path-refused')), warnings.join('; '))
  assert.equal(config['ledger.enabled'], true)
  assert.equal(config['ledger.path'], `${HOME}/.local/share/claude-sessions/ledger.json`)
})

test('the path keys refuse root and home in every lexical form, but allow a subdir (M2)', () => {
  for (const key of ['store.dir', 'instructions.userClaudeDir']) {
    for (const value of ['/', '//', '/./', '/../', `${HOME}`, `${HOME}/`, `${HOME}/.`, `${HOME}/x/..`]) {
      const { config, warnings } = normalizeConfig({ [key]: value }, { home: HOME })
      assert.notEqual(config[key], value, `${key}=${value} was kept`)
      assert.ok(warnings.some((w) => w.includes(key)), `${key}=${value} produced no warning`)
    }
    const kept = normalizeConfig({ [key]: `${HOME}/a-project` }, { home: HOME })
    assert.equal(kept.config[key], `${HOME}/a-project`)
    assert.equal(kept.warnings.length, 0)
  }
})
