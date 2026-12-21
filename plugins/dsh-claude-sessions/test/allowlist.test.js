import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CREDENTIAL_NAMES, isCredentialName, isValidFolderKey, isValidId, isValidName, isUserClaudeAllowed,
} from '../src/paths.js'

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
