import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { BROWSER_TOOLS, createGuard } from '../src/guard.js'

const P = 'mcp__playwright-mcp__'
const guard = (state = { state: 'on' }) => createGuard({ mode: 'test', state: () => state, folderOf: () => ({ header: '/t' }), checkFolder: () => ({ ok: true }) })

test('BT-19, BT-23: the browser tools are the 22 of the specification, and they pass while the part is on', () => {
  const rule = /\| BT-19 \|([^\n]*)/.exec(readFileSync(new URL('../../../docs/artifacts/specs/browser-testing.md', import.meta.url), 'utf8'))[1].split('All others')[0]
  const named = [...rule.matchAll(/`(?:browser)?(_[a-z_]+)`/g)].map(([, name]) => `${P}browser${name}`).filter((name) => !name.endsWith('__'))
  assert.deepEqual([...BROWSER_TOOLS].sort(), named.sort())
  assert.equal(BROWSER_TOOLS.length, 22)
  for (const name of BROWSER_TOOLS) assert.equal(guard()({ name, arguments: {} }), undefined, name)
})

test('BT-19: every other tool of the provider is denied', () => {
  for (const name of ['run_code_unsafe', 'run_code', 'drop', 'install', 'pdf_save', 'start_tracing', 'mouse_click_xy', 'storage_state', 'something_new', 'navigate ', 'Navigate', '']) assert.match(guard()({ name: `${P}browser_${name}`, arguments: {} }), /^browser-tool-denied: /, name)
  for (const name of ['browser_navigate', `x${P}browser_navigate`, `${P}navigate`, 'mcp__playwright__browser_navigate']) assert.match(guard()({ name, arguments: {} }), /^browser-tool-denied: /, name)
})

test('BT-21: a browser tool needs the part to be on, and the denial says why it is not', () => {
  const ask = (state) => guard(state)({ name: `${P}browser_evaluate`, arguments: { function: '() => 1' } })
  assert.match(ask({ state: 'checking' }), /^browser-not-ready: .*Try again/)
  assert.equal(ask({ state: 'refused', code: 'browser-busy', message: 'Another one.' }), 'browser-busy: Another one.')
  const without = createGuard({ mode: 'test', state: () => undefined, folderOf: () => ({ header: '/t' }), checkFolder: () => ({ ok: true }) })
  assert.match(without({ name: `${P}browser_evaluate`, arguments: {} }), /^browser-not-ready: /)
})
