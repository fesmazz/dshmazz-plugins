import { test } from 'node:test'
import assert from 'node:assert/strict'
import { check } from '../scripts/check-traceability.js'

// Fixture documents. Names go in one AC/INV row of the threat model and in
// the acceptance table of one or more specs, so each case is isolated.
function threat(names) {
  const cells = names.length ? names.map((n) => `\`${n}\``).join(', ') : ''
  return [
    '# Threat model',
    '',
    '## 8. Acceptance criteria and tests',
    '',
    '| Id | Criterion | Test file and hostile cases |',
    '|---|---|---|',
    `| AC-01 | criterion | ${cells} |`,
    '',
  ].join('\n')
}

function threatInv(name) {
  return [
    '# Threat model',
    '',
    '## 5. Invariants',
    '',
    '| Id | Invariant | Verified by | Negative control |',
    '|---|---|---|---|',
    `| INV-1 | invariant | \`${name}\` | none |`,
    '',
  ].join('\n')
}

function spec(file, names) {
  const rows = names.map((n) => `| 1 | criterion | \`${n}\` | Pending |`).join('\n')
  const text = [
    `# Spec ${file}`,
    '',
    '## Acceptance criteria and verification status',
    '',
    '| # | Criterion | Test | Status |',
    '|---|---|---|---|',
    rows,
    '',
  ].join('\n')
  return { file, text }
}

test('a requirement named in no spec acceptance table fails', () => {
  const result = check({
    threatModel: threat(['missing.test.js']),
    specs: [spec('a.md', [])],
  })
  assert.equal(result.ok, false)
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0], /missing\.test\.js/)
  assert.match(result.errors[0], /no spec acceptance table/)
})

test('a requirement named in two spec acceptance tables fails', () => {
  const result = check({
    threatModel: threat(['dup.test.js']),
    specs: [spec('a.md', ['dup.test.js']), spec('b.md', ['dup.test.js'])],
  })
  assert.equal(result.ok, false)
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0], /dup\.test\.js/)
  assert.match(result.errors[0], /2 spec acceptance tables/)
})

test('a requirement named in exactly one spec acceptance table passes', () => {
  const result = check({
    threatModel: threat(['ok.test.js']),
    specs: [spec('a.md', ['ok.test.js']), spec('b.md', ['other.test.js'])],
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.errors, [])
})

test('a name that is only a suffix of another does not count', () => {
  const result = check({
    threatModel: threat(['budget.test.js']),
    specs: [spec('a.md', ['links-tree-budget.test.js'])],
  })
  assert.equal(result.ok, false)
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0], /budget\.test\.js/)
  assert.match(result.errors[0], /no spec acceptance table/)
})

test('names are accepted with or without the test/ prefix', () => {
  const result = check({
    threatModel: threat(['foo.test.js']),
    specs: [spec('a.md', ['test/foo.test.js'])],
  })
  assert.equal(result.ok, true)
})

test('INV rows are read wherever they sit in the document', () => {
  const result = check({
    threatModel: threatInv('inv.test.js'),
    specs: [spec('a.md', ['inv.test.js'])],
  })
  assert.equal(result.ok, true)
})

test('--files fails when an acceptance-table name is missing under test/', () => {
  const result = check({
    threatModel: threat([]),
    specs: [spec('a.md', ['foo.test.js'])],
    filesMode: true,
    testRoot: '/test',
    exists: (p) => p.endsWith('bar.test.js'),
  })
  assert.equal(result.ok, false)
  assert.equal(result.missingFiles.length, 1)
  assert.match(result.missingFiles[0], /foo\.test\.js/)
  assert.match(result.missingFiles[0], /is missing/)
})

test('--files passes when every acceptance-table name exists', () => {
  const result = check({
    threatModel: threat([]),
    specs: [spec('a.md', ['foo.test.js'])],
    filesMode: true,
    testRoot: '/test',
    exists: (p) => p.endsWith('foo.test.js'),
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.missingFiles, [])
})
