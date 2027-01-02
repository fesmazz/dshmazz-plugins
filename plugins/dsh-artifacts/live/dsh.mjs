/** Profiles and processes of the throw-away DSH, and the orders for the probe in each of them. */

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const LIVE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE = path.dirname(LIVE)
export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const freePort = () => new Promise((resolve) => {
  const server = net.createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)) })
})

/** Ids of the processes below `pid`, itself included. */
export function familyOf(pid) {
  const parents = new Map()
  for (const entry of fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
    try {
      const text = fs.readFileSync(`/proc/${entry}/stat`, 'latin1')
      parents.set(Number(entry), Number(text.slice(text.lastIndexOf(')') + 2).split(' ')[1]))
    } catch { /* it has ended */ }
  }
  const family = new Set([pid])
  for (let size = 0; size !== family.size;) {
    size = family.size
    for (const [child, parent] of parents) if (family.has(parent)) family.add(child)
  }
  return [...family]
}

/**
 * @param {{version: string, work: string, browser: string, isDry: boolean}} options
 */
export function createHarness({ version, work, browser, isDry }) {
  const home = path.join(work, 'home')
  const dshHome = path.join(work, 'dsh-home')
  const modules = path.join(version, 'node_modules')
  const program = path.join(modules, '.bin/dsh')
  const running = new Set()
  const controlHome = path.join(work, 'control-home')
  for (const folder of [home, dshHome, controlHome]) fs.mkdirSync(folder, { mode: 0o700 })
  /** The folder of the shipped profile, made as its comment says. */
  const testFolder = path.join(home, 'dsh-tests')
  fs.mkdirSync(testFolder, { mode: 0o700 })
  const environment = { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: home, DSH_HOME: dshHome }

  // The package as it would be published.
  execFileSync('npm', ['pack', '--silent', '--pack-destination', work], { cwd: PACKAGE, env: environment, stdio: 'ignore' })
  const archive = fs.readdirSync(work).find((file) => file.endsWith('.tgz'))
  const plugin = path.join(work, 'plugin')
  fs.mkdirSync(plugin)
  execFileSync('tar', ['-xzf', path.join(work, archive), '-C', plugin, '--strip-components=1'])
  const shippedPatch = fs.readFileSync(path.join(plugin, 'setup/tests-profile.patch.yml'), 'utf8')

  const controlLauncher = path.join(work, 'control-launcher.sh')
  fs.writeFileSync(controlLauncher, fs.readFileSync(path.join(LIVE, 'control-launcher.sh'), 'utf8').replace('__HOME__', controlHome).replace('__BROWSER__', browser), { mode: 0o700 })
  const providerRows = `- insert:
    - { id: browser-use, name: '@deepseek-ai/dsh-browser-use' }
    - id: browser-provider
      name: '@deepseek-ai/dsh-experimental-browser-use-playwright-mcp'
      config: { mode: launch, headless: true, executablePath: '${controlLauncher}' }
`

  /** Make a profile the way the guide says, with links in place of `dsh plugin add`. */
  function makeProfile(name, { hasPlugin, patch }) {
    if (!fs.existsSync(path.join(dshHome, 'profiles', name))) execFileSync(program, [name, ...(name === 'web' ? [] : ['--from-default-profile', 'web']), '--dump-config'], { cwd: testFolder, env: environment, stdio: 'ignore', timeout: 50_000 })
    const folder = path.join(dshHome, 'profiles', name)
    const linked = path.join(folder, 'node_modules')
    fs.mkdirSync(linked, { recursive: true })
    const link = (target, as) => { const place = path.join(linked, as); fs.mkdirSync(path.dirname(place), { recursive: true }); fs.rmSync(place, { recursive: true, force: true }); fs.symlinkSync(target, place) }
    link(path.join(modules, '@deepseek-ai'), '@deepseek-ai')
    // A copy and no link, because a module looks for others beside its real place.
    fs.cpSync(path.join(LIVE, 'probe'), path.join(linked, 'live-probe'), { recursive: true })
    const added = ['live-probe']
    if (hasPlugin) {
      fs.cpSync(plugin, path.join(linked, '@fesmazz/dsh-artifacts'), { recursive: true })
      added.unshift('@fesmazz/dsh-artifacts')
    }
    const file = path.join(folder, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
    manifest.dependencies = { ...manifest.dependencies, ...Object.fromEntries(added.map((entry) => [entry, '*'])) }
    manifest.dsh.profile.bundles = [...new Set([...manifest.dsh.profile.bundles, ...added])]
    fs.writeFileSync(file, JSON.stringify(manifest, null, 2))
    fs.writeFileSync(path.join(folder, 'cordis.patch.yml'), patch)
  }

  /** Start a profile. @returns a handle with `order`, `open`, `call` and `stop`. */
  async function start(name, wanted) {
    const socket = path.join(work, `${name}.sock`)
    const log = path.join(work, `${name}-${Date.now()}.log`)
    const port = wanted ?? await freePort()
    fs.rmSync(socket, { force: true })
    const output = fs.openSync(log, 'w', 0o600)
    const child = spawn(program, [name, '--no-open', '--port', String(port)], { cwd: testFolder, env: { ...environment, LIVE_SOCKET: socket }, stdio: ['ignore', output, output] })
    fs.closeSync(output)
    const ended = new Promise((resolve) => child.once('exit', resolve))
    const order = (what, input = {}) => new Promise((resolve, reject) => {
      http.request({ socketPath: socket, method: 'POST' }, async (response) => {
        let text = ''
        for await (const chunk of response) text += chunk
        const answer = JSON.parse(text)
        if (answer.thrown !== undefined) reject(new Error(`${name} ${what}: ${answer.thrown}`))
        else resolve(answer)
      }).on('error', reject).end(JSON.stringify({ order: what, ...input }))
    })
    const handle = {
      name, port, order,
      pid: child.pid,
      /** A Session, as a function that calls a tool in it. */
      async open(cwd, options = {}) {
        const { id } = await order('open', { cwd, ...options })
        const call = (tool, args = {}, timeout) => order('call', { session: id, tool, args, timeout })
        return { id, cwd, call, browser: (tool, args, timeout) => call(`mcp__playwright-mcp__browser_${tool}`, args, timeout), tools: async () => (await order('tools', { session: id })).names, close: () => order('close', { session: id }) }
      },
      /** The route `status`, asked after the login that DSH prints. */
      async status() {
        const [address] = /http:\/\/\S+token=\S+/.exec(fs.readFileSync(log, 'utf8')) ?? []
        const login = await fetch(address, { redirect: 'manual' })
        const cookie = login.headers.getSetCookie().map((entry) => entry.split(';')[0]).join('; ')
        const answer = await fetch(`http://127.0.0.1:${port}/api/dsh-artifacts/status`, { headers: { cookie } })
        return answer.json()
      },
      async stop() {
        running.delete(handle)
        child.kill('SIGTERM')
        if (await Promise.race([ended, wait(10_000).then(() => 'late')]) === 'late') child.kill('SIGKILL')
        await ended
      },
    }
    running.add(handle)
    for (let n = 0; n < 200; n++) {
      try {
        const facts = await order('facts')
        if (Number.isInteger(facts.port)) return handle
      } catch { /* not there yet */ }
      if (child.exitCode !== null) break
      await wait(250)
    }
    // The line with the login is left out.
    throw new Error(`${name} did not start: ${fs.readFileSync(log, 'utf8').split('\n').filter((line) => !line.includes('token=')).slice(0, 30).join(' / ').slice(0, 1500)}`)
  }

  return {
    home, dshHome, testFolder, modules, browser, isDry, controlLauncher, providerRows, shippedPatch, start, makeProfile,
    freePort,
    script: path.join(dshHome, 'dsh-artifacts/run/chromium'),
    /** The shipped patch with another last row, as a user would write it. */
    patchWith(config) {
      const [before, after] = shippedPatch.split(/^ {2}config: \{ browser\.enabled: true.*$/m)
      if (after === undefined) throw new Error('the last row of the shipped patch looks different')
      return `${before}  config: ${JSON.stringify({ 'browser.enabled': true, 'browser.allowedPorts': [5173], ...config })}${after}`
    },
    /** A new folder for a Session, below the test folder. */
    folder(name) { const place = path.join(testFolder, name); fs.mkdirSync(place, { mode: 0o700 }); return place },
    stopAll: () => Promise.all([...running].map((handle) => handle.stop())),
  }
}

/** Wait until the browser part has finished its self-check. @returns the answer of the first call after it. */
export async function untilReady(session) {
  for (let n = 0; ; n++) {
    const answer = await session.browser('tabs', { action: 'list' })
    if (n > 120 || !answer.text.includes('browser-not-ready')) return answer
    await wait(250)
  }
}
