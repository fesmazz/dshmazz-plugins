import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scanSource } from './helpers/static-scan.js'
import './helpers/umask.js'

// AC-33, T-44: nothing is installed with the plugin, nothing runs at its install and
// the package holds exactly the files that are meant to be in it.

const PLUGIN = fileURLToPath(new URL('..', import.meta.url))
const ALLOWED_FILES = ['index.js', 'src/*.js', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'CHANGELOG.md']
const DEPENDENCY_KEYS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies']
/** What the code may import beside its own files. */
const ALLOWED_BUILTINS = ['node:buffer', 'node:crypto', 'node:fs', 'node:os', 'node:path']

/** The complaints about a manifest; an empty list is good. */
function problemsOf(manifest) {
  const scripts = Object.keys(manifest.scripts ?? {})
  return [
    ...DEPENDENCY_KEYS.filter((key) => manifest[key] !== undefined),
    // `npm test` runs on request only; npm and pnpm run most other names by themselves.
    ...scripts.filter((name) => name !== 'test').map((name) => `script ${name}`),
    ...['bin', 'gypfile', 'man'].filter((key) => manifest[key] !== undefined),
  ]
}

const readManifest = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))

/** npm beside this Node, which needs no `env` and no PATH; else the `npm` of the PATH. */
function packedFiles(t, dir) {
  const cli = join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  const [command, first] = existsSync(cli) ? [process.execPath, [cli]] : ['npm', []]
  const cache = mkdtempSync(join(tmpdir(), 'claude-npm-'))
  t.after(() => rmSync(cache, { recursive: true, force: true }))
  const out = execFileSync(command, [...first, 'pack', '--dry-run', '--json', '--offline', '--ignore-scripts', '--cache', cache], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  return JSON.parse(out)[0].files.map(({ path }) => path).sort()
}

/** The files of the package by the allowlist. npm adds the manifest, a readme and a licence. */
function expectedFiles(dir) {
  const names = ALLOWED_FILES.flatMap((pattern) => {
    const [folder, ending] = pattern.split('/*')
    return ending === undefined ? [pattern] : readdirSync(join(dir, folder)).filter((name) => name.endsWith(ending)).map((name) => `${folder}/${name}`)
  })
  const added = readdirSync(dir).filter((name) => /^(package\.json|readme|licen[cs]e)/i.test(name))
  return [...new Set([...names, ...added])].sort()
}

const sources = () => ['index.js', ...readdirSync(join(PLUGIN, 'src')).map((name) => `src/${name}`)].map((file) => [file, readFileSync(join(PLUGIN, file), 'utf8')])
const withoutComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
const importsOf = (text) => [...withoutComments(text).matchAll(/^(?:import|export)\b(?:[^'"`=;]*?\bfrom)?\s*['"]([^'"]+)['"]/gm)].map((match) => match[1])

test('the manifest has no dependency, no script that runs by itself and the known file list', () => {
  const manifest = readManifest(PLUGIN)
  assert.deepEqual(problemsOf(manifest), [])
  assert.deepEqual(manifest.files, ALLOWED_FILES)
})

test('the packed files are those of the allowlist', (t) => {
  const packed = packedFiles(t, PLUGIN)
  assert.deepEqual(packed, expectedFiles(PLUGIN))
  for (const path of packed) assert.doesNotMatch(path, /^(test|scripts|docs)\/|\.test\.js$|(^|\/)\./)
  assert.ok(packed.includes('src/service.js'))
})

test('the code imports its own files and five modules of Node, and nothing of DSH', () => {
  const found = new Set()
  for (const [file, text] of sources()) {
    for (const name of importsOf(text)) {
      if (name.startsWith('.')) assert.ok(existsSync(join(PLUGIN, dirname(file), name)), `${file}: ${name}`)
      else found.add(name)
    }
    assert.deepEqual(scanSource(withoutComments(text)), { spawn: [], network: [] }, file)
  }
  assert.deepEqual([...found].sort(), ALLOWED_BUILTINS)
})

test('negative control: a dependency, an install script and a planted file are found', (t) => {
  for (const key of DEPENDENCY_KEYS) assert.deepEqual(problemsOf({ [key]: { left: '1' } }), [key])
  for (const name of ['preinstall', 'install', 'postinstall', 'prepare', 'prepack']) assert.deepEqual(problemsOf({ scripts: { test: 'x', [name]: 'x' } }), [`script ${name}`])
  for (const line of ["import x from 'left'", "import 'left'", "export * from 'left'", "import { a,\n b } from 'left'"]) assert.deepEqual(importsOf(line), ['left'])
  for (const line of ['await import(name)', 'require(name)', "fetch('x')"]) assert.notDeepEqual(scanSource(line), { spawn: [], network: [] }, line)

  const dir = mkdtempSync(join(tmpdir(), 'claude-pack-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'src'))
  mkdirSync(join(dir, 'locale'))
  for (const name of ['index.js', 'src/a.js', 'src/secret.txt', 'extra.js', 'cordis.patch.yml', 'CHANGELOG.md']) writeFileSync(join(dir, name), '')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'planted', version: '1.0.0', files: [...ALLOWED_FILES, 'extra.js', 'src/*'] }))
  assert.deepEqual(packedFiles(t, dir).filter((path) => !expectedFiles(dir).includes(path)), ['extra.js', 'src/secret.txt'])
})
