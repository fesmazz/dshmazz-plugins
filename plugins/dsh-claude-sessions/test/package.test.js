import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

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
  assert.ok(files.includes('CHANGELOG.md'))
  assert.ok(manifest.engines?.dsh, 'a DSH range field (engines.dsh) is required (V9)')
})
