import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { CONFIG_KEYS, normalizeConfig } from '../src/config.js'
import { copyOf } from '../src/copy.js'
import { readGates } from '../src/gates.js'
// The codes are registered when the modules that own them are loaded.
import '../index.js'

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')
const manifest = JSON.parse(read('../package.json'))
const guide = read('../../../docs/claude-sessions.md')

test('the package is named and typed as specified', () => {
  assert.equal(manifest.name, '@fesmazz/dsh-claude-sessions')
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.private, true)
  assert.equal(manifest.license, 'MIT')
})

test('the package declares no dependencies and no lifecycle scripts', () => {
  assert.equal(manifest.dependencies, undefined)
  assert.equal(manifest.devDependencies, undefined)
  for (const key of Object.keys(manifest.scripts ?? {})) {
    assert.equal(key, 'test', `unexpected script "${key}"`)
  }
  for (const key of ['preinstall', 'install', 'postinstall', 'prepare']) {
    assert.equal(manifest.scripts?.[key], undefined)
  }
})

test('the bundle patch and file allowlist are present', () => {
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  const files = manifest.files
  assert.ok(files.includes('index.js'))
  assert.ok(files.includes('src/*.js'))
  assert.ok(files.includes('cordis.patch.yml'))
  assert.ok(files.includes('locale/*.json'))
  assert.ok(files.includes('icon.svg'))
  assert.ok(files.includes('CHANGELOG.md'))
  assert.ok(manifest.engines?.dsh, 'a DSH range field (engines.dsh) is required (V9)')
})

test('the bundle patch inserts one row with the name of the package and no configuration', () => {
  assert.equal(read('../cordis.patch.yml'), `- insert:\n    - id: claude-sessions\n      name: '${manifest.name}'\n`)
})

test('the title and the description are there in English and Chinese, with the same keys', () => {
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
  for (const locale of ['en', 'zh']) {
    const { meta, ...rest } = JSON.parse(read(`../locale/${locale}.json`))
    assert.deepEqual(rest, {})
    assert.deepEqual(Object.keys(meta), ['title', 'description'])
    for (const text of Object.values(meta)) assert.ok(typeof text === 'string' && text.trim() !== '', locale)
  }
})

test('the icon is exported and is one self-contained SVG', () => {
  assert.equal(manifest.exports['./icon'], './icon.svg')
  const icon = read('../icon.svg')
  assert.match(icon, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]* viewBox="0 0 36 36"/)
  assert.ok(Buffer.byteLength(icon) < 256 * 1024)
  assert.doesNotMatch(icon, /<(?:script|style|image|foreignObject|animate|text|use)\b|\bon\w+=|href|url\((?!#)/i)
})

/** The values in the example are written as JSON, so that it can be read here without a YAML parser. */
function exampleConfig() {
  const [, block] = /```yaml\n([\s\S]*?)```/.exec(guide)
  const [head, body] = block.split('  config:\n')
  assert.equal(head, `- id: claude-sessions\n  name: '${manifest.name}'\n`)
  return Object.fromEntries(body.trimEnd().split('\n').map((line) => {
    const [, key, value] = /^ {4}([\w.]+): (.+)$/.exec(line)
    return [key, JSON.parse(value)]
  }))
}

test('the configuration example of the user guide is valid', () => {
  const example = exampleConfig()
  const { config, warnings } = normalizeConfig(example, { home: '/srv/person' })
  assert.deepEqual(warnings, [])
  for (const [key, value] of Object.entries(example)) assert.deepEqual(config[key], value, key)
  assert.deepEqual(readGates(config, example).gates.map(({ name, state }) => [name, state]), [['stopGate', 'on'], ['costJustification', 'off'], ['modelPolicy', 'off']])
})

test('the keys and the codes that the user guide names exist', () => {
  const known = new Set(CONFIG_KEYS.map(({ key }) => key))
  const spaces = new Set([...known].map((key) => key.split('.')[0]))
  const named = [...guide.matchAll(/`([a-z]+(?:\.[A-Za-z]+)+)`/g)].map(([, key]) => key).filter((key) => spaces.has(key.split('.')[0]) && key !== 'ledger.json')
  assert.ok(named.length > 10)
  assert.deepEqual(named.filter((key) => !known.has(key)), [])

  const rows = guide.slice(guide.indexOf('## Troubleshooting'), guide.indexOf('## Remove')).split('\n').filter((line) => line.startsWith('|'))
  const codes = rows.flatMap((row) => [...row.split('|')[1].matchAll(/`([a-z-]+)`/g)].map(([, code]) => code)).filter((code) => !code.startsWith('--'))
  assert.ok(codes.length > 10)
  assert.deepEqual(codes.filter((code) => copyOf(code) === undefined), [])
})
