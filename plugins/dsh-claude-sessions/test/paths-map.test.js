import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { locateProject, mapCwd, mapCwdMany } from '../src/instructions.js'
import { makeProject } from './helpers/project.js'

// instructions-and-settings.md section 2: the path map, the candidate order,
// the messages and the search for the project root.

function mapper(tree) {
  const base = { allowedRoots: [tree.floor], userDir: tree.userClaude, storeRoot: tree.store, home: tree.home }
  return (input) => mapCwd({ ...base, ...input }, tree.seam)
}

test('a recorded path maps by prefix at a segment boundary, with repeated slashes collapsed', async (t) => {
  const tree = makeProject(t)
  const map = mapper(tree)
  const pathMap = [{ from: '/Users/example/w/', to: tree.floor }]
  const mapped = await map({ recorded: '/Users/example/w//app', pathMap })
  assert.deepEqual(mapped.value, {
    cwdLocal: tree.project, how: 'map', from: '/Users/example/w/app', projectRoot: tree.project, floor: tree.floor,
  })
  assert.equal((await map({ recorded: '/Users/example/w', pathMap })).value.cwdLocal, tree.floor)
  // The prefix text matches, the segment does not.
  assert.equal((await map({ recorded: '/Users/example/w2/app', pathMap: [{ from: '/Users/example/w', to: tree.floor }] })).code, 'cwd-unmapped')
})

test('the longest matching prefix wins, whatever the order of the entries', async (t) => {
  const tree = makeProject(t)
  const map = mapper(tree)
  const entries = [{ from: '/Users/example/w', to: '/nowhere' }, { from: '/Users/example/w/code', to: tree.project }]
  for (const pathMap of [entries, [...entries].reverse()]) {
    assert.equal((await map({ recorded: '/Users/example/w/code/pkg', pathMap })).value.cwdLocal, tree.nested)
  }
})

test('map entries with dot segments, NUL or relative paths are ignored, and at most 16 are used', async (t) => {
  const tree = makeProject(t)
  const map = mapper(tree)
  const recorded = '/Users/example/w/app'
  const good = { from: '/Users/example/w', to: tree.floor }
  for (const bad of [
    { from: '/Users/example/w/..', to: tree.floor }, { from: '/Users/example/w', to: `${tree.floor}/../work` },
    { from: '/Users/example/w\0', to: tree.floor }, { from: 'Users/example', to: tree.floor }, null,
  ]) {
    assert.equal((await map({ recorded, pathMap: [bad] })).code, 'cwd-unmapped')
  }
  const filler = Array.from({ length: 15 }, (_, i) => ({ from: `/filler${i}`, to: tree.floor }))
  assert.equal((await map({ recorded, pathMap: [...filler, good] })).ok, true)
  assert.equal((await map({ recorded, pathMap: [...filler, filler[0], good] })).code, 'cwd-unmapped')
})

test('the candidate order is user choice, relocated, recorded, same path, fallback', async (t) => {
  const tree = makeProject(t)
  const map = mapper(tree)
  for (const name of ['one', 'two', 'spare']) mkdirSync(join(tree.floor, name))
  const input = {
    recorded: '/Users/example/w/one', relocated: '/Users/example/w/two',
    pathMap: [{ from: '/Users/example/w', to: tree.floor }], fallbackCwd: join(tree.floor, 'spare'),
  }
  const outcome = async (extra) => {
    const { how, cwdLocal } = (await map({ ...input, ...extra })).value
    return [how, cwdLocal]
  }
  assert.deepEqual(await outcome({ userChoice: tree.project }), ['user', tree.project])
  assert.deepEqual(await outcome({}), ['map', join(tree.floor, 'two')])
  assert.deepEqual(await outcome({ relocated: '/Users/example/w/gone' }), ['map', join(tree.floor, 'one')])
  assert.deepEqual(await outcome({ relocated: undefined, recorded: tree.nested }), ['same', tree.nested])
  assert.deepEqual(await outcome({ relocated: undefined, recorded: '/elsewhere' }), ['fallback', join(tree.floor, 'spare')])
})

test('the fallback directory is an allowed root by itself', async (t) => {
  const tree = makeProject(t)
  const mapped = await mapper(tree)({ recorded: '/elsewhere', allowedRoots: [], fallbackCwd: tree.nested })
  assert.deepEqual([mapped.value.how, mapped.value.floor, mapped.value.projectRoot], ['fallback', tree.nested, tree.nested])
})

test('a recorded path that is not absolute POSIX gives no candidate, but a user choice still works', async (t) => {
  const tree = makeProject(t)
  const map = mapper(tree)
  for (const recorded of ['C:\\work\\app', 'work/app', '', undefined, 7]) {
    assert.equal((await map({ recorded })).code, 'cwd-unmapped')
    assert.equal((await map({ recorded, userChoice: tree.project })).value.cwdLocal, tree.project)
  }
})

test('messages carry at most the last two segments, cleaned', async (t) => {
  const tree = makeProject(t)
  const map = mapper(tree)
  const missing = await map({ userChoice: join(tree.project, 'deep', 'gone\n<b>') })
  assert.equal(missing.code, 'cwd-missing')
  assert.match(missing.message, /"deep\/gone__b_"/)
  assert.ok(!missing.message.includes('work'))
  const refused = await map({ recorded: '/Users/example/w/private/app', pathMap: [{ from: '/Users/example/w', to: '/nowhere' }] })
  assert.equal(refused.code, 'cwd-not-allowed')
  assert.match(refused.message, /"private\/app"/)
  assert.ok(!refused.message.includes('nowhere'))
})

test('locateProject takes the nearest .git at or above the directory and never looks above the floor', async (t) => {
  const tree = makeProject(t)
  mkdirSync(join(tree.root, '.git'))
  assert.deepEqual((await locateProject(tree.nested, [tree.floor], tree.seam)).value, { projectRoot: tree.project, floor: tree.floor })
  // The longest root that contains the directory is the floor.
  assert.deepEqual((await locateProject(tree.nested, [tree.floor, tree.nested], tree.seam)).value, { projectRoot: tree.nested, floor: tree.nested })
  // Outside every root the directory is its own floor.
  assert.deepEqual((await locateProject(tree.nested, [], tree.seam)).value, { projectRoot: tree.nested, floor: tree.nested })

  const looked = []
  const candidate = { ...tree.seam.candidate, lstat: (path) => { looked.push(path); return tree.seam.candidate.lstat(path) } }
  mkdirSync(join(tree.floor, 'plain'))
  const plain = await locateProject(join(tree.floor, 'plain'), [tree.floor], { ...tree.seam, candidate })
  // Without a marker the directory itself is the project, never the allowed root.
  assert.deepEqual(plain.value, { projectRoot: join(tree.floor, 'plain'), floor: tree.floor })
  assert.deepEqual(looked, [join(tree.floor, 'plain', '.git'), join(tree.floor, '.git')])
})

test('the .git search stops after 40 levels', async (t) => {
  const tree = makeProject(t)
  const at = (levels) => join(tree.project, ...Array.from({ length: levels }, () => 'd'))
  mkdirSync(at(40), { recursive: true })
  assert.equal((await locateProject(at(39), [tree.floor], tree.seam)).value.projectRoot, tree.project)
  assert.equal((await locateProject(at(40), [tree.floor], tree.seam)).value.projectRoot, at(40))
})

test('mapCwdMany maps every member on its own', async (t) => {
  const tree = makeProject(t)
  const shared = { allowedRoots: [tree.floor], userDir: tree.userClaude, storeRoot: tree.store, home: tree.home }
  const { value } = await mapCwdMany([
    { id: 'a', recorded: tree.project }, { id: 'b', recorded: '/elsewhere' }, { id: 'c', recorded: '/elsewhere', userChoice: tree.nested },
  ], shared, tree.seam)
  assert.deepEqual(value.map(({ id, result }) => [id, result.ok ? result.value.cwdLocal : result.code]), [
    ['a', tree.project], ['b', 'cwd-unmapped'], ['c', tree.nested],
  ])
})
