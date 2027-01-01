import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CREDENTIAL_NAMES, isCredentialName, isValidFolderKey, isValidId, isValidName, isUserClaudeAllowed,
} from '../src/paths.js'
import { createSeam } from '../src/store-fs.js'
import './helpers/umask.js'

// The pure part of the read-seam allowlist (reader spec 1 and criterion 2):
// the user Claude folder by exact relative name, credential-name patterns and
// segment validators. WP-10 extends this file with the seam-instrumented cases.

const uuid = () => `${'a'.repeat(8)}-${'b'.repeat(4)}-${'c'.repeat(4)}-${'d'.repeat(4)}-${'e'.repeat(12)}`

test('the user Claude folder allowlist accepts only the exact relative names', () => {
  assert.equal(isUserClaudeAllowed(['CLAUDE.md']), true)
  assert.equal(isUserClaudeAllowed(['settings.json']), true)
  assert.equal(isUserClaudeAllowed(['rules', 'a.md']), true)
  assert.equal(isUserClaudeAllowed(['agents', 'a.md']), true)
  assert.equal(isUserClaudeAllowed(['skills', 'my-skill', 'SKILL.md']), true)
})

test('everything else in the user Claude folder is refused', () => {
  assert.equal(isUserClaudeAllowed(['debug', 'x.txt']), false)
  assert.equal(isUserClaudeAllowed(['plans', 'x.md']), false)
  assert.equal(isUserClaudeAllowed(['plugins', 'x.md']), false)
  assert.equal(isUserClaudeAllowed(['projects', 'x.jsonl']), false)
  assert.equal(isUserClaudeAllowed(['notes.md']), false) // unlisted top-level file
  assert.equal(isUserClaudeAllowed(['CLAUDE.md', 'x.md']), false) // nested, wrong shape
  assert.equal(isUserClaudeAllowed(['skills', 'a', 'other.md']), false) // not SKILL.md
  assert.equal(isUserClaudeAllowed(['skills', 'a', 'SKILL.md', 'extra']), false)
  assert.equal(isUserClaudeAllowed([]), false)
  assert.equal(isUserClaudeAllowed('CLAUDE.md'), false) // not an array
})

test('a credential-named segment is refused even inside an allowlisted shape', () => {
  assert.equal(isUserClaudeAllowed(['agents', 'token.md']), false)
  assert.equal(isUserClaudeAllowed(['skills', 'secret', 'SKILL.md']), false)
  assert.equal(isUserClaudeAllowed(['rules', 'id_rsa.md']), false)
  assert.equal(isUserClaudeAllowed(['apikey.md']), false)
})

test('a top-level .md is allowed only for a project-file import', () => {
  assert.equal(isUserClaudeAllowed(['notes.md']), false)
  assert.equal(isUserClaudeAllowed(['notes.md'], { topLevelMd: true }), true)
  assert.equal(isUserClaudeAllowed(['notes.txt'], { topLevelMd: true }), false)
})

test('isCredentialName matches case-insensitively as a substring', () => {
  for (const name of ['token-service', 'id_rsa', 'id_ed25519', '.env', 'APIKEY', '.key', 'my.secret', '.credentials.json']) {
    assert.equal(isCredentialName(name), true, `expected credential name ${name}`)
  }
  for (const name of ['notes.md', 'CLAUDE.md', 'settings.json', 'rules', 'agents']) {
    assert.equal(isCredentialName(name), false, `expected non-credential ${name}`)
  }
  assert.equal(isCredentialName(42), false)
  assert.equal(CREDENTIAL_NAMES.length, 11)
})

test('segment validators reject traversal, absolute and malformed shapes', () => {
  assert.equal(isValidFolderKey('token-service'), true)
  assert.equal(isValidFolderKey('.'), false)
  assert.equal(isValidFolderKey('..'), false)
  assert.equal(isValidFolderKey('../x'), false)
  assert.equal(isValidFolderKey('/abs'), false)
  assert.equal(isValidFolderKey('a/b'), false)
  assert.equal(isValidFolderKey('a\\b'), false)
  assert.equal(isValidFolderKey(''), false)
  assert.equal(isValidFolderKey('x'.repeat(256)), false)

  assert.equal(isValidId(uuid()), true)
  assert.equal(isValidId(uuid().toUpperCase()), false)
  assert.equal(isValidId('not-a-uuid'), false)
  assert.equal(isValidId(''), false)

  assert.equal(isValidName('a'), true)
  assert.equal(isValidName('a.txt'), true)
  assert.equal(isValidName('a_b-c.d'), true)
  assert.equal(isValidName('../x'), false)
  assert.equal(isValidName('a/b'), false)
  assert.equal(isValidName(''), false)
  assert.equal(isValidName('x'.repeat(129)), false)
})

// ---------------------------------------------------------------------------
// The read seam (WP-10 extension): transcript-reader.md criterion 2 and AC-05.
// ---------------------------------------------------------------------------

function makeSeamStore({ toolResults = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'seam-allow-'))
  const store = join(root, 'store')
  const folder = join(store, 'token-service')
  const userClaude = join(root, 'userClaude')
  mkdirSync(join(folder, uuid(), 'tool-results'), { recursive: true })
  mkdirSync(join(userClaude, 'rules'), { recursive: true })
  mkdirSync(join(userClaude, 'agents'), { recursive: true })
  mkdirSync(join(userClaude, 'skills', 'my-skill'), { recursive: true })
  for (const dir of ['debug', 'plans', 'plugins', 'projects']) mkdirSync(join(userClaude, dir), { recursive: true })
  writeFileSync(join(folder, `${uuid()}.jsonl`), '{"type":"summary"}\n')
  writeFileSync(join(userClaude, 'CLAUDE.md'), '# c\n')
  writeFileSync(join(userClaude, 'settings.json'), '{}')
  writeFileSync(join(userClaude, 'rules', 'a.md'), '# r\n')
  writeFileSync(join(userClaude, 'agents', 'a.md'), '# a\n')
  writeFileSync(join(userClaude, 'skills', 'my-skill', 'SKILL.md'), '# s\n')
  writeFileSync(join(userClaude, 'notes.md'), '# n\n')
  writeFileSync(join(userClaude, 'debug', 'x.txt'), 'x')
  writeFileSync(join(userClaude, 'plans', 'x.md'), 'x')
  writeFileSync(join(userClaude, 'plugins', 'x.md'), 'x')
  writeFileSync(join(userClaude, 'projects', 'x.jsonl'), 'x')
  return { root, store, folder, userClaude, seam: createSeam({ store, userClaude, toolResults }) }
}

test('the seam reads the user Claude folder by exact relative name only', async () => {
  const { root, userClaude, seam } = makeSeamStore()
  try {
    for (const segments of [['CLAUDE.md'], ['settings.json'], ['rules', 'a.md'], ['agents', 'a.md'], ['skills', 'my-skill', 'SKILL.md']]) {
      const result = await seam.open('userClaude', segments)
      assert.equal(result.ok, true, `expected ${segments.join('/')} to be allowed`)
    }
    for (const segments of [['debug', 'x.txt'], ['plans', 'x.md'], ['plugins', 'x.md'], ['projects', 'x.jsonl'], ['notes.md'], ['settings.local.json']]) {
      const result = await seam.open('userClaude', segments)
      assert.equal(result.ok, false, `expected ${segments.join('/')} to be refused`)
      assert.equal(result.code, 'denied')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a store folder key such as token-service is accepted; wrong id forms are refused', async () => {
  const { root, folder, seam } = makeSeamStore()
  try {
    const listed = await seam.readdir('store', ['token-service'])
    assert.equal(listed.ok, true)
    assert.ok(listed.value.some((name) => name.endsWith('.jsonl')))

    assert.equal((await seam.open('store', ['token-service', `${uuid()}.jsonl`])).ok, true)
    assert.equal((await seam.open('store', ['token-service', 'not-a-uuid.jsonl'])).code, 'denied')
    const upperId = `${'A'.repeat(8)}-${'B'.repeat(4)}-${'C'.repeat(4)}-${'D'.repeat(4)}-${'E'.repeat(12)}`
    assert.equal((await seam.open('store', ['token-service', `${upperId}.jsonl`])).code, 'denied')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('traversal, absolute, encoded, NUL and backslash segments are refused', async () => {
  const { root, seam } = makeSeamStore()
  try {
    for (const segments of [['..', 'x'], ['/abs'], ['a\\b'], ['a\0b'], ['..'], ['.']]) {
      const result = await seam.open('store', segments)
      assert.equal(result.ok, false, `expected ${JSON.stringify(segments)} to be refused`)
      assert.ok(['bad-ref', 'denied'].includes(result.code), `unexpected code ${result.code}`)
    }
    assert.equal((await seam.open('store', ['a%2e%2e'])).code, 'denied') // encoded traversal is not a folder key
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('credential-named segments are refused on the userClaude and project roots', async () => {
  const { root, store, folder, userClaude, seam } = makeSeamStore({ toolResults: true })
  try {
    assert.equal((await seam.open('userClaude', ['agents', 'token.md'])).code, 'denied')
    assert.equal((await seam.open('store', ['token-service', uuid(), 'tool-results', 'token.txt'])).code, 'denied')

    const project = join(root, 'proj')
    mkdirSync(join(project, '.claude'), { recursive: true })
    writeFileSync(join(project, '.claude', 'settings.json'), '{}')
    writeFileSync(join(project, '.claude', 'settings.local.json'), '{}')
    const handle = await seam.registerProject({ projectRoot: project, floor: root })
    assert.equal(handle.ok, true)
    assert.equal((await seam.open(handle.value, ['token.md'])).code, 'denied')
    // The settings exception applies only on userClaude and project.
    assert.equal((await seam.open(handle.value, ['.claude', 'settings.json'])).ok, true)
    assert.equal((await seam.open(handle.value, ['.claude', 'settings.local.json'])).ok, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a symlink pointing out of a root is refused', async () => {
  const root = mkdtempSync(join(tmpdir(), 'seam-allow-sym-'))
  const store = join(root, 'store')
  const folder = join(store, 'f')
  const userClaude = join(root, 'userClaude')
  mkdirSync(folder, { recursive: true })
  mkdirSync(userClaude, { recursive: true })
  const outside = join(root, 'secret.txt')
  writeFileSync(outside, 'secret')
  symlinkSync(outside, join(folder, `${uuid()}.jsonl`))
  symlinkSync(outside, join(userClaude, 'CLAUDE.md'))
  try {
    const seam = createSeam({ store, userClaude })
    assert.equal((await seam.open('store', ['f', `${uuid()}.jsonl`])).code, 'denied')
    assert.equal((await seam.open('userClaude', ['CLAUDE.md'])).code, 'denied')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the candidate handle is stat- and realpath-only: no open, read or readdir', async () => {
  const { root, seam } = makeSeamStore()
  try {
    const candidate = seam.candidate
    assert.equal(candidate.open, undefined)
    assert.equal(candidate.read, undefined)
    assert.equal(candidate.readdir, undefined)
    assert.equal((await candidate.realpath(root)).ok, true)
    assert.equal((await candidate.stat(root)).value.isDirectory(), true)
    assert.equal((await candidate.lstat(join(root, 'missing'))).code, 'not-found')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('tool-results sidecars are untouched while toolResults is false (instrumented)', async () => {
  const { root, folder, seam } = makeSeamStore({ toolResults: false })
  try {
    const sidecar = join(folder, uuid(), 'tool-results')
    mkdirSync(sidecar, { recursive: true })
    writeFileSync(join(sidecar, 'note.txt'), 'hi')

    // toolResults is false, so the sidecar shape is refused before any open.
    assert.equal((await seam.open('store', ['token-service', uuid(), 'tool-results', 'note.txt'])).code, 'denied')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

const LISTED = ['rules', 'agents', 'skills']

/** A seam store with a registered project that holds the listed folders. */
async function makeListingTree() {
  const tree = makeSeamStore()
  const project = join(tree.root, 'work', 'proj')
  for (const name of [...LISTED, 'commands', 'hooks']) mkdirSync(join(project, '.claude', name), { recursive: true })
  for (const name of LISTED) mkdirSync(join(project, name))
  mkdirSync(join(project, 'folder.md'))
  writeFileSync(join(project, '.claude', 'rules', 'b.md'), 'text')
  writeFileSync(join(project, '.claude', 'rules', 'token.txt'), 'text')
  const handle = await tree.seam.registerProject({ projectRoot: project, floor: join(tree.root, 'work') })
  return { ...tree, project, handle: handle.value }
}

test('readdir lists rules, agents and skills of both Claude folders, names only', async () => {
  const { root, seam, handle } = await makeListingTree()
  try {
    for (const name of LISTED) {
      assert.equal((await seam.readdir('userClaude', [name])).ok, true, name)
      assert.equal((await seam.readdir(handle, ['.claude', name])).ok, true, name)
    }
    assert.deepEqual((await seam.readdir('userClaude', ['skills'])).value, ['my-skill'])
    assert.deepEqual((await seam.readdir(handle, ['.claude', 'rules'])).value.sort(), ['b.md', 'token.txt'])
    // A name that was listed is still not a name that may be opened.
    assert.equal((await seam.open(handle, ['.claude', 'rules', 'token.txt'])).code, 'denied')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('readdir refuses every other directory of the Claude folders and the project', async () => {
  const { root, seam, handle } = await makeListingTree()
  try {
    for (const segments of [[], ['debug'], ['plans'], ['plugins'], ['projects'], ['Rules'], ['skills', 'my-skill'], ['rules', 'sub'], ['CLAUDE.md']]) {
      assert.equal((await seam.readdir('userClaude', segments)).code, 'denied', `userClaude ${segments.join('/')}`)
    }
    for (const segments of [[], ['.claude'], ['.claude', 'commands'], ['.claude', 'hooks'], ['.claude', 'skills', 'x'], ['rules'], ['agents'], ['skills'], ['folder.md'], ['.git']]) {
      assert.equal((await seam.readdir(handle, segments)).code, 'denied', `project ${segments.join('/')}`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a top-level .md of the user Claude folder opens only with the explicit opt-in', async () => {
  const { root, seam, userClaude, handle } = await makeListingTree()
  try {
    writeFileSync(join(userClaude, 'my-token.md'), 'x')
    writeFileSync(join(userClaude, 'notes.txt'), 'x')
    const optIn = { topLevelMd: true }
    assert.equal((await seam.open('userClaude', ['notes.md'], optIn)).ok, true)
    for (const options of [undefined, {}, { topLevelMd: false }, { topLevelMd: 'yes' }]) {
      assert.equal((await seam.open('userClaude', ['notes.md'], options)).code, 'denied')
    }
    for (const segments of [['my-token.md'], ['notes.txt'], ['plans', 'x.md'], ['plugins', 'x.md'], ['debug', 'x.txt'], ['projects', 'x.jsonl'], ['settings.local.json']]) {
      assert.equal((await seam.open('userClaude', segments, optIn)).code, 'denied', segments.join('/'))
    }
    // The opt-in belongs to `open` alone and to that root alone.
    assert.equal((await seam.stat('userClaude', ['notes.md'], optIn)).code, 'denied')
    assert.equal((await seam.realpath('userClaude', ['notes.md'], optIn)).code, 'denied')
    assert.equal((await seam.open(handle, ['.hidden', 'x.md'], optIn)).code, 'denied')
    assert.equal((await seam.open('store', ['token-service', 'notes.md'], optIn)).code, 'denied')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
