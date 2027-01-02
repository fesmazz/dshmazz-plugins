import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { endedPid, makePart, makePlaces, placeProgram, placeScript, runScript, startTime } from './helpers/browser.js'

const skip = process.platform !== 'linux' && 'the browser part is for Linux'
const modeOf = (path) => (fs.statSync(path).mode & 0o777).toString(8)

test('BT-1: the script is private, holds the values of this start, and goes with the plugin', { skip }, async (t) => {
  const places = makePlaces(t)
  const { part } = makePart(places)
  assert.deepEqual((await part.start()).state, 'on')
  const script = join(places.run, 'chromium')
  assert.deepEqual([modeOf(script), modeOf(places.run), modeOf(join(places.run, 'home'))], ['700', '700', '700'])
  const text = fs.readFileSync(script, 'utf8')
  for (const line of [`PID='${process.pid}'`, `STARTED='${startTime()}'`, "FILTER='4001'", `BROWSER='${places.browser}'`, `FOLDER='${places.testFolder}'`, `THROWAWAY='${join(places.run, 'home')}'`]) assert.ok(text.includes(`\n${line}\n`), line)
  assert.ok(!/token|4002/.test(text), 'no secret and no preview address')
  const ended = part.stop()
  assert.deepEqual(fs.readdirSync(places.run), [], 'the files go at once, before DSH can load the plugin again')
  await ended
  assert.equal(part.state().code, 'browser-off')
  assert.equal((await part.preview({ id: 'x' })).code, 'browser-off')
})

test('BT-1: the script refuses when its DSH process is gone, also when the id is used again', { skip }, (t) => {
  const places = makePlaces(t)
  for (const values of [{ pid: endedPid() }, { startedAt: String(Number(startTime()) + 1) }, { pid: 1, startedAt: startTime() }]) {
    const { status, stderr, given } = runScript(placeScript(places, values), [], { cwd: places.testFolder })
    assert.deepEqual([status, stderr.split(':')[0], given], [1, 'browser-off', undefined], JSON.stringify(values))
  }
})

test('BT-1: a program name with spaces, brackets and a line end does not move the fields', { skip }, async (t) => {
  const places = makePlaces(t)
  const title = process.title
  t.after(() => { process.title = title })
  process.title = 'a) S 1 (b\n) 2'
  assert.match(fs.readFileSync('/proc/self/stat', 'latin1'), /\(a\) S 1 \(b\n/)
  assert.equal(runScript(placeScript(places), [], { cwd: places.testFolder }).status, 0)
  const { part } = makePart(places)
  assert.equal((await part.start()).state, 'on')
  await part.stop()
})

test('a script of another process that came meanwhile stays when this one stops', { skip }, async (t) => {
  const places = makePlaces(t)
  const { part } = makePart(places)
  await part.start()
  const script = join(places.run, 'chromium')
  placeProgram(script, `#!/bin/sh\nPID='1'\nSTARTED='${startTime(1)}'\n`)
  await part.stop()
  assert.ok(fs.existsSync(script))
})
