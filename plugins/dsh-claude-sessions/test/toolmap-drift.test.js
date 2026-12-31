import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classify, mapCall } from '../src/toolmap.js'
import { DSH_SCHEMAS, listRows } from '../src/toolmap-table.js'

// Tool-mapping criterion 3: input keys drift between Claude Code versions, so
// every alias key of 3.2 must be accepted.

const SAMPLES = { string: 'value', number: 7, boolean: true, array: ['value'] }

for (const { name, row } of listRows().filter(({ row }) => row.disposition === 'map' && row.args.length > 0)) {
  test(`every alias key of ${name} is accepted`, () => {
    const properties = DSH_SCHEMAS[row.dsh].properties
    const base = Object.fromEntries(row.args.map(({ to, from }) => [from[0], SAMPLES[properties[to].type]]))
    for (const { to, from } of row.args) {
      for (const key of from) {
        const { [from[0]]: value, ...rest } = base
        const mapping = mapCall({ name, input: { ...rest, [key]: value } }, {})
        assert.equal(mapping.kind, 'call', `${key} for ${to}`)
        assert.deepEqual(mapping.arguments[to], value, `${key} for ${to}`)
      }
    }
  })
}

test('the first alias key that is present wins, and an empty string is present', () => {
  const edit = (input) => mapCall({ name: 'Edit', input: { file_path: 'a', old_string: 'x', ...input } }, {})
  const both = edit({ new_text: 'second', new_string: '' })
  assert.equal(both.arguments.new_string, '')
  assert.deepEqual(both.dropped, ['new_text'])
  assert.equal(edit({ new_string: undefined, newString: 'third' }).arguments.new_string, 'third')
})

test('numbers and booleans written as text are coerced', () => {
  const mapping = mapCall({ name: 'Bash', input: { command: 'ls', description: 'd', timeout_ms: '250', run_in_background: 'false' } }, {})
  assert.equal(mapping.arguments.timeoutMs, 250)
  assert.equal(mapping.arguments.run_in_background, false)
  assert.deepEqual(mapping.coerced, ['timeoutMs', 'run_in_background'])
})

test('DSH-native lowercase names use the same row and are marked as drift', () => {
  const inputs = {
    bash: { command: 'ls' }, read: { file_path: 'a' }, write: { file_path: 'a', content: 'x' },
    edit: { file_path: 'a', old_string: 'x', new_string: 'y' }, grep: { pattern: 'x' }, glob: { pattern: 'x' },
  }
  for (const [name, input] of Object.entries(inputs)) {
    const mapping = mapCall({ name, input }, {})
    assert.equal(mapping.dsh, name)
    assert.equal(mapping.drift, true)
  }
})

test('names of other harnesses are unknown, not an error', () => {
  for (const name of ['bash_placeholder', 'BASH', 'task', '']) {
    assert.equal(classify(name).disposition, 'unknown')
    assert.equal(mapCall({ name, input: {} }, {}).disposition, 'unknown')
  }
})
