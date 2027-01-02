import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'
import { CODES } from '../src/codes.js'
import { readConfig } from '../src/config.js'
import { ENGINES } from '../src/page.js'
import { createStatus } from '../src/status.js'

// WP-61: the user guide and the sheet of the live check against the code.

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), 'utf8')
const GUIDE = read('../../../docs/artifacts.md')
const SHEET = read('../../../docs/artifacts/live-check.md')
const SETUP = read('../setup/tests-profile.patch.yml')
const PACKAGE = JSON.parse(read('../package.json'))

const sectionOf = (title) => GUIDE.split(/^## /m).find((part) => part.startsWith(`${title}\n`))
const rowsOf = (title) => [...sectionOf(title).matchAll(/^\|(.*)\|$/gm)].map(([, row]) => row.split('|').map((cell) => cell.trim())).slice(2)
const plain = (text) => text.replaceAll('`', '')

test('every setting stands in the guide with its default and its range', () => {
  const rows = new Map(rowsOf('Settings').map(([key, ...cells]) => [plain(key), cells]))
  const { config } = readConfig({})
  assert.deepEqual([...rows.keys()], Object.keys(config))
  for (const [key, value] of Object.entries(config)) {
    const [fallback, allowed, purpose] = rows.get(key)
    assert.equal(plain(fallback), value === '' || value.length === 0 ? 'empty' : String(value), key)
    assert.ok(purpose.length > 0, key)
    // The warning about a wrong value holds the range.
    const [, from, to] = /from (\d+) to (\d+)/.exec(readConfig({ [key]: typeof value === 'object' ? ['x'] : {} }).warnings[0]) ?? []
    if (from !== undefined) assert.ok(allowed.endsWith(`${from} to ${to}`), `${key}: ${from} to ${to}`)
    if (typeof value === 'object') assert.ok(allowed.includes(readConfig({ [key]: 'x' }).warnings[0].match(/at most \d+/)[0]), key)
  }
})

test('the settings of the example are taken as they stand', () => {
  const lines = [.../^- id: artifacts\n {2}config:\n((?: {4}.*\n)+)/m.exec(sectionOf('Settings'))[1].matchAll(/^ {4}(\S+): (\d+)$/gm)]
  const given = Object.fromEntries(lines.map(([, key, value]) => [key, Number(value)]))
  const { config, warnings } = readConfig(given)
  assert.deepEqual(warnings, [])
  assert.ok(lines.length > 1)
  for (const [key, value] of Object.entries(given)) assert.equal(config[key], value)
})

test('every error code stands in the guide once, with something to do', () => {
  const rows = rowsOf('Error codes')
  const codes = rows.flatMap(([cell]) => [...cell.matchAll(/`([^`]+)`/g)].map(([, code]) => code))
  assert.deepEqual(codes.toSorted(), CODES.toSorted())
  for (const [cell, advice] of rows) assert.ok(advice.length > 10, cell)
})

test('T19: the provider rows go before the plugin, in the guide and in the sheet', () => {
  for (const [name, text] of [['guide', sectionOf('Undo and remove')], ['sheet', SHEET.split('## 9. ')[1]]]) {
    const rows = text.indexOf("sed -i '/^- insert:$/")
    const plugin = text.indexOf('dsh plugin --profile tests remove @fesmazz/dsh-artifacts')
    assert.ok(rows > 0 && plugin > rows, name)
  }
  assert.match(sectionOf('Undo and remove'), /\*\*the provider rows first, then the plugin\.\*\*/)
})

test('the command that takes the provider rows out does that to the shipped file, and nothing else', () => {
  const command = "sed -i '/^- insert:$/,/^# allowedPorts/{/^# allowedPorts/!d}'"
  for (const text of [GUIDE, SHEET]) assert.ok(text.includes(command))
  // What sed does with it.
  const left = SETUP.replace(/^- insert:$[^]*?(?=^# allowedPorts)/m, '')
  assert.ok(!/^[^#]*(?:playwright|browser-use|browser-provider)/m.test(left))
  assert.ok(left.includes('- id: artifacts\n') && left.includes('- { id: preset-chat, disabled: true }'))
})

test('the set-up in the guide and in the sheet is the one of the shipped file', () => {
  const commands = ['dsh tests --from-default-profile web --dump-config > /dev/null', 'mkdir -m 700 ~/dsh-tests', 'cd ~/dsh-tests && dsh tests --no-open --port 3081']
  const copy = /^# +(cp .*)$/m.exec(SETUP)[1]
  for (const command of commands) for (const text of [GUIDE, SHEET, SETUP]) assert.ok(text.includes(command), command)
  assert.ok(GUIDE.includes(copy))
  const [lastRow] = /^- id: artifacts\n.*$/m.exec(SETUP)
  assert.ok(GUIDE.replaceAll('\n   ', '\n').includes(lastRow))
  for (const name of new Set(SETUP.match(/@deepseek-ai\/dsh-(?:browser-use|experimental-[a-z-]+)/g))) for (const text of [GUIDE, SHEET]) {
    assert.ok(text.includes(`"${name}@$V"`) && new RegExp(`plugin --profile tests remove .*${name}`).test(text), name)
  }
})

test('the guide says what is hidden, and what the computer part is, as long as that is so', () => {
  const claims = [/\*\*Status: in development, not released\. Pages are hidden for now\.\*\*/, /The page itself stays hidden in\nevery browser until a safety test has passed/]
  for (const claim of claims) assert.equal(claim.test(GUIDE), ENGINES.length === 0, 'an engine was listed: the guide and the tab must name what it shows and what stays open')
  assert.match(GUIDE, /The switch `computer\.enabled` has no effect/)
  assert.match(createStatus(readConfig({ 'computer.enabled': true })).view().warnings.join(), /computer\.enabled has no effect/)
  assert.match(SHEET, /\*\*not done yet\*\*/)
})

test('the ways out of a page are the ones of the frame proof, and none is left out', () => {
  const rows = rowsOf('Ways out of a page that stay open')
  const proof = read('../../../docs/artifacts/evidence/frame-proof.md')
  for (const browser of ['Chrome 158', 'Firefox 161']) assert.ok(proof.includes(browser) && rows.some(([where]) => where.startsWith(browser)), browser)
  const ways = ['prefetch', 'preconnect', 'dns-prefetch', 'WebRTC']
  const [chrome, firefox, safari, file] = rows
  const has = (cell, way) => new RegExp(`(?<![\\w-])${way}`).test(plain(cell))
  for (const way of ways) for (const [, closed, open] of [chrome, firefox]) assert.ok(has(closed, way) !== has(open, way), way)
  assert.deepEqual(ways.filter((way) => has(firefox[2], way)), ['preconnect', 'dns-prefetch', 'WebRTC'])
  assert.equal(safari[2], 'all of them')
  assert.match(file[2], /count all others as open too/)
})

test('the ways that the browser tests could not prove are named', async () => {
  const { ACCEPTED_WAYS } = await import('../live/verdict.mjs')
  const words = { preconnect: '`preconnect`', 'lookup-dns-prefetch': '`dns-prefetch`', 'rules-prefetch': 'speculation rules', 'service-worker': 'service workers' }
  assert.deepEqual(Object.keys(words).toSorted(), ACCEPTED_WAYS.toSorted())
  for (const word of Object.values(words)) assert.ok(sectionOf('Browser tests').includes(word), word)
})

test('the versions of DSH are the ones of the package', () => {
  assert.equal(PACKAGE.engines.dsh, '>=0.2.2-rc.5 <0.3.0-0 || >=0.4.0-rc.2 <0.5.0-0')
  for (const text of [GUIDE, SHEET]) assert.match(text, /0\.2\.2-rc\.5 or a later 0\.2 version, or 0\.4\.0-rc\.2 or a later 0\.4 version/)
})
