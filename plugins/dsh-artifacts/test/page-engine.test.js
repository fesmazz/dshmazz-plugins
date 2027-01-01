import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CASES } from '../../../docs/artifacts/evidence/frame-proof/probe.mjs'
import { ENGINES, engineOf, isPassedProof, pageAccess } from '../src/page.js'

const APPLE = 'AppleWebKit/605.1.15 (KHTML, like Gecko)'
const BLINK = 'AppleWebKit/537.36 (KHTML, like Gecko)'
const AGENTS = [
  ['Chrome on Windows', `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${BLINK} Chrome/141.0.0.0 Safari/537.36`, 'chromium', 141],
  ['Edge', `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${BLINK} Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0`, 'chromium', 140],
  ['Chrome on a Mac', `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${BLINK} Chrome/141.0.0.0 Safari/537.36`, 'chromium', 141],
  ['Chrome on Android', `Mozilla/5.0 (Linux; Android 10; K) ${BLINK} Chrome/141.0.0.0 Mobile Safari/537.36`, 'chromium', 141],
  ['Chromium without a window', `Mozilla/5.0 (X11; Linux x86_64) ${BLINK} HeadlessChrome/141.0.0.0 Safari/537.36`, 'chromium', 141],
  ['Firefox on Linux', 'Mozilla/5.0 (X11; Linux x86_64; rv:143.0) Gecko/20100101 Firefox/143.0', 'gecko', 143],
  ['Firefox on a Mac', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:143.0) Gecko/20100101 Firefox/143.0', 'gecko', 143],
  ['Firefox on Android', 'Mozilla/5.0 (Android 15; Mobile; rv:143.0) Gecko/143.0 Firefox/143.0', 'gecko', 143],
  ['Safari on a Mac', `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${APPLE} Version/18.6 Safari/605.1.15`, 'webkit', 18],
  ['Safari on an iPhone', `Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) ${APPLE} Version/26.0 Mobile/15E148 Safari/604.1`, 'webkit', 26],
  ['Chrome on an iPhone', `Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) ${APPLE} CriOS/141.0.7390.41 Mobile/15E148 Safari/604.1`, 'webkit', 18],
  ['Firefox on an iPhone', `Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) ${APPLE} FxiOS/143.0 Mobile/15E148 Safari/605.1.15`, 'webkit', 18],
  ['Edge on an iPad that calls itself a Mac', `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${APPLE} Version/18.0 EdgiOS/140.0.0.0 Safari/605.1.15`, 'webkit', 18],
  ['the old Edge', `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${BLINK} Chrome/70.0.3538.102 Safari/537.36 Edge/18.19041`, 'unknown', 0],
  ['the old Android browser', 'Mozilla/5.0 (Linux; U; Android 4.0.3) AppleWebKit/534.30 (KHTML, like Gecko) Version/4.0 Mobile Safari/534.30', 'unknown', 0],
  ['a browser on Linux with WebKit', `Mozilla/5.0 (X11; Linux x86_64) ${APPLE} Version/18.0 Safari/605.1.15`, 'unknown', 0],
  ['a program', 'curl/8.5.0', 'unknown', 0],
  ['nothing', null, 'unknown', 0],
  ['an empty text', '', 'unknown', 0],
]
const [CHROME, , , , , FIREFOX] = AGENTS.map(([, agent]) => agent)

const closed = Object.fromEntries(Object.keys(CASES).map((way) => [way, 'closed']))
const proof = (extra = {}, results = {}) => ({ engine: 'chromium', version: 140, date: '2027-01-01', results: { ...closed, ...results }, ...extra })

for (const [what, agent, engine, version] of AGENTS) {
  test(`EN-2: ${what}`, () => assert.deepEqual(engineOf(agent), { engine, version }))
}

test('EN-1: the list is empty, so no browser shows a page', () => {
  assert.deepEqual(ENGINES, [])
  assert.ok(Object.isFrozen(ENGINES))
  for (const [what, agent, engine] of AGENTS) assert.deepEqual(pageAccess(agent), { engine, pageAllowed: false, openWays: [] }, what)
})

test('EN-5: a way that has to be closed and is not refuses the entry', () => {
  const mayBeOpen = ['prefetch', 'preconnect', 'dns-prefetch', 'webrtc', 'webrtc-child-frame']
  assert.ok(isPassedProof(proof()))
  for (const way of Object.keys(CASES)) {
    for (const result of ['OPEN', 'no proof: page did not run', 'not run', 'not measured', undefined]) {
      const entry = proof({}, { [way]: result })
      assert.equal(isPassedProof(entry), mayBeOpen.includes(way), `${way}: ${result}`)
      assert.equal(pageAccess(CHROME, [entry]).pageAllowed, mayBeOpen.includes(way), `${way}: ${result}`)
    }
    const { [way]: left, ...others } = closed
    assert.equal(isPassedProof(proof({ results: others })), mayBeOpen.includes(way), `${way} left out (${left})`)
  }
  for (const wrong of [null, 'chromium', {}, proof({ engine: 'unknown' }), proof({ version: 0 }), proof({ version: '140' }), proof({ date: 'today' }), proof({ results: undefined })]) assert.equal(isPassedProof(wrong), false)
})

test('EN-1: an entry holds for its engine from its version on', () => {
  const allows = (agent, entry) => pageAccess(agent, [entry]).pageAllowed
  assert.equal(allows(CHROME, proof({ version: 141 })), true)
  assert.equal(allows(CHROME, proof({ version: 142 })), false)
  assert.equal(allows(FIREFOX, proof()), false)
  assert.equal(allows('curl/8.5.0', proof()), false)
})

test('EN-5: the ways that stay open are named, and "not measured" is one of them', () => {
  const ways = (...entries) => pageAccess(CHROME, entries).openWays
  assert.deepEqual(ways(proof()), [])
  assert.deepEqual(ways(proof({}, { prefetch: 'OPEN', 'dns-prefetch': 'not measured', webrtc: 'OPEN', 'webrtc-child-frame': 'OPEN' })), ['prefetch', 'dns-prefetch', 'webrtc'])
  assert.deepEqual(ways(proof({}, { 'webrtc-child-frame': 'OPEN' })), ['webrtc'])
  // The newest proof that covers the version counts.
  assert.deepEqual(ways(proof({ version: 130 }, { webrtc: 'OPEN' }), proof({ version: 140 }), proof({ version: 150 }, { prefetch: 'OPEN' })), [])
})
