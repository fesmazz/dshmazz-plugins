import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { ageLock, image, makeHome, openStore, pageInput, placeArtifact, rootOf, steppedFs, treeOf } from './helpers/store.js'
import { startWriter } from './helpers/spawn.js'

const DAMAGED = 'aaaaaaaaaaaaaaaa'
const NEWER = 'bbbbbbbbbbbbbbbb'

/** A store with one artifact of two versions, a damaged one and one of a newer format. */
async function makeTemplate(t) {
  const home = makeHome(t)
  const store = openStore(home)
  const { id } = await store.create(pageInput({ assets: [image('logo', 'old image')] }))
  await store.update({ id, baseVersion: 1, html: 'two', assets: [image('logo', 'new image')] })
  placeArtifact(home, DAMAGED, '{')
  placeArtifact(home, NEWER, '{"format": 2}')
  return { home, id }
}

/** The actions that write, and the state after them. */
const actions = (id) => ({
  create: { input: pageInput({ title: 'New', html: 'new page' }), isNew: true },
  update: { input: { id, baseVersion: 2, html: 'three' }, html: 'three' },
  title: { action: 'update', input: { id, baseVersion: 2, title: 'Changed' }, title: 'Changed' },
  restore: { input: { id, version: 1, baseVersion: 2 }, html: '<h1>one</h1>' },
  remove: { input: { id }, isDelete: true },
})

/** With an image where the action is `create`. JSON cannot carry bytes, so the other process gets none. */
const withImage = (action, input) => (action === 'create' ? { ...input, assets: [image('logo', 'x')] } : input)

function copyOf(t, template) {
  const home = makeHome(t)
  fs.cpSync(template, home, { recursive: true, verbatimSymlinks: true })
  // `cpSync` takes the modes of files but not always those of folders.
  for (const path of [home, ...fs.readdirSync(home, { recursive: true }).map((name) => join(home, name))]) if (fs.lstatSync(path).isDirectory()) fs.chmodSync(path, 0o700)
  return home
}

/** What must hold after a stop or a fault anywhere, and that the next write works and cleans up. */
async function assertSound(home, id, { title, html, isNew, isDelete }, where) {
  const kept = Object.fromEntries([DAMAGED, NEWER].map((name) => [name, treeOf(join(rootOf(home), name))]))
  const store = openStore(home)
  const { ok: isListed, rows } = await store.list()
  assert.ok(isListed, where)
  assert.deepEqual(rows.filter((row) => row.damaged).map((row) => row.id), [DAMAGED], where)
  const good = rows.filter((row) => row.version !== undefined)
  const isGone = !good.some((row) => row.id === id)
  assert.ok(!isGone || isDelete, where)
  if (!isGone) {
    assert.equal((await store.read({ id, version: 1 })).html, '<h1>one</h1>', where)
    assert.equal((await store.read({ id, version: 2 })).html, 'two', where)
    const { version, title: shown, html: latest } = await store.read({ id })
    assert.ok(version === 2 ? latest === 'two' : version === 3 && latest === html, where)
    assert.ok(shown === 'A page' || shown === title, where)
  }
  const others = good.filter((row) => row.id !== id)
  assert.ok(others.length === 0 || (isNew && others.length === 1), where)
  for (const row of others) assert.equal((await store.read({ id: row.id })).html, 'new page', where)

  ageLock(home)
  const next = await store.create(pageInput({ title: 'Next' }))
  assert.equal(next.ok, true, where)
  const names = fs.readdirSync(rootOf(home)).sort()
  assert.deepEqual(names, [...good.map((row) => row.id), DAMAGED, NEWER, next.id].sort(), where)
  if (!isGone) {
    const { versions } = (await store.meta({ id })).meta
    assert.deepEqual(fs.readdirSync(join(rootOf(home), id)).sort(), ['meta.json', 'v'], where)
    assert.deepEqual(fs.readdirSync(join(rootOf(home), id, 'v')).sort(), versions.map(({ n }) => String(n)), where)
    assert.equal((await store.update({ id, baseVersion: versions.length, html: 'after' })).version, versions.length + 1, where)
  }
  for (const [name, tree] of Object.entries(kept)) assert.deepEqual(treeOf(join(rootOf(home), name)), tree, where)
}

/** The steps that an action makes, by running it once. */
async function stepsOf(t, template, action, input) {
  const steps = []
  const store = openStore(copyOf(t, template), { backend: steppedFs(({ name, path, target }) => { steps.push([name, path, target]) }) })
  assert.equal((await store[action](input)).ok, true)
  return steps
}

test('the steps are those of ST-6: all is flushed before the rename that commits', async (t) => {
  const { home, id } = await makeTemplate(t)
  const { create, update } = actions(id)
  const short = (steps) => steps.map(([name, path]) => `${name} ${path.replace(/^.*\/dsh-artifacts\/?/, '').replace(/[0-9a-f]{16}$|[0-9a-f]{16}(?=\/)/, '*').replaceAll(id, '<id>')}`)
  assert.deepEqual(short(await stepsOf(t, home, 'create', withImage('create', create.input))), [
    'open lock', 'write lock', 'mkdir .new-*', 'mkdir .new-*/v', 'mkdir .new-*/v/1', 'open .new-*/v/1/index.html', 'write .new-*/v/1/index.html', 'sync .new-*/v/1/index.html',
    'mkdir .new-*/v/1/assets', 'open .new-*/v/1/assets/logo.png', 'write .new-*/v/1/assets/logo.png', 'sync .new-*/v/1/assets/logo.png', 'sync .new-*/v/1/assets',
    'sync .new-*/v/1', 'sync .new-*/v', 'open .new-*/meta.json', 'write .new-*/meta.json', 'sync .new-*/meta.json', 'sync .new-*', 'rename .new-*', 'sync ', 'unlink lock',
  ])
  const steps = short(await stepsOf(t, home, 'update', update.input))
  assert.deepEqual(steps.filter((step) => !step.includes('assets')), [
    'open lock', 'write lock', 'mkdir <id>/.new-*', 'open <id>/.new-*/index.html', 'write <id>/.new-*/index.html', 'sync <id>/.new-*/index.html', 'sync <id>/.new-*',
    'rename <id>/.new-*', 'sync <id>/v', 'open <id>/.meta-*', 'write <id>/.meta-*', 'sync <id>/.meta-*', 'rename <id>/.meta-*', 'sync <id>', 'unlink lock',
  ])
})

test('a disk error at any step leaves the old state or the new one', async (t) => {
  const { home: template, id } = await makeTemplate(t)
  for (const [name, { action = name, input, ...expected }] of Object.entries(actions(id))) {
    const steps = await stepsOf(t, template, action, withImage(action, input))
    const commit = steps.findLastIndex(([step]) => step === 'rename') + 1
    for (let at = 1; at <= steps.length; at++) {
      const where = `${name}, step ${at} (${steps[at - 1][0]})`
      const home = copyOf(t, template)
      const store = openStore(home, { backend: steppedFs(({ index }) => { if (index === at) throw Object.assign(new Error('no space'), { code: 'ENOSPC' }) }) })
      const { revision } = store.revision()
      const answer = await store[action](withImage(action, input))
      assert.deepEqual([answer.ok, answer.code], at <= commit ? [false, 'write-failed'] : [true, undefined], where)
      assert.equal(store.revision().revision, revision + (at <= commit ? 0 : 1), where)
      await assertSound(home, id, expected, where)
    }
  }
})

test('a process that is killed before any step leaves the old state or the new one', async (t) => {
  const { home: template, id } = await makeTemplate(t)
  const jobs = []
  for (const [name, { action = name, input, ...expected }] of Object.entries(actions(id))) {
    const steps = await stepsOf(t, template, action, input)
    for (let at = 1; at <= steps.length; at++) {
      jobs.push({ where: `${name}, killed at step ${at} (${steps[at - 1][0]})`, action, input, expected, stopAt: at })
      if (steps[at - 1][0] === 'write') jobs.push({ where: `${name}, killed in the middle of step ${at}`, action, input, expected, stopAt: at, stopHalf: true })
    }
  }
  assert.ok(jobs.length > 60)
  const worker = async () => {
    for (let job = jobs.pop(); job !== undefined; job = jobs.pop()) {
      const { where, action, input, expected, stopAt, stopHalf } = job
      const home = copyOf(t, template)
      const { signal } = await startWriter({ home, calls: [[action, input]], stopAt, stopHalf }).done
      assert.equal(signal, 'SIGKILL', where)
      await assertSound(home, id, expected, where)
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker))
})
