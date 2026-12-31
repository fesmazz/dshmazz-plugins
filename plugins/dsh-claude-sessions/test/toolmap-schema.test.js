import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mapCall } from '../src/toolmap.js'
import { DSH_SCHEMAS, PLUGIN_TOOLS, listRows } from '../src/toolmap-table.js'
import { census, formatCensus, publicName, publicToolName, MAX_OPEN_CALLS } from '../scripts/tool-key-census.js'
import './helpers/umask.js'

// Tool-mapping 3.8 (criteria 2 and 4): the table's schema copy and every golden
// call against the DSH schema fixture. The fixture header says where the schemas
// come from; until it is a live capture these tests prove the published source only.

const read = (file) => JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), 'utf8'))
const FIXTURE = read('dsh-tools.live.json')
const LIVE = new Map(FIXTURE.tools.map(({ name, parameters }) => [name, parameters]))
const CASES = read('toolmap-calls.json')
const DSH_ROWS = listRows().filter(({ row }) => row.disposition === 'map' && !PLUGIN_TOOLS.includes(row.dsh))

/** Differences between a table schema and the DSH one, as readable paths. */
function schemaDrift(ours, live, path) {
  if (live === undefined) return [`${path}: not in DSH`]
  const found = []
  if (ours.type !== undefined && ours.type !== live.type) found.push(`${path}: type ${live.type}`)
  if (JSON.stringify(ours.enum) !== JSON.stringify(live.enum)) found.push(`${path}: enum`)
  if (JSON.stringify([...(ours.required ?? [])].sort()) !== JSON.stringify([...(live.required ?? [])].sort())) found.push(`${path}: required`)
  for (const [key, spec] of Object.entries(ours.properties ?? {})) found.push(...schemaDrift(spec, live.properties?.[key], `${path}.${key}`))
  if (ours.items !== undefined) found.push(...schemaDrift(ours.items, live.items, `${path}[]`))
  return found
}

/** A small validator. Undeclared keys are errors at every level: DSH leaves the
 * root open, but history must not show a key the tool does not know. */
function violations(value, schema, path = '$') {
  const type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value
  if (type !== schema.type) return [`${path}: ${type} is not ${schema.type}`]
  if (schema.enum !== undefined && !schema.enum.includes(value)) return [`${path}: not in the enum`]
  if (type === 'array') return value.flatMap((item, i) => violations(item, schema.items, `${path}[${i}]`))
  if (type !== 'object') return []
  return [
    ...(schema.required ?? []).filter((key) => !Object.hasOwn(value, key)).map((key) => `${path}.${key}: missing`),
    ...Object.entries(value).flatMap(([key, item]) => (Object.hasOwn(schema.properties, key) ? violations(item, schema.properties[key], `${path}.${key}`) : [`${path}.${key}: undeclared`])),
  ]
}

test('the fixture says that it is not a live capture yet', () => {
  assert.equal(FIXTURE.source.liveCapture, false)
  assert.match(FIXTURE.source.origin, /published source .* 0\.2\.2-rc\.5/)
})

test('(a) every target tool of the table exists in DSH or is this plugin\'s own', () => {
  const targets = new Set(listRows().map(({ row }) => row.dsh).filter((dsh) => dsh !== null))
  assert.deepEqual([...targets].filter((dsh) => !LIVE.has(dsh) && !PLUGIN_TOOLS.includes(dsh)), [])
  for (const dsh of targets) assert.ok(Object.hasOwn(DSH_SCHEMAS, dsh), dsh)
  // The tools that hints name must exist too.
  for (const { row } of listRows()) for (const [, name] of (row.hint ?? '').matchAll(/`([a-z]+_[a-z]+)`/g)) assert.ok(LIVE.has(name), name)
})

test('(b) the schema copy of the table agrees with DSH', () => {
  for (const [name, schema] of Object.entries(DSH_SCHEMAS)) {
    if (!PLUGIN_TOOLS.includes(name)) assert.deepEqual(schemaDrift({ type: 'object', ...schema }, LIVE.get(name), name), [])
  }
})

test('(b) every alias row names a DSH parameter and produces the required ones', () => {
  const derived = { subagent: ['description'] } // taken from the prompt when absent
  for (const { name, row } of DSH_ROWS.filter(({ row }) => row.args.length > 0)) {
    const { properties, required } = LIVE.get(row.dsh)
    const produced = row.args.map(({ to }) => to)
    for (const to of produced) assert.ok(Object.hasOwn(properties, to), `${name}: ${to}`)
    for (const to of required) assert.ok(produced.includes(to) || derived[row.dsh]?.includes(to), `${name}: ${to}`)
  }
})

for (const { title, use, linked } of CASES) {
  const mapping = mapCall(use, { linked: new Map(Object.entries(linked ?? {})) })
  if (mapping.kind !== 'call') continue
  test(`(c) the mapped call validates: ${title}`, () => {
    const schema = LIVE.get(mapping.dsh) ?? { type: 'object', ...DSH_SCHEMAS[mapping.dsh] }
    assert.deepEqual(violations(mapping.arguments, schema), [])
  })
}

test('the schema checks have negative controls', () => {
  const ours = { type: 'object', required: ['a'], properties: { a: { type: 'string' }, b: { type: 'array', items: { type: 'number' } } } }
  const live = (change) => ({ ...structuredClone(ours), ...change })
  assert.deepEqual(schemaDrift(ours, live({}), 't'), [])
  assert.deepEqual(schemaDrift(ours, undefined, 't'), ['t: not in DSH'])
  assert.deepEqual(schemaDrift(ours, live({ required: ['a', 'c'] }), 't'), ['t: required'])
  assert.deepEqual(schemaDrift(ours, live({ properties: { a: { type: 'number' } } }), 't'), ['t.a: type number', 't.b: not in DSH'])
  assert.deepEqual(violations({ a: 'x', b: [1] }, ours), [])
  assert.deepEqual(violations({ b: ['x'], c: 1 }, ours), ['$.a: missing', '$.b[0]: string is not number', '$.c: undeclared'])
})

// The key census (8.2) runs here on synthetic stores only.

function withStore(files, run) {
  const store = mkdtempSync(join(tmpdir(), 'census-'))
  mkdirSync(join(store, 'project'))
  files.forEach((text, i) => writeFileSync(join(store, 'project', `00000000-0000-4000-8000-00000000000${i}.jsonl`), text, { mode: 0o600 }))
  return run(store).finally(() => rmSync(store, { recursive: true, force: true }))
}

const callLine = (id, name, input) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } })
const resultLine = (id, content) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } })

test('the census prints key names and part types with counts, and nothing else', async () => {
  const uuid = ['0'.repeat(8), '0000', '4000', '8000', 'a'.repeat(12)].join('-')
  const lines = [
    callLine('c1', 'Bash', { command: 'SECRET-VALUE', timeout: 1 }),
    resultLine('c1', 'SECRET-RESULT'),
    callLine('c2', 'Bash', { command: 'x', 'SECRET KEY': 1, deadbeef01: 1 }),
    resultLine('c2', [{ type: 'text', text: 'SECRET-TEXT' }, { type: 'image' }]),
    callLine('c3', `mcp__${uuid}__search`, 'SECRET-INPUT'),
    resultLine('c9'),
    'not json',
    JSON.stringify({ type: 'user', message: { content: 'SECRET-PROMPT' } }),
  ]
  await withStore([`${lines.join('\n')}\n`, `${lines[0]}\n{"torn`], async (store) => {
    const report = formatCensus(await census(store))
    assert.equal(report, [
      'transcripts 2, skipped files 0, skipped lines 1',
      '<no call>: calls 0',
      '  input keys: (none)',
      '  result parts: <none> 1',
      'Bash: calls 3',
      '  input keys: <id> 1, <unsafe name> 1, command 3, timeout 2',
      '  result parts: image 1, string 1, text 1',
      'mcp__<server>__<tool>: calls 1',
      '  input keys: <not an object> 1',
      '  result parts: (none)',
    ].join('\n'))
    assert.ok(!report.includes('SECRET') && !report.includes(uuid) && !report.includes(store))
  })
})

test('the census joins lines across chunks and skips a line over the cap', async () => {
  const long = callLine('c1', 'Write', { content: 'x'.repeat(2.5 * 1024 * 1024) })
  const tooLong = callLine('c2', 'Edit', { old_string: 'x'.repeat(4 * 1024 * 1024) })
  await withStore([`${long}\n${tooLong}\n${callLine('c3', 'Read', { path: 'a' })}\n`], async (store) => {
    const { tools, skippedLines } = await census(store)
    assert.deepEqual([...tools.keys()], ['Write', 'Read'])
    assert.equal(skippedLines, 1)
  })
})

test('the census fails without printing the path', async () => {
  await assert.rejects(census('/nonexistent-store'), (error) => !error.message.includes('nonexistent') && /cannot read the store/.test(error.message))
})

test('the census keeps words that only look a little like hex', () => {
  assert.equal(publicName('feedbacked'), 'feedbacked')
  assert.equal(publicName(`local_${'0a1b2c3d'}`), '<id>')
  assert.equal(publicName('a/b'), '<unsafe name>')
})

test('the census keeps ordinary parameter names', () => {
  const names = ['file_path', 'run_in_background', 'todos', 'multiSelect', 'dangerouslyDisableSandbox', 'output_mode', 'activeForm', 'session_id', 'msg_type', 'message',
    '-i', '-A', 'id', 'q', 'isURL', 'before_uuid', 'timeout_ms', 'base64', 'line2', 'text', 'tool_reference', 'local_path', 'TodoWrite', 'something_placeholder', '_meta']
  for (const name of names) assert.equal(publicName(name), name)
})

test('the census hides keys that look like ids or values', () => {
  const values = [
    `toolu_${'01A09q90'.repeat(3)}`, 'toolu_abcdefghij', `msg_${'01XFDUDY'.repeat(3)}`, 'local_abc123', 'local_abcdef', ['sk', 'ant', 'api03', 'AbCdEfGh'.repeat(4)].join('-'),
    ['sk', 'ant', 'abcdefgh'].join('-'), ['ghp', 'abcdefgh'].join('_'), '192.168.1.10', 'joao.silva', 'example.com', 'host:name', '20260101', 'v1234', 'user42', 'aBcDeFgH', 'AKIAABCDEFGHIJKLMNOP',
    ['0'.repeat(8), '0000', '4000', '8000', 'a'.repeat(12)].join('-'), 'x'.repeat(60), 'one-two-three-four-five-six-seven', '__', '-',
  ]
  for (const value of values) assert.equal(publicName(value), '<id>', value)
})

test('the census names no MCP server, except the tools of our own table', () => {
  for (const name of ['mcp__acme-billing__refund', 'mcp__acme__a__b', 'mcp__', 'MCP__acme__x']) assert.equal(publicToolName(name), 'mcp__<server>__<tool>')
  for (const name of ['Bash', 'mcp__ccd_turn__update_plan', 'NewTool']) assert.equal(publicToolName(name), name)
  assert.equal(publicToolName('toolu_01A09q90'), '<id>')
  assert.equal(publicToolName(undefined), '<unsafe name>')
})

test('MCP tools are counted together', async () => {
  const lines = [callLine('c1', 'mcp__acme__refund', { amount: 1 }), callLine('c2', 'mcp__other__list', { amount: 1, limit: 2 }), resultLine('c2', 'x')]
  await withStore([`${lines.join('\n')}\n`], async (store) => {
    assert.equal(formatCensus(await census(store)).split('\n').slice(1).join('|'), 'mcp__<server>__<tool>: calls 2|  input keys: amount 2, limit 1|  result parts: string 1')
  })
})

test('the census remembers MAX_OPEN_CALLS open calls and counts the results of the rest apart', async () => {
  const perLine = 10_000
  const lines = []
  for (let from = 0; from <= MAX_OPEN_CALLS; from += perLine) {
    const content = Array.from({ length: Math.min(perLine, MAX_OPEN_CALLS + 1 - from) }, (_, i) => ({ type: 'tool_use', id: `c${from + i}`, name: 'Bash', input: {} }))
    lines.push(JSON.stringify({ type: 'assistant', message: { content } }))
  }
  // The last call inside the bound keeps its tool; the one after it does not.
  lines.push(resultLine(`c${MAX_OPEN_CALLS - 1}`, 'x'), resultLine(`c${MAX_OPEN_CALLS}`, 'x'))
  await withStore([`${lines.join('\n')}\n`], async (store) => {
    const { tools } = await census(store)
    assert.equal(tools.get('Bash').calls, MAX_OPEN_CALLS + 1)
    assert.deepEqual([tools.get('Bash').results.get('string'), tools.get('<no call>').results.get('string')], [1, 1])
  })
})
