import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { scriptOf } from '../src/launcher.js'
import { makePlaces, placeProgram, placeScript, runScript } from './helpers/browser.js'

const skip = process.platform !== 'linux' && 'the start script is for Linux'

/** BT-10, as the browser gets them. */
const ADDED = [
  '--proxy-server=http://127.0.0.1:4321', '--proxy-bypass-list=<-loopback>', '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-quic',
]
/** BT-4: each flag, and the forms that Chromium takes as the same one. */
const DROPPED = [
  '--no-sandbox', '--disable-setuid-sandbox', '--disable-seccomp-filter-sandbox', '--disable-seccomp', '--disable-namespace-sandbox', '--disable-gpu-sandbox', '--no-zygote', '--no-zygote-sandbox',
  '--single-process', '--no-proxy-server', '--proxy-server=http://192.0.2.1', '--proxy-bypass-list=*', '--proxy-pac-url=http://192.0.2.1', '--proxy-auto-detect', '--host-resolver-rules=MAP * 192.0.2.1', '--host-rules=MAP * 192.0.2.1',
  '--remote-debugging-port=9222', '--remote-debugging-port', '--remote-debugging-address=0.0.0.0', '--disable-web-security', '--allow-file-access-from-files', '--allow-file-access', '--load-extension=/x',
  '--webrtc-ip-handling-policy=default', '--force-webrtc-ip-handling-policy=default',
]
const KEPT = ['--remote-debugging-pipe', '--headless=new', '--user-data-dir=/a b/c', '--sandboxed', '--no-first-run', "--x='\"$(touch y)`touch y`\\", '*', '', 'no-sandbox', 'about:blank']

test('BT-3, BT-4, BT-10: the browser gets our flags, none of the dropped ones, all others unchanged, and an empty environment', { skip }, (t) => {
  const places = makePlaces(t)
  const script = placeScript(places)
  const variants = DROPPED.flatMap((flag) => [flag, flag.slice(1), ` ${flag}`, `\t${flag} `])
  const args = KEPT.flatMap((kept, index) => [kept, ...variants.slice(index * 11, (index + 1) * 11)])
  assert.ok(variants.every((flag) => args.includes(flag)))
  const { status, stderr, given, environment } = runScript(script, args, { cwd: places.testFolder, env: { PATH: '/nowhere', SECRET: 'x', http_proxy: 'x', HOME: '/' } })
  assert.equal(status, 0, stderr)
  assert.deepEqual(given, [...ADDED, ...KEPT])
  assert.deepEqual(environment.filter((line) => !/^(?:PWD|SHLVL|_|OLDPWD)=/.test(line)).sort(), [`HOME=${script.home}`, 'LANG=C.UTF-8', 'PATH=/usr/bin:/bin'])
  assert.deepEqual(fs.readdirSync(places.testFolder), [], 'nothing in an argument was run')
  for (const flag of variants) assert.deepEqual(runScript(script, [flag], { cwd: places.testFolder }).given, ADDED, flag)
})

test('BT-2: the browser takes the place of the script, with the pipes of the debugger open', { skip }, async (t) => {
  const places = makePlaces(t, '#!/bin/sh\nread line <&3\nprintf "%s %s" "$$" "$line" >&4\n')
  const { path } = placeScript(places)
  const child = spawn(path, ['--remote-debugging-pipe'], { cwd: places.testFolder, stdio: ['ignore', 'ignore', 'inherit', 'pipe', 'pipe'] })
  let answer = ''
  child.stdio[4].on('data', (data) => { answer += data })
  child.stdio[3].end('hello\n')
  await once(child, 'close')
  assert.equal(answer, `${child.pid} hello`)
})

test('BT-38: a path with quotes, spaces and signs of the shell stays one path', { skip }, (t) => {
  const places = makePlaces(t)
  const odd = `a 'b' "c" $(touch x) \`touch x\` \\ [*] é`
  const testFolder = join(places.home, odd)
  fs.mkdirSync(join(testFolder, 'below [1]'), { recursive: true })
  const script = placeScript({ ...places, testFolder, browser: placeProgram(join(places.home, `browser ${odd}`)) })
  for (const cwd of [testFolder, join(testFolder, 'below [1]')]) assert.equal(runScript(script, ['x'], { cwd }).status, 0, cwd)
  assert.ok(!fs.existsSync(join(testFolder, 'x')))
  for (const value of ['/a\nb', '/a\u0000', '/a\u001b', '/a\u0085', '/a\ud800']) for (const key of ['browser', 'testFolder', 'home']) assert.throws(() => scriptOf({ pid: 1, startedAt: '1', port: 1, browser: '/b', testFolder: '/t', home: '/h', [key]: value }), TypeError)
})

test('BT-6: it starts only in the test folder, with an output folder that is a real one without links', { skip }, (t) => {
  const places = makePlaces(t)
  const script = placeScript(places)
  const { testFolder, home } = places
  const refused = (cwd, code) => {
    const { status, stderr, given } = runScript(script, [], { cwd })
    assert.deepEqual([status, stderr.split(':')[0], given], [1, code, undefined])
  }
  const beside = `${testFolder}-2`
  fs.mkdirSync(beside)
  fs.symlinkSync(beside, join(testFolder, 'link'))
  for (const cwd of [home, beside, '/', join(testFolder, 'link')]) refused(cwd, 'browser-test-folder')

  const output = join(testFolder, '.playwright-mcp')
  const isRefused = () => refused(testFolder, 'browser-output-folder')
  fs.symlinkSync(beside, output)
  isRefused()
  fs.rmSync(output)
  fs.symlinkSync('/nowhere', output)
  isRefused()
  fs.rmSync(output)
  fs.writeFileSync(output, '')
  isRefused()
  fs.rmSync(output)
  fs.mkdirSync(output)
  fs.symlinkSync('/nowhere', join(output, 'page.png'))
  isRefused()
  fs.rmSync(join(output, 'page.png'))
  // What `find` says about a folder that it cannot read must not stand before the refusal. Root reads everything.
  if (process.getuid() !== 0) {
    fs.mkdirSync(join(output, 'No usable sandbox'), { mode: 0 })
    isRefused()
    fs.rmdirSync(join(output, 'No usable sandbox'))
  }
  fs.writeFileSync(join(output, 'page.png'), '')
  assert.equal(runScript(script, [], { cwd: testFolder }).status, 0)
})
