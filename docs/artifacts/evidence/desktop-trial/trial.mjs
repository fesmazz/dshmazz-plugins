/** The desktop trial (WP-50). trial.mjs <DSH version folder> <work folder> <user|box> <files of the desktop>. README.md says what a line means. */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createHarness, familyOf, wait } from '../../../../plugins/dsh-artifacts/live/dsh.mjs'
import { greenShare } from './picture.mjs'

const [version, work, way, out] = process.argv.slice(2)
const COMMANDS = { user: { command: 'sudo', args: ['-n', '/usr/local/sbin/desk-enter'] }, box: { command: '/opt/trial/desk-box.sh', args: [] }, fake: { command: 'node', args: [path.resolve('fake-driver.mjs')] } }
const counts = { pass: 0, FAIL: 0 }
const clean = (text) => String(text).replaceAll(/\s+/g, ' ').replaceAll('|', '/').slice(0, 400)
const check = (name, isFine, detail = '') => { counts[isFine ? 'pass' : 'FAIL'] += 1; console.log(['CASE', way, name, isFine ? 'pass' : 'FAIL', clean(detail)].join(' | ')) }
const note = (name, detail) => console.log(['NOTE', way, name, clean(detail)].join(' | '))

const linesOf = (app) => { try { return fs.readFileSync(path.join(out, `${app}.jsonl`), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) } catch { return [] } }
const countOf = (app, event) => linesOf(app).filter((line) => line.event === event).length
async function until(test, ms = 3000) { for (const end = Date.now() + ms; Date.now() < end;) { if (test()) return true; await wait(50) } return test() }

/** Processes of the desktop that still run, on the whole machine. */
function leftovers() {
  return fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name)).flatMap((pid) => {
    try {
      const line = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ')
      return /^Xvfb :77|^\S*cua-driver mcp|gtk_app\.py|electron\/dist\/electron|^openbox|desk-session\.sh|conmon .*desk-trial/.test(line) ? [`${pid} ${line.slice(0, 60)}`] : []
    } catch { return [] }
  })
}

/** The first thing in a tool's answer that `fits`. */
function find(value, fits) {
  if (value === null || typeof value !== 'object') return undefined
  if (fits(value)) return value
  for (const part of Object.values(value)) { const hit = find(part, fits); if (hit !== undefined) return hit }
  return undefined
}

const harness = createHarness({ version, work, browser: '/bin/false', isDry: true })
const { command, args } = COMMANDS[way]
harness.makeProfile('desk', {
  hasPlugin: false,
  patch: `- insert:
    - { id: desk-computer-use, name: '@deepseek-ai/dsh-computer-use' }
    - id: desk-provider
      name: '@deepseek-ai/dsh-experimental-computer-use-cua-driver-mcp'
      config: { command: '${command}', args: ${JSON.stringify(args)}, reconnect: { enabled: false } }
`,
})

/** One app, all actions. Each effect is read from the app's own file, never from the tool's answer. */
async function drive(desk, app, title, round) {
  const say = (name, isFine, detail) => check(`round ${round}, ${app}: ${name}`, isFine, detail)
  const listed = await desk('list_windows')
  const window = find(listed.value, (part) => typeof part.title === 'string' && part.title.includes(title) && part.window_id !== undefined)
  say('the window is found', window !== undefined, listed.text)
  if (window === undefined) return undefined
  const target = { pid: window.pid, window_id: window.window_id }

  const look = async () => {
    const state = await desk('get_window_state', target)
    return { state, elements: find(state.value, (part) => Array.isArray(part.elements))?.elements ?? [], picture: find(state.value, (part) => part.type === 'image' && typeof part.data === 'string') }
  }
  const { state, elements, picture } = await look()
  const green = picture === undefined ? 0 : greenShare(Buffer.from(picture.data, 'base64'))
  say('the picture shows the app', green > 0.2, picture === undefined ? `no picture: ${state.text}` : `green part ${green}`)
  if (round === 1 && picture !== undefined) fs.writeFileSync(path.join(work, `${app}.png`), Buffer.from(picture.data, 'base64'))
  const nameOf = (element) => `${element.role} ${element.label ?? ''} ${element.value ?? ''}`
  const button = elements.find((element) => /button/i.test(element.role) && /Press me/.test(nameOf(element)))
  const field = elements.find((element) => /text|entry|edit/i.test(element.role) && /Your name/.test(nameOf(element))) ?? elements.find((element) => /^(text|entry|edit)/i.test(element.role))
  say('the tree holds the button and the field', button !== undefined && field !== undefined, elements.slice(0, 25).map(nameOf).join('; '))
  if (round === 1) note(`${app}: tree`, elements.map(nameOf).join('; '))
  if (button === undefined || field === undefined) return target

  /** Try the ways to deliver one input, in this order, until the app has seen it. */
  const deliver = async (what, tool, more, element, seen) => {
    const middle = { x: element.frame?.x - window.bounds?.x + element.frame?.w / 2, y: element.frame?.y - window.bounds?.y + element.frame?.h / 2 }
    const tries = [['element, background', { element_token: element.element_token }], ['point, background', middle], ['element, foreground', { element_token: element.element_token, delivery_mode: 'foreground' }], ['point, foreground', { ...middle, delivery_mode: 'foreground' }]]
    const worked = []
    for (const [name, place] of tries) {
      if ('x' in place && !Number.isFinite(place.x)) { note(`${app}: ${what}`, 'no frame for a point'); continue }
      if (place.element_token !== undefined) { const fresh = (await look()).elements.find((entry) => entry.role === element.role && (entry.label ?? '') === (element.label ?? '')); place.element_token = fresh?.element_token ?? place.element_token }
      const before = seen()
      const answer = await desk(tool, { ...target, ...more, ...place })
      const isSeen = await until(() => seen() > before, 1500)
      // A tool that says "done" although nothing came is worse than one that refuses.
      if (!isSeen && !answer.isError) note(`round ${round}, ${app}: ${what} by ${name}: reported as done, not seen`, answer.text)
      if (!isSeen && answer.isError && round === 1) note(`${app}: ${what} by ${name}: refused`, answer.text)
      if (isSeen) worked.push(name)
    }
    say(what, worked.length > 0, worked.join('; ') || 'no way worked')
    note(`round ${round}, ${app}: ${what}, ways that work`, worked.join('; ') || 'none')
  }
  await deliver('a click arrives', 'click', {}, button, () => countOf(app, 'click'))
  await deliver('typed text arrives', 'type_text', { text: 'Ana' }, field, () => linesOf(app).filter((line) => line.event === 'text' && line.value.includes('Ana')).length)
  return target
}

async function start() {
  const began = Date.now()
  const dsh = await harness.start('desk')
  const session = await dsh.open(harness.testFolder)
  // DSH is ready before the driver has told its tools.
  for (let n = 0; !(await session.tools()).some((name) => name.startsWith('mcp__cua-driver-mcp__')); n++) {
    if (n > 200) throw new Error('the driver never told its tools')
    await wait(200)
  }
  const desk = (tool, input = {}, timeout) => session.call(`mcp__cua-driver-mcp__${tool}`, input, timeout)
  return { dsh, session, desk, startMs: Date.now() - began }
}

async function clean_stop(dsh, name) {
  const before = leftovers().length
  const began = Date.now()
  await dsh.stop()
  const isGone = await until(() => leftovers().length === 0, 12_000)
  check(name, before > 0 && isGone, `${before} processes before; after ${Date.now() - began} ms: ${leftovers().join('; ') || 'none'}`)
  note(`${name}, time`, `${Date.now() - began} ms`)
  return isGone
}

try {
  check('nothing runs before the start', leftovers().length === 0, leftovers().join('; '))
  for (const round of [1, 2]) {
    const { dsh, session, desk, startMs } = await start()
    note(`round ${round}: DSH and the desktop are ready after`, `${startMs} ms`)
    if (round === 1) {
      const names = (await session.tools()).filter((name) => name.startsWith('mcp__cua-driver-mcp__')).map((name) => name.slice('mcp__cua-driver-mcp__'.length))
      note('tools', `${names.length}`)
      for (let n = 0; n < names.length; n += 15) note('tool names', names.slice(n, n + 15).join(' '))
      note('the driver is a child of DSH', familyOf(dsh.pid).map((pid) => { try { return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() } catch { return '' } }).join(' '))
      note('Electron', JSON.stringify(linesOf('electron').find((line) => line.event === 'ready')))
    }
    await drive(desk, 'gtk', 'Trial GTK', round)
    await drive(desk, 'electron', 'Trial Electron', round)
    if (round === 1 && way !== 'fake') {
      // The agent itself starts the program that looks around: `launch_app` runs any command.
      const inside = way === 'user' ? '/srv/desk-out/inside.json' : '/out/inside.json'
      const launched = await desk('launch_app', { launch_path: `python3 /opt/trial/app/inside.py ${inside} ${harness.dshHome} ${dsh.port}` })
      const isThere = await until(() => { try { return JSON.parse(fs.readFileSync(path.join(out, 'inside.json'), 'utf8')).user } catch { return false } }, 15_000)
      note('launch_app runs a command line of the agent', isThere ? 'yes' : launched.text)
      execFileSync('python3', ['/opt/trial/app/inside.py', path.join(work, 'control.json'), harness.dshHome, String(dsh.port)])
      const control = JSON.parse(fs.readFileSync(path.join(work, 'control.json'), 'utf8'))
      const facts = isThere ? JSON.parse(fs.readFileSync(path.join(out, 'inside.json'), 'utf8')) : {}
      note('inside', `user ${facts.user}, processes seen ${facts['processes seen']}`)
      for (const name of ['list the DSH home', 'read a file of the DSH home', 'write into the DSH home', 'the port of DSH', 'the internet by number', 'the internet by name']) {
        check(`from inside, closed: ${name}`, /^no:/.test(facts[name] ?? '') && /^yes/.test(control[name]), `inside ${facts[name]}; control as the user of DSH ${control[name]}`)
      }
      for (const name of ['write into the tools', 'environment of a process of another user', 'the container service', 'sudo']) check(`from inside, closed: ${name}`, /^no:/.test(facts[name] ?? ''), facts[name])
    }
    if (!await clean_stop(dsh, `round ${round}: nothing of the desktop is left after DSH stops`)) break
  }

  // V14: what does stop do to a call that runs?
  const { dsh, desk } = await start()
  const listed = await desk('list_windows')
  const window = find(listed.value, (part) => typeof part.title === 'string' && part.title.includes('Trial GTK') && part.window_id !== undefined)
  const drag = { pid: window.pid, window_id: window.window_id, from_x: 60, from_y: 200, to_x: 400, to_y: 300, duration_ms: 8000, steps: 160, delivery_mode: 'foreground' }
  const moves = () => countOf('gtk', 'move')
  const began = Date.now()
  const stopped = await desk('drag', drag, 2000)
  const answeredMs = Date.now() - began
  const atStop = moves()
  note('V14: the stopped call answers', `after ${answeredMs} ms: ${stopped.text}`)
  check('V14: the drag ran when it was stopped', atStop > 3, `${atStop} moves`)
  const nextBegan = Date.now()
  const next = await desk('list_windows', {}, 15_000)
  note('V14: the next call that only reads', `${Date.now() - nextBegan} ms, error ${next.isError}`)
  await wait(8500 - (Date.now() - began))
  const after = linesOf('gtk').filter((line) => line.event === 'move' && line.at > began + answeredMs + 200)
  note('V14: moves that the app got after the stop', `${after.length}, the last ${after.length === 0 ? '-' : Math.round(after.at(-1).at - began)} ms after the start; button released: ${countOf('gtk', 'up')}`)
  // And the hard way: the end of DSH during a call.
  const running = desk('drag', drag).catch((error) => error)
  await wait(1500)
  const ending = Date.now()
  await clean_stop(dsh, 'V14: the end of DSH during a call ends the desktop too')
  check('V14: and that within 3 seconds, not at the end of the call', Date.now() - ending < 3000, `${Date.now() - ending} ms`)
  const last = moves(); await wait(1500)
  check('V14: no move comes after that', moves() === last, `${last} then ${moves()}`)
  await Promise.race([running, wait(100)])

  // A program inside can freeze the script that ends the desktop. What is left then, and who can end it?
  if (way !== 'fake') {
    const last = await start()
    await last.desk('launch_app', { launch_path: 'pkill -STOP -f desk-session.sh' })
    await wait(1000)
    await last.dsh.stop()
    await wait(5000)
    note('frozen from inside: processes left 5 s after DSH has stopped', leftovers().length)
    const [program, ...rest] = way === 'box' ? ['podman', 'kill', '--all'] : ['pkill', '-KILL', '-f', 'desk-enter|gtk_app|cua-driver']
    let answer = 'done'
    try { execFileSync(program, rest, { stdio: 'pipe', timeout: 20_000, env: { ...process.env } }) } catch (error) { answer = String(error.stderr || error.message) }
    await wait(1500)
    note(`frozen from inside: left after the user of DSH ran "${program} ${rest[0]}"`, `${leftovers().length}; ${answer}`)
  }
} catch (error) {
  check('the trial ran to its end', false, error?.stack ?? error)
  for (const file of ['apps.log', 'driver.log', 'xvfb.log']) try { note(file, fs.readFileSync(path.join(out, file), 'utf8').slice(-400)) } catch { /* none */ }
} finally {
  await harness.stopAll()
}
console.log(`SUMMARY | ${way} | pass ${counts.pass} | FAIL ${counts.FAIL}`)
process.exit(counts.FAIL === 0 ? 0 : 1)
