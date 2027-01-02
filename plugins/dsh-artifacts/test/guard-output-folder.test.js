import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createGuard } from '../src/guard.js'
import { checkSessionFolder } from '../src/launcher.js'
import { makeHome } from './helpers/store.js'

/** A test folder, a Session folder in it, and a folder beside it. */
function makeFolders(t) {
  const home = makeHome(t)
  const [tests, session, beside] = [join(home, 'tests'), join(home, 'tests', 'one'), join(home, 'tests-2')]
  for (const path of [tests, session, beside]) fs.mkdirSync(path)
  return { home, tests, session, beside, output: join(session, '.playwright-mcp') }
}
const codeOf = (folder, tests) => { const result = checkSessionFolder(folder, tests); return result.ok ? 'ok' : result.code }

test('BT-33: only the test folder and what is below it, by the real path', (t) => {
  const { home, tests, session, beside } = makeFolders(t)
  for (const folder of [tests, session]) assert.equal(codeOf(folder, tests), 'ok')
  fs.symlinkSync(beside, join(tests, 'out'))
  fs.symlinkSync(session, join(home, 'in'))
  assert.equal(codeOf(join(home, 'in'), tests), 'ok')
  for (const folder of [home, '/', beside, join(tests, 'out'), join(tests, '..', 'tests-2'), join(tests, 'none'), 'tests', '', undefined, 1, `${tests}\u0000`]) assert.equal(codeOf(folder, tests), 'browser-test-folder', String(folder))
  assert.ok(!checkSessionFolder(beside, tests).message.includes(home))
})

test('BT-21, T20: the output folder is absent, or a real one with only files', (t) => {
  const { tests, session, beside, output } = makeFolders(t)
  const code = () => codeOf(session, tests)
  const put = (make) => { fs.rmSync(output, { recursive: true, force: true }); make() }
  const inside = (make) => put(() => { fs.mkdirSync(output); make(join(output, 'x')) })
  for (const [what, make] of Object.entries({
    'a link to a folder': () => fs.symlinkSync(beside, output), 'a link to nothing': () => fs.symlinkSync('/nowhere', output), 'a link into the Session': () => fs.symlinkSync(session, output), 'a file': () => fs.writeFileSync(output, ''),
  })) { put(make); assert.equal(code(), 'browser-output-folder', what) }
  for (const [what, make] of Object.entries({
    'a link inside': (path) => fs.symlinkSync(join(beside, 'x'), path), 'a folder inside': (path) => fs.mkdirSync(path),
  })) { inside(make); assert.equal(code(), 'browser-output-folder', what) }
  inside((path) => fs.writeFileSync(path, 'x'))
  assert.equal(code(), 'ok')
  put(() => {})
  assert.equal(code(), 'ok')
  if (process.getuid?.() === 0) {
    inside(() => fs.chownSync(output, 65534, 65534))
    assert.equal(code(), 'browser-output-folder', 'of another user')
  }
})

test('BT-21: at most 1,000 files and 200 MiB', (t) => {
  const { tests, session, output } = makeFolders(t)
  fs.mkdirSync(output)
  for (let n = 1; n <= 1000; n++) fs.writeFileSync(join(output, String(n)), '')
  assert.equal(codeOf(session, tests), 'ok')
  fs.writeFileSync(join(output, '1001'), '')
  assert.equal(codeOf(session, tests), 'browser-output-folder')
  fs.rmSync(join(output, '1001'))
  const MIB = 1024 * 1024
  // Files with holes, which take no room on the disk.
  fs.truncateSync(join(output, '1'), 150 * MIB)
  fs.truncateSync(join(output, '2'), 50 * MIB)
  assert.equal(codeOf(session, tests), 'ok')
  fs.truncateSync(join(output, '3'), 1)
  assert.equal(codeOf(session, tests), 'browser-output-folder')
})

test('BT-21: the guard looks at the folder of the Session before each browser call, and a moved Session is denied', (t) => {
  const { tests, session, beside, output } = makeFolders(t)
  let place = { header: session }
  const guard = createGuard({ mode: 'test', state: () => ({ state: 'on' }), folderOf: () => place, checkFolder: (folder) => checkSessionFolder(folder, tests) })
  const ask = (name = 'mcp__playwright-mcp__browser_click') => guard({ name, arguments: {} })?.split(':')[0]
  assert.equal(ask(), undefined)
  place = { header: session, current: session }
  assert.equal(ask(), undefined)
  for (const other of [{ header: session, current: tests }, { header: session, current: beside }, { header: beside, current: session }, { header: beside }, {}, { current: session }]) {
    place = other
    assert.equal(ask(), 'browser-test-folder', JSON.stringify(other))
    assert.equal(ask('artifact'), undefined)
  }
  place = { header: session }
  fs.symlinkSync(beside, output)
  assert.equal(ask(), 'browser-output-folder')
})
