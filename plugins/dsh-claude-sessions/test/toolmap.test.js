import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { classify, displayName, dshToolFor, mapCall, MAX_LIST_ITEMS } from '../src/toolmap.js'
import { listRows } from '../src/toolmap-table.js'
import { getCode } from '../src/codes.js'

// Tool-mapping criteria 1 and 9: every tool of the observed inventory has a row,
// and every row has a golden call.

const CASES = JSON.parse(readFileSync(new URL('./fixtures/toolmap-calls.json', import.meta.url), 'utf8'))

/** The inventory of the verified facts, with the expected disposition. The
 * grouped entries (simulator, browser, artifacts) use a made-up member name. */
const INVENTORY = {
  Bash: 'map', Edit: 'map', SendMessage: 'map', Read: 'map', Write: 'map', Agent: 'map',
  mcp__ccd_turn__wrap_up: 'note', mcp__sim__ios_tap: 'unsupported', mcp__ccd_turn__update_plan: 'map',
  mcp__browser__computer: 'unsupported', WebFetch: 'map', Monitor: 'unsupported', ToolSearch: 'unsupported',
  mcp__host__artifact_create: 'unsupported', WebSearch: 'map', mcp__ccd_session_mgmt__send_message: 'map',
  SubagentHandback: 'note', ScheduleWakeup: 'note', TaskStop: 'map', Grep: 'map', Glob: 'map',
  AskUserQuestion: 'map', Skill: 'map', CronCreate: 'note', PushNotification: 'unsupported',
  bash: 'map', something_placeholder: 'unknown',
}

for (const { title, use, linked, expect } of CASES) {
  test(`golden call: ${title}`, () => {
    const ctx = { tsMs: null, config: {}, linked: linked === undefined ? null : new Map(Object.entries(linked)) }
    const { text, ...actual } = mapCall(use, ctx)
    assert.deepEqual(actual, expect)
    assert.equal(typeof text, expect.kind === 'note' ? 'string' : 'undefined')
    assert.deepEqual(mapCall(use, ctx), mapCall(use, ctx))
  })
}

test('every exact table row has a golden call', () => {
  const covered = new Set(CASES.map(({ use }) => use.name))
  assert.deepEqual(listRows().map(({ name }) => name).filter((name) => !covered.has(name)), [])
})

test('every tool of the observed inventory has its disposition', () => {
  for (const [name, disposition] of Object.entries(INVENTORY)) assert.equal(classify(name).disposition, disposition, name)
})

test('MCP families match in order, on whole words', () => {
  const families = {
    mcp__app__artifacts: 'artifacts',
    mcp__app__artifact_browser: 'artifacts',
    mcp__Chrome__navigate: 'browser-or-computer-use',
    'mcp__computer-use__click': 'browser-or-computer-use',
    mcp__x__iOSControl: 'ios-simulator',
    'mcp__00000000-0000-4000-8000-000000000001__search': 'connector',
    mcp__app__terminalWrite: 'terminal',
    mcp__app__anything: 'other-mcp',
    mcp__: 'other-mcp',
  }
  for (const [name, family] of Object.entries(families)) assert.equal(classify(name).family, family, name)
  assert.equal(classify('artifact').disposition, 'unknown') // families need the mcp__ prefix
})

test('dshToolFor is a pure table lookup', () => {
  assert.equal(dshToolFor('Bash'), 'bash')
  assert.equal(dshToolFor('MultiEdit'), 'edit') // so that a deny rule on it is kept
  assert.equal(dshToolFor('Task'), 'subagent')
  for (const name of ['NotebookEdit', 'Monitor', 'mcp__a__b', 'nope', undefined]) assert.equal(dshToolFor(name), null)
})

test('displayName shows only safe names', () => {
  assert.equal(displayName('mcp__a__b', 3), 'mcp__a__b')
  assert.equal(displayName('a b', 3), 'unknown tool #3')
  assert.equal(displayName(undefined, undefined), 'unknown tool #1')
})

test('a target that the agent cannot see becomes a tool-disabled note', () => {
  const use = { name: 'Bash', input: { command: 'ls' } }
  assert.equal(mapCall(use, { available: new Set(['read']) }).family, 'tool-disabled')
  assert.equal(mapCall(use, { available: new Set(['bash']) }).kind, 'call')
  assert.equal(mapCall(use, { available: null }).kind, 'call')
})

test('arguments that cannot be made valid become a note', () => {
  const bad = [
    { name: 'Read', input: {} },
    { name: 'Read', input: { file_path: 5 } },
    { name: 'Write', input: { file_path: 'a', content: null } },
    { name: 'AskUserQuestion', input: { questions: [{ header: 'no question' }] } },
    { name: 'AskUserQuestion', input: { questions: [{ question: 'x', options: [5] }] } },
    { name: 'TodoWrite', input: { todos: [{ status: 'pending' }] } },
    { name: 'mcp__ccd_turn__update_plan', input: { items: 'text' } },
    { name: 'mcp__ccd_session_mgmt__list_events', input: { limit: 5 } },
  ]
  for (const use of bad) {
    const mapping = mapCall(use, {})
    assert.equal(mapping.family, 'unmappable-arguments', JSON.stringify(use))
    assert.equal(mapping.disposition, 'note')
  }
})

test('an optional argument of the wrong type is left out and recorded', () => {
  const mapping = mapCall({ name: 'Read', input: { file_path: 'a', limit: 'many' } }, {})
  assert.deepEqual(mapping.arguments, { file_path: 'a' })
  assert.deepEqual(mapping.dropped, ['limit'])
})

test('strings are capped at argBytes on a code-point boundary', () => {
  const at = (content, argBytes) => mapCall({ name: 'Write', input: { file_path: 'a', content } }, { config: { argBytes } }).arguments.content
  assert.equal(at('abcd', 4), 'abcd')
  assert.equal(at('abcde', 4), 'abcd…[truncated 1 bytes]')
  assert.equal(at('abc\u00e9', 4), 'abc…[truncated 2 bytes]')
  assert.equal(at('x'.repeat(4097)), `${'x'.repeat(4096)}…[truncated 1 bytes]`)
  assert.equal(at('abcd', Number.MAX_SAFE_INTEGER), 'abcd')
})

test('a list is rebuilt up to its cap and is a note above it', () => {
  const plan = (length) => mapCall({ name: 'TodoWrite', input: { todos: Array.from({ length }, () => ({ content: 'x', status: 'pending' })) } }, {})
  assert.equal(plan(MAX_LIST_ITEMS).kind, 'call')
  assert.equal(plan(MAX_LIST_ITEMS + 1).family, 'unmappable-arguments')
})

test('the warning codes of the tool map are registered', () => {
  assert.equal(getCode('toolmap-args-invalid')?.kind, 'warning')
  assert.equal(getCode('toolmap-status-coerced')?.kind, 'warning')
})

test('every question gets its own id', () => {
  const idsOf = (ids) => {
    const questions = ids.map((id) => ({ question: 'x', ...(id === null ? {} : { id }) }))
    const mapping = mapCall({ name: 'AskUserQuestion', input: { questions } }, {})
    return [mapping.arguments.questions.map((question) => question.id), mapping.coerced]
  }
  assert.deepEqual(idsOf(['a', 'a', 'a']), [['a', 'q2', 'q3'], ['id']])
  assert.deepEqual(idsOf([null, 'q1']), [['q2', 'q1'], []])
  assert.deepEqual(idsOf([null, 'q1', null]), [['q2', 'q1', 'q3'], []])
  assert.deepEqual(idsOf(['b', null]), [['b', 'q2'], []])
})
