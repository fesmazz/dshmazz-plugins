import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs, { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSeam } from '../src/store-fs.js'
import './helpers/umask.js'

// transcript-reader.md criterion 16 and the reader spec's seam-projects table:
// project roots are keyed by real path (idempotent), several roots coexist
// without reading each other's files, a root outside its floor (or one of the
// always-refused roots) is refused, and a dropped handle is re-registered.

async function readAll(seam, root, segments) {
  const opened = await seam.open(root, segments)
  if (!opened.ok) return opened
  const { fd, stat } = opened.value
  const buffer = Buffer.alloc(Math.max(1, stat.size))
  const read = await seam.read(fd, buffer, 0, buffer.length, 0)
  await seam.close(fd)
  if (!read.ok) return read
  return { ok: true, value: buffer.toString('utf8', 0, read.value.bytesRead) }
}

function makeSeam() {
  const root = mkdtempSync(join(tmpdir(), 'seam-proj-'))
  const store = join(root, 'store')
  const userClaude = join(root, 'userClaude')
  mkdirSync(store, { recursive: true })
  mkdirSync(userClaude, { recursive: true })
  return { root, store, userClaude, seam: createSeam({ store, userClaude }) }
}

test('registration is idempotent: one handle per real path', async () => {
  const { root, seam } = makeSeam()
  try {
    const project = join(root, 'proj')
    mkdirSync(project, { recursive: true })
    const first = await seam.registerProject({ projectRoot: project, floor: root })
    const second = await seam.registerProject({ projectRoot: project, floor: root })
    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    assert.equal(first.value, second.value) // the very same handle object
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a store or user Claude folder that does not exist contains nothing, until it exists', async () => {
  const { root, store, userClaude, seam } = makeSeam()
  try {
    rmSync(store, { recursive: true })
    rmSync(userClaude, { recursive: true })
    const project = join(root, 'proj')
    mkdirSync(project)
    assert.equal((await seam.registerProject({ projectRoot: project, floor: root })).ok, true)
    for (const dir of [store, userClaude]) {
      const inside = join(dir, 'x')
      mkdirSync(inside, { recursive: true })
      assert.equal((await seam.registerProject({ projectRoot: inside, floor: root })).code, 'denied', 'it exists now')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a fixed root that cannot be resolved for another reason refuses the project', async () => {
  const { root, store, userClaude } = makeSeam()
  try {
    const project = join(root, 'proj')
    mkdirSync(project)
    const realpath = async (path) => { if (path === store) throw Object.assign(new Error('x'), { code: 'EACCES' }); return fs.promises.realpath(path) }
    const seam = createSeam({ store, userClaude, fs: { ...fs, promises: { ...fs.promises, realpath } } })
    assert.equal((await seam.registerProject({ projectRoot: project, floor: root })).code, 'denied')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('two roots coexist in one process and neither handle reads the other', async () => {
  const { root, seam } = makeSeam()
  try {
    const projectA = join(root, 'a')
    const projectB = join(root, 'b')
    mkdirSync(projectA, { recursive: true })
    mkdirSync(projectB, { recursive: true })
    writeFileSync(join(projectA, 'CLAUDE.md'), '# from A\n')
    writeFileSync(join(projectB, 'CLAUDE.md'), '# from B\n')

    const handleA = await seam.registerProject({ projectRoot: projectA, floor: projectA })
    const handleB = await seam.registerProject({ projectRoot: projectB, floor: projectB })
    assert.equal(handleA.ok && handleB.ok, true)

    const readA = await readAll(seam, handleA.value, ['CLAUDE.md'])
    const readB = await readAll(seam, handleB.value, ['CLAUDE.md'])
    assert.equal(readA.value, '# from A\n')
    assert.equal(readB.value, '# from B\n')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a project root outside its floor is refused', async () => {
  const { root, seam } = makeSeam()
  try {
    const floor = join(root, 'floor')
    const outside = join(root, 'outside')
    mkdirSync(floor, { recursive: true })
    mkdirSync(outside, { recursive: true })
    const result = await seam.registerProject({ projectRoot: outside, floor })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'denied')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the filesystem root, the home directory, the store and the userClaude folder are refused', async () => {
  const { root, store, userClaude, seam } = makeSeam()
  const savedHome = process.env.HOME
  try {
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    process.env.HOME = home

    const refused = []
    for (const projectRoot of ['/', home, store, userClaude]) {
      const result = await seam.registerProject({ projectRoot, floor: projectRoot })
      if (!result.ok) refused.push(projectRoot)
    }
    assert.deepEqual(refused, ['/', home, store, userClaude])
  } finally {
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    rmSync(root, { recursive: true, force: true })
  }
})

test('ancestor roots are allowed only up to the floor', async () => {
  const { root, seam } = makeSeam()
  try {
    const floor = join(root, 'floor')
    const ancestor = join(floor, 'a')
    const aboveFloor = root // the parent of floor
    mkdirSync(ancestor, { recursive: true })

    const ancestorHandle = await seam.registerProject({ projectRoot: ancestor, floor })
    assert.equal(ancestorHandle.ok, true)

    const above = await seam.registerProject({ projectRoot: aboveFloor, floor })
    assert.equal(above.ok, false)
    assert.equal(above.code, 'denied')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a dropped handle is re-registered on next use', async () => {
  const { root, seam } = makeSeam()
  try {
    const floor = join(root, 'floor')
    mkdirSync(floor, { recursive: true })
    const projects = []
    for (let i = 0; i < 65; i++) {
      const dir = join(floor, `p${i}`)
      mkdirSync(dir, { recursive: true })
      projects.push(dir)
    }
    const first = await seam.registerProject({ projectRoot: projects[0], floor })
    assert.equal(first.ok, true)
    for (let i = 1; i < 65; i++) {
      assert.equal((await seam.registerProject({ projectRoot: projects[i], floor })).ok, true)
    }
    const again = await seam.registerProject({ projectRoot: projects[0], floor })
    assert.equal(again.ok, true)
    assert.notEqual(again.value, first.value) // evicted, then registered fresh
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
