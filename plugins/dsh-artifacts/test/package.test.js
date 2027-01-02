import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const readText = (file) => readFileSync(join(ROOT, file), 'utf8')
const manifest = JSON.parse(readText('package.json'))

test('the package has no dependency and names its DSH versions', () => {
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'bundleDependencies']) assert.equal(manifest[field], undefined, field)
  assert.equal(manifest.name, '@fesmazz/dsh-artifacts')
  assert.equal(manifest.private, true)
  assert.equal(manifest.engines.dsh, '>=0.2.2-rc.5 <0.3.0-0 || >=0.4.0-rc.2 <0.5.0-0')
  for (const script of ['preinstall', 'install', 'postinstall', 'prepare']) assert.equal(manifest.scripts[script], undefined, script)
})

test('the bundle patch inserts this package', () => {
  assert.ok(existsSync(join(ROOT, manifest.dsh.bundle.patch)))
  assert.match(readText('cordis.patch.yml'), /^ {6}name: '@fesmazz\/dsh-artifacts'$/m)
})

test('every exported file ships', () => {
  assert.ok(existsSync(join(ROOT, manifest.exports['.'])))
  assert.ok(existsSync(join(ROOT, manifest.exports['./icon'])))
  assert.deepEqual(manifest.files, ['index.js', 'client.js', 'src/*.js', 'shelf/*', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'CHANGELOG.md'])
})

test('the texts exist in English and Portuguese with the same keys', () => {
  for (const language of ['en', 'pt']) {
    const { meta } = JSON.parse(readText(`locale/${language}.json`))
    assert.deepEqual(Object.keys(meta), ['title', 'description'])
    assert.ok(Object.values(meta).every((value) => typeof value === 'string' && value.length > 0))
  }
})
