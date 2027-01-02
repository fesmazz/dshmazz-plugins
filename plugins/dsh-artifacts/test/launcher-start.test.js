import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { checkTestFolder, findBrowser } from '../src/launcher.js'
import { endedPid, makePart, makePlaces, placeProgram, RECORDER, startTime } from './helpers/browser.js'
import { openStore, pageInput } from './helpers/store.js'

const skip = process.platform !== 'linux' && 'the browser part is for Linux'
const ALL = ['start proxy', 'start preview', 'stop preview', 'stop proxy']

/** Start a part that must refuse, and look that nothing of it is left. */
async function refusalOf(places, options, expectedLog) {
  const { part, states, log } = makePart(places, options)
  assert.equal(part.state().state, 'checking')
  const state = await part.start()
  assert.equal(state.state, 'refused')
  assert.deepEqual(states, [state])
  if (expectedLog !== undefined) assert.deepEqual(log, expectedLog)
  const left = fs.existsSync(places.run) ? fs.readdirSync(places.run).filter((name) => name !== 'chromium') : []
  assert.deepEqual(left, [])
  assert.ok(!state.message.includes(places.home) && !state.message.includes(places.dataRoot) && !state.message.includes('/secret'), state.message)
  assert.equal((await part.preview({ id: 'x' })).code, state.code)
  await part.stop()
  return state
}

test('BT-36: a start that works runs the browser once, through the script, and knows its version', { skip }, async (t) => {
  const places = makePlaces(t, RECORDER.replace('printf', 'pwd >> "$HOME/../../folders"; printf "%s\\n" "$*" >> "$HOME/../../runs"; printf'))
  const { part, log, states } = makePart(places)
  const first = part.start()
  assert.equal(part.start(), first)
  assert.deepEqual(await first, { state: 'on', version: 'Test Browser 1.2.3' })
  assert.deepEqual(states, [part.state()])
  assert.deepEqual(log, ALL.slice(0, 2))
  const runs = fs.readFileSync(join(places.run, '..', 'runs'), 'utf8').trim().split('\n')
  assert.equal(runs.length, 2)
  assert.ok(runs[0].endsWith(`--headless --disable-gpu --no-first-run --user-data-dir=${join(places.run, 'home', 'check')} --dump-dom about:blank`))
  assert.ok(runs.every((run) => run.includes('--proxy-server=http://127.0.0.1:4001 ')))
  assert.equal(fs.readFileSync(join(places.run, '..', 'folders'), 'utf8'), `${places.testFolder}\n`.repeat(2))
  await part.stop()
  assert.deepEqual(log, ALL)
})

test('each refusal has its code and leaves nothing open', { skip }, async (t) => {
  const places = makePlaces(t)
  const codeOf = async (options, log = []) => (await refusalOf(places, options, log)).code
  for (const platform of ['darwin', 'win32']) assert.equal(await codeOf({ system: { platform } }), 'browser-system')
  const asRoot = await refusalOf(places, { system: { uid: 0 } }, [])
  assert.deepEqual([asRoot.code, /as root/.test(asRoot.message)], ['browser-sandbox-missing', true])
  assert.match((await refusalOf(places, { store: undefined }, [])).message, /Switch it on/)
  const taken = await refusalOf(places, { store: undefined, isNameTaken: true }, [])
  assert.deepEqual([taken.code, /another plugin already has a tool named artifact/.test(taken.message)], ['part-off', true])
  assert.equal(await codeOf({ config: { 'browser.testFolder': join(places.home, 'none') } }), 'browser-test-folder')
  assert.equal(await codeOf({ config: { 'browser.executable': join(places.home, 'none') } }), 'browser-not-found')
  assert.equal(await codeOf({ makers: { failing: 'proxy' } }, ALL.slice(0, 1)), 'browser-start-failed')
  assert.equal(await codeOf({ makers: { failing: 'preview' } }, ['start proxy', 'start preview', 'stop proxy']), 'browser-start-failed')
  fs.mkdirSync(places.run, { recursive: true, mode: 0o700 })
  fs.chmodSync(places.run, 0o755)
  assert.equal(await codeOf({}, ALL), 'browser-start-failed')
  fs.chmodSync(places.run, 0o700)
  fs.chmodSync(join(places.dataRoot, 'dsh-artifacts'), 0o755)
  assert.equal(await codeOf({}), 'store-place-unsafe')
})

test('BT-36: a browser without its sandbox, one that fails and one that never ends are refused', { skip }, async (t) => {
  for (const [program, code] of [
    ['echo "FATAL: No usable sandbox! Update your kernel" >&2; exit 1', 'browser-sandbox-missing'],
    ['echo "Running as root without --no-sandbox is not supported. See x" >&2; exit 1', 'browser-sandbox-missing'],
    ['echo "The SUID sandbox helper binary was found, but is not configured correctly" >&2; kill -ABRT $$', 'browser-sandbox-missing'],
    ['echo "cannot open shared object" >&2; exit 127', 'browser-start-failed'],
    ['exit 0', 'browser-start-failed'],
    ['echo "<html></html>"; exit 3', 'browser-start-failed'],
  ]) {
    const places = makePlaces(t, `#!/bin/sh\n${program}\n`)
    assert.equal((await refusalOf(places, {}, ALL)).code, code, program)
    assert.ok(!fs.existsSync(join(places.run, 'chromium')))
  }
  const places = makePlaces(t, '#!/bin/sh\necho $$ > "$HOME/../../id"\nexec sleep 30\n')
  const begun = performance.now()
  assert.equal((await refusalOf(places, { system: { checkMs: 300 } }, ALL)).code, 'browser-start-failed')
  assert.ok(performance.now() - begun < 5000)
  assert.ok(!fs.existsSync(`/proc/${fs.readFileSync(join(places.run, '..', 'id'), 'utf8').trim()}`), 'its process has ended')
})

/** True while the process runs; a dead one that nobody has asked about yet counts as ended. */
const isAlive = (pid) => { try { return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'latin1')) } catch { return false } }
async function assertEnded(file) {
  const pid = fs.readFileSync(file, 'utf8').trim()
  assert.match(pid, /^\d+$/)
  for (let n = 0; n < 100 && isAlive(pid); n++) await sleep(10)
  assert.ok(!isAlive(pid), 'the grandchild has ended')
}

test('BT-36: the whole process group of the check ends with it: after the time, after a stop, and after a good end', { skip }, async (t) => {
  const withChild = (last) => makePlaces(t, `#!/bin/sh\nsleep 30 &\necho $! > "$HOME/../../kid"\n${last}\n`)
  const kidOf = ({ run }) => join(run, '..', 'kid')

  const late = withChild('wait')
  assert.equal((await refusalOf(late, { system: { checkMs: 300 } }, ALL)).code, 'browser-start-failed')
  await assertEnded(kidOf(late))

  const stopped = withChild('wait')
  const { part } = makePart(stopped)
  const started = part.start()
  for (let n = 0; n < 300 && !(fs.existsSync(kidOf(stopped)) && fs.readFileSync(kidOf(stopped), 'utf8') !== ''); n++) await sleep(10)
  await part.stop()
  assert.equal((await started).code, 'browser-off')
  await assertEnded(kidOf(stopped))

  // The child holds the pipes open, which must not make a good check late.
  const good = withChild("echo '<html></html>'")
  const begun = performance.now()
  const other = makePart(good)
  assert.equal((await other.part.start()).state, 'on')
  assert.ok(performance.now() - begun < 4000)
  await assertEnded(kidOf(good))
  await other.part.stop()
})

test('BT-36: a failed check says why, with fixed text', { skip }, async (t) => {
  const why = async (program, options, code = 'browser-start-failed') => {
    const state = await refusalOf(makePlaces(t, `#!/bin/sh\necho 'raw-text' >&2\n${program}\n`), options, ALL)
    assert.equal(state.code, code, program)
    assert.ok(!state.message.includes('raw-text') && !state.message.includes('libnss3'), state.message)
    return state.message
  }
  assert.match(await why('exec sleep 30', { system: { checkMs: 300 } }), /in time/)
  assert.match(await why('echo "x: error while loading shared libraries: libnss3.so: cannot open shared object file" >&2; exit 127'), /system library .* missing/)
  for (const program of ['exit 0', 'exit 3', 'kill -SEGV $$', 'exit 127', 'echo "cannot open shared object file" >&2; exit 1', 'echo "browser-output-folder: x" >&2; exit 1']) assert.match(await why(program), /ended without showing its test page/, program)

  // What the script itself refuses keeps its code.
  const places = makePlaces(t)
  fs.symlinkSync('/tmp', join(places.testFolder, '.playwright-mcp'))
  const linked = await refusalOf(places, {}, ALL)
  assert.deepEqual([linked.code, /\.playwright-mcp/.test(linked.message)], ['browser-output-folder', true])
  // Only the codes of the script, and only as its first line.
  for (const [program, code] of [['echo "browser-test-folder: x" >&2; exit 1', 'browser-test-folder'], ['echo "browser-busy: x" >&2; exit 1', 'browser-start-failed'], ['echo "browser-off: x" >&2; exit 2', 'browser-start-failed']]) {
    assert.equal((await refusalOf(makePlaces(t, `#!/bin/sh\n${program}\n`), {}, ALL)).code, code, program)
  }
})

test('a user without a home folder can load the plugin and is told what to set', { skip }, async (t) => {
  const run = (code) => execFileSync(process.execPath, ['--input-type=module', '-e', `import os from 'node:os'; import { syncBuiltinESMExports } from 'node:module'; os.homedir = () => { throw new Error('ENOENT') }; syncBuiltinESMExports(); ${code}`], { encoding: 'utf8', cwd: new URL('..', import.meta.url), env: { ...process.env, DSH_HOME: '/data' } })
  assert.equal(run("await import('./index.js'); const { dataRootOf } = await import('./src/store.js'); const { createBrowserPart } = await import('./src/launcher.js'); const { readConfig } = await import('./src/config.js'); createBrowserPart({ config: readConfig({}).config, mode: 'off' }); console.log(dataRootOf())"), '/data\n')
  const { home, testFolder, dataRoot } = makePlaces(t)
  assert.match(checkTestFolder('', { home: undefined, dataRoot }).message, /browser\.testFolder/)
  assert.deepEqual(checkTestFolder(testFolder, { home: undefined, dataRoot }), { ok: true, path: testFolder })
  assert.ok(home)
})

test('a stop in the middle of the start ends the browser and leaves nothing', { skip }, async (t) => {
  const places = makePlaces(t, '#!/bin/sh\necho $$ > "$HOME/../../id"\nexec sleep 30\n')
  const { part, log } = makePart(places)
  const started = part.start()
  const id = join(places.run, '..', 'id')
  for (let n = 0; n < 300 && !(fs.existsSync(id) && fs.readFileSync(id, 'utf8') !== ''); n++) await sleep(10)
  const begunStop = performance.now()
  await part.stop()
  assert.ok(performance.now() - begunStop < 2000, 'it does not wait for the end of the check')
  assert.equal((await started).code, 'browser-off')
  assert.deepEqual(log, ALL)
  assert.deepEqual(fs.readdirSync(places.run), [])
  for (let n = 0; n < 100 && fs.existsSync(`/proc/${fs.readFileSync(id, 'utf8').trim()}`); n++) await sleep(10)
  assert.ok(!fs.existsSync(`/proc/${fs.readFileSync(id, 'utf8').trim()}`))

  // Before anything was open: no later step may open something.
  const early = makePart(makePlaces(t))
  const begun = early.part.start()
  await early.part.stop()
  await begun
  assert.deepEqual(early.log, [])
  assert.equal(early.part.state().code, 'browser-off')
})

test('BT-37: one browser part for each home; what a dead process or this one left is replaced', { skip }, async (t) => {
  const places = makePlaces(t)
  const script = join(places.run, 'chromium')
  const place = (pid, startedAt) => {
    fs.mkdirSync(places.run, { recursive: true, mode: 0o700 })
    fs.chmodSync(join(places.dataRoot, 'dsh-artifacts'), 0o700)
    placeProgram(script, `#!/bin/sh\n# x\nPID='${pid}'\nSTARTED='${startedAt}'\n`)
  }
  place(1, startTime(1))
  const before = fs.readFileSync(script, 'utf8')
  assert.equal((await refusalOf(places, {}, ALL)).code, 'browser-busy')
  assert.equal(fs.readFileSync(script, 'utf8'), before)
  for (const [pid, startedAt] of [[endedPid(), '1'], [1, '999999999999'], [process.pid, startTime()], ['x', 'y']]) {
    place(pid, startedAt)
    const { part } = makePart(places)
    assert.equal((await part.start()).state, 'on')
    await part.stop()
  }
  // Another process wrote its script while ours was being checked: the last one has it.
  const late = makePlaces(t, `#!/bin/sh\nprintf '%s' "#!/bin/sh\nPID='1'\nSTARTED='${startTime(1)}'\n" > "$HOME/../chromium"\necho '<html></html>'\n`)
  const { part } = makePart(late)
  assert.equal((await part.start()).code, 'browser-busy')
  assert.ok(fs.existsSync(join(late.run, 'chromium')))
})

test('BT-5: the browser belongs to root or to us, nobody else can change it, and it is not in the test folder', { skip }, (t) => {
  const { home, testFolder, browser } = makePlaces(t)
  assert.deepEqual(findBrowser(browser), { ok: true, path: browser })
  const link = join(home, 'link')
  fs.symlinkSync(browser, link)
  assert.deepEqual(findBrowser(link), { ok: true, path: browser }, 'the real path counts')
  assert.deepEqual(findBrowser('', { places: [join(home, 'none'), link] }), { ok: true, path: browser })
  const bad = (name, mode) => { fs.writeFileSync(join(home, name), RECORDER); fs.chmodSync(join(home, name), mode); return join(home, name) }
  const inside = placeProgram(join(testFolder, 'browser'))
  const insideLink = join(home, 'inside')
  fs.symlinkSync(inside, insideLink)
  for (const path of [join(home, 'none'), home, '/dev/null', bad('not-run', 0o600), bad('group', 0o770), bad('all', 0o702), inside, insideLink]) assert.equal(findBrowser(path, { testFolder }).code, 'browser-not-found', path)
  assert.equal(findBrowser('', { places: [] }).code, 'browser-not-found')
  // The first that exists counts, also when it cannot be used.
  assert.equal(findBrowser('', { places: [join(home, 'group'), browser] }).code, 'browser-not-found')
  if (process.getuid() === 0) {
    fs.chownSync(browser, 65534, 65534)
    assert.equal(findBrowser(browser).code, 'browser-not-found')
  }
})

test('BT-32: the test folder is a folder of its own that only we can write', { skip }, (t) => {
  const { home, testFolder, dataRoot } = makePlaces(t)
  const check = (folder, places = { home, dataRoot }) => checkTestFolder(folder, places)
  assert.deepEqual(check(''), { ok: true, path: testFolder })
  const link = join(home, 'link')
  fs.symlinkSync(testFolder, link)
  assert.deepEqual(check(link), { ok: true, path: testFolder })
  const made = (path, mode = 0o700) => { fs.mkdirSync(path); fs.chmodSync(path, mode); return path }
  for (const path of ['/', home, dataRoot, made(join(dataRoot, 'below')), made(join(home, 'group'), 0o770), made(join(home, 'all'), 0o777), join(home, 'browser'), join(home, 'none')]) assert.equal(check(path).code, 'browser-test-folder', path)
  assert.equal(check(testFolder, { home, dataRoot: made(join(testFolder, 'data')) }).code, 'browser-test-folder', 'above the data folder')
  const named = made(join(home, 'line\nend'))
  assert.equal(check(named).code, 'browser-test-folder')
  if (process.getuid() === 0) {
    const foreign = made(join(home, 'foreign'))
    fs.chownSync(foreign, 65534, 65534)
    assert.match(check(foreign).message, /must belong to the user/)
  }
  fs.rmdirSync(join(testFolder, 'data'))
  fs.rmdirSync(testFolder)
  assert.match(check('').message, /mkdir -m 700 ~\/dsh-tests/)
  assert.ok(!check(join(home, 'none')).message.includes(home))
})

test('in mode off nothing starts, and the switch in a profile of DSH says why', async (t) => {
  const places = makePlaces(t)
  const off = makePart(places, { mode: 'off', config: { 'browser.enabled': false } })
  assert.deepEqual([await off.part.start(), off.part.state()], [{ state: 'off' }, { state: 'off' }])
  const wrong = makePart(places, { mode: 'off' })
  const state = await wrong.part.start()
  assert.deepEqual([state.state, state.code], ['refused', 'browser-profile'])
  for (const { part, log } of [off, wrong]) {
    await part.stop()
    assert.deepEqual([log, part.decisions()], [[], []])
  }
  assert.ok(!fs.existsSync(places.run))
})

test('BT-15: the filter asks for ports and lists at each decision', { skip }, async (t) => {
  let rules
  let own
  const places = makePlaces(t)
  const makers = (await import('./helpers/browser.js')).fakeMakers([])
  const { part } = makePart(places, {
    config: { 'browser.allowedPorts': [5173], 'browser.allowedHosts': ['a.example'] }, ownPort: () => { if (own === undefined) throw new Error('x'); return own },
    make: { ...makers, createProxy: (options) => { rules = options.rules; return makers.createProxy(options) } },
  })
  const lists = { allowedPorts: [5173], allowedHosts: [{ host: 'a.example', port: 443 }] }
  assert.deepEqual(rules(), { previewPort: undefined, ...lists, ownPort: undefined })
  await part.start()
  own = 3081
  assert.deepEqual(rules(), { previewPort: 4002, ...lists, ownPort: 3081 })
  await part.stop()
})

test('BT-28: a preview reads the version first and gives its address only while the part is on', { skip }, async (t) => {
  const places = makePlaces(t)
  const store = openStore(places.dataRoot)
  const { id } = await store.create(pageInput())
  const { part } = makePart(places, { store })
  assert.equal((await part.preview({ id, version: 1 })).code, 'browser-not-ready')
  await part.start()
  assert.deepEqual(await part.preview({ id, version: 1 }), { ok: true, id, version: 1, url: `http://127.0.0.1:4002/token/${id}/1` })
  assert.equal((await part.preview({ id, version: 2 })).code, 'not-found')
  fs.writeFileSync(join(places.dataRoot, 'dsh-artifacts', id, 'v', '1', 'index.html'), 'changed')
  assert.equal((await part.preview({ id, version: 1 })).code, 'damaged')
  await part.stop()
})
