import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readConfig } from '../src/config.js'
import { createStatus } from '../src/status.js'

const statusOf = (raw) => createStatus(readConfig(raw))
const LISTS = { 'browser.enabled': true, 'browser.allowedPorts': [5173], 'browser.allowedHosts': ['a.example'] }
const SHOWN = { allowedPorts: [5173], allowedHosts: [{ host: 'a.example', port: 443 }] }

test('with the switch off the browser part is off and has no facts, whatever part there is', () => {
  const status = statusOf({ 'browser.allowedPorts': [5173] })
  status.setBrowser({ state: () => ({ state: 'off' }), decisions: () => [] })
  assert.deepEqual(status.view(), { parts: { artifacts: 'on', browser: 'off', computer: 'off' }, browser: null, isSwitchedOn: true, warnings: [] })
})

test('each state of the browser part is asked at each view, with its code, version, lists and decisions', () => {
  const status = statusOf(LISTS)
  const decisions = [{ time: 't', decision: 'refused', host: 'b.example', port: 443, code: 'net-denied' }]
  let state
  status.setBrowser({ state: () => state, decisions: () => decisions })
  for (const [now, more] of [
    [{ state: 'checking' }, {}], [{ state: 'on', version: 'Chrome 1' }, { version: 'Chrome 1' }], [{ state: 'on' }, {}],
    [{ state: 'refused', code: 'browser-busy', message: 'x' }, { code: 'browser-busy', message: 'x' }],
  ]) {
    state = now
    const { parts, browser } = status.view()
    assert.deepEqual([parts.browser, browser], [now.state, { ...more, ...SHOWN, decisions }])
  }
})

test('a part that could not be made is refused, and the fault of one part is none of the other', () => {
  const status = statusOf({ ...LISTS, 'computer.enabled': true })
  const { parts, browser, warnings } = status.view()
  assert.deepEqual([parts, browser.code, browser.decisions], [{ artifacts: 'on', browser: 'refused', computer: 'off' }, 'browser-start-failed', []])
  assert.match(warnings.join(), /^computer\.enabled has no effect/)
  assert.equal(status.view({ ok: false, message: 'm' }).parts.artifacts, 'store-place-unsafe')
})
