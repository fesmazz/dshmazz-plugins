import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs, { mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mapCwd, mapCwdMany } from '../src/instructions.js'
import { isValidFolderKey, isValidId, mapFolderName } from '../src/paths.js'
import * as paths from '../src/paths.js'
import * as instructions from '../src/instructions.js'
import { createSeam } from '../src/store-fs.js'
import { makeProject } from './helpers/project.js'

// AC-26 and AC-27: a recorded path is untrusted, so it reaches no directory
// the owner did not allow, and nothing is ever created.

const inputFor = (tree, input) => ({
  allowedRoots: [tree.floor], userDir: tree.userClaude, storeRoot: tree.store, home: tree.home, ...input,
})
const codeOf = async (tree, input) => (await mapCwd(inputFor(tree, input), tree.seam)).code

test('the refused places are refused for every source, an explicit choice included (AC-26)', async (t) => {
  const tree = makeProject(t)
  mkdirSync(join(tree.userClaude, 'debug'))
  mkdirSync(join(tree.store, 'folder'))
  const places = ['/', '//', tree.root, tree.home, tree.userClaude, join(tree.userClaude, 'debug'), tree.store, join(tree.store, 'folder')]
  for (const place of places) {
    const allowedRoots = [tree.root]
    assert.equal(await codeOf(tree, { userChoice: place }), 'cwd-not-allowed', `choice ${place}`)
    assert.equal(await codeOf(tree, { recorded: place, allowedRoots }), 'cwd-not-allowed', `recorded ${place}`)
    assert.equal(await codeOf(tree, { fallbackCwd: place }), 'cwd-not-allowed', `fallback ${place}`)
    const pathMap = [{ from: '/Users/example/w', to: place }]
    assert.equal(await codeOf(tree, { recorded: '/Users/example/w', pathMap, allowedRoots }), 'cwd-not-allowed', `mapped ${place}`)
  }
})

test('a link to a refused place or out of the allowed root is refused by its real path', async (t) => {
  const tree = makeProject(t)
  mkdirSync(join(tree.root, 'other'))
  const links = { home: tree.home, claude: tree.userClaude, store: tree.store, top: '/', out: join(tree.root, 'other') }
  for (const [name, target] of Object.entries(links)) {
    symlinkSync(target, join(tree.floor, name))
    assert.equal(await codeOf(tree, { recorded: join(tree.floor, name) }), 'cwd-not-allowed', name)
  }
  for (const name of ['home', 'claude', 'store', 'top']) {
    assert.equal(await codeOf(tree, { userChoice: join(tree.floor, name) }), 'cwd-not-allowed', name)
  }
})

test('dot segments and NUL are refused before any lookup', async (t) => {
  const tree = makeProject(t)
  for (const path of [`${tree.project}/../../home`, `${tree.project}/..`, `${tree.project}/./pkg`, `${tree.project}\0`]) {
    assert.equal(await codeOf(tree, { userChoice: path }), 'cwd-not-allowed')
    assert.equal(await codeOf(tree, { recorded: path }), 'cwd-unmapped')
    assert.equal(await codeOf(tree, { relocated: path }), 'cwd-unmapped')
  }
  const pathMap = [{ from: '/Users/example/w', to: tree.project }]
  assert.equal(await codeOf(tree, { recorded: '/Users/example/w/../../etc', pathMap }), 'cwd-unmapped')
})

test('a missing directory gives cwd-missing and nothing is created (instrumented fs)', async (t) => {
  const tree = makeProject(t)
  const calls = new Set()
  const spy = (target) => new Proxy(target, {
    get(object, key) {
      if (typeof object[key] === 'function') calls.add(String(key))
      return key === 'promises' ? spy(object[key]) : object[key]
    },
  })
  const seam = createSeam({ store: tree.store, userClaude: tree.userClaude, fs: spy(fs) })
  const before = readdirSync(tree.root, { recursive: true }).sort()
  const missing = join(tree.floor, 'gone', 'app')
  for (const input of [
    { userChoice: missing }, { recorded: missing }, { fallbackCwd: missing },
    { recorded: '/Users/example/w/app', pathMap: [{ from: '/Users/example/w', to: join(tree.floor, 'gone') }] },
  ]) {
    assert.equal((await mapCwd(inputFor(tree, input), seam)).code, 'cwd-missing')
  }
  assert.deepEqual(readdirSync(tree.root, { recursive: true }).sort(), before)
  assert.deepEqual([...calls].filter((name) => !['realpath', 'stat', 'lstat'].includes(name)), [])
})

test('an existing directory outside the allowed roots needs an explicit choice', async (t) => {
  const tree = makeProject(t)
  const outside = join(tree.root, 'other')
  mkdirSync(outside)
  assert.equal(await codeOf(tree, { recorded: outside }), 'cwd-not-allowed')
  assert.equal(await codeOf(tree, { recorded: tree.project, allowedRoots: [] }), 'cwd-not-allowed')
  const chosen = await mapCwd(inputFor(tree, { recorded: tree.project, userChoice: outside }), tree.seam)
  assert.deepEqual(chosen.value, { cwdLocal: outside, how: 'user', from: null, projectRoot: outside, floor: outside })
  // A sibling whose name only starts like the root is outside it.
  mkdirSync(`${tree.floor}-2`)
  assert.equal(await codeOf(tree, { recorded: `${tree.floor}-2` }), 'cwd-not-allowed')
})

test('a refused choice is final: no recorded or fallback directory replaces it', async (t) => {
  const tree = makeProject(t)
  const others = { recorded: tree.project, fallbackCwd: tree.nested }
  assert.equal(await codeOf(tree, { ...others, userChoice: tree.home }), 'cwd-not-allowed')
  assert.equal(await codeOf(tree, { ...others, userChoice: join(tree.floor, 'gone') }), 'cwd-missing')
  assert.equal(await codeOf(tree, { ...others, userChoice: '' }), 'cwd-not-allowed')
})

test('a file is not a working directory', async (t) => {
  const tree = makeProject(t)
  writeFileSync(join(tree.floor, 'file'), 'x')
  assert.equal(await codeOf(tree, { userChoice: join(tree.floor, 'file') }), 'cwd-not-allowed')
})

test('a child outside the allowed roots fails alone and does not inherit the root of its parent', async (t) => {
  const tree = makeProject(t)
  const outside = join(tree.root, 'other')
  mkdirSync(outside)
  const shared = inputFor(tree, { allowedRoots: [] })
  const { value } = await mapCwdMany([
    { id: 'parent', recorded: outside, userChoice: outside }, { id: 'child', recorded: outside },
  ], shared, tree.seam)
  assert.deepEqual(value.map(({ result }) => result.code ?? result.value.how), ['user', 'cwd-not-allowed'])
})

test('folder keys are never turned back into a path; refs and ids are pattern-checked (AC-27)', () => {
  // Two directories share one key, so a key cannot name a directory.
  assert.equal(mapFolderName('/work/my-app'), mapFolderName('/work/my/app'))
  const exported = [...Object.keys(paths), ...Object.keys(instructions)]
  assert.deepEqual(exported.filter((name) => /folder/i.test(name)).sort(), ['isValidFolderKey', 'mapFolderName'])
  for (const key of ['..', '.', 'a/b', '/abs', 'a\0', '']) assert.equal(isValidFolderKey(key), false)
  for (const id of ['', '../x', 'local_x', 'A'.repeat(36)]) assert.equal(isValidId(id), false)
})

test('an id that is not in the store is refused by the seam', async (t) => {
  const tree = makeProject(t)
  mkdirSync(join(tree.store, 'folder'))
  const id = ['0'.repeat(8), '0'.repeat(4), '0'.repeat(4), '0'.repeat(4), '0'.repeat(12)].join('-')
  assert.equal((await tree.seam.open('store', ['folder', `${id}.jsonl`])).code, 'not-found')
})
