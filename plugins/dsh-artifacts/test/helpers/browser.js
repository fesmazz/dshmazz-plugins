/** Helpers for the tests of the browser part: folders, a program in place of a browser, and parts without a port. */

import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { readConfig } from '../../src/config.js'
import { createBrowserPart, scriptOf } from '../../src/launcher.js'
import { makeHome, openStore } from './store.js'

export const PAGE = '<html><head></head><body></body></html>'
/** A program that writes its arguments and its environment down, and answers as a browser does. */
export const RECORDER = `#!/bin/sh
printf '%s\\n' "$@" > "$HOME/arguments"
env > "$HOME/environment"
case " $* " in *' --version '*) echo 'Test Browser 1.2.3' ;; *) echo '${PAGE}' ;; esac
`

/** Write a program that only its owner can change. */
export function placeProgram(path, text = RECORDER) {
  fs.writeFileSync(path, text, { mode: 0o700 })
  return path
}

/** A data folder of DSH, a home folder with `dsh-tests` in it, and a browser. */
export function makePlaces(t, program) {
  const dataRoot = makeHome(t)
  const home = makeHome(t)
  const testFolder = join(home, 'dsh-tests')
  fs.mkdirSync(testFolder, { mode: 0o700 })
  return { dataRoot, home, testFolder, browser: placeProgram(join(home, 'browser'), program), run: join(dataRoot, 'dsh-artifacts', 'run') }
}

/** Field 22 of `/proc/<id>/stat`. */
export function startTime(pid = process.pid) {
  const text = fs.readFileSync(`/proc/${pid}/stat`, 'latin1')
  return text.slice(text.lastIndexOf(')') + 2).split(' ')[19]
}

/** The start script in a file, with values that work unless `values` changes them. */
export function placeScript({ home, testFolder, browser }, values = {}) {
  const throwaway = join(home, 'throw-away')
  fs.mkdirSync(throwaway, { recursive: true })
  const path = join(home, 'script')
  placeProgram(path, scriptOf({ pid: process.pid, startedAt: startTime(), port: 4321, browser, testFolder, home: throwaway, ...values }))
  return { path, home: throwaway }
}

/** Run the script; the answer has its exit code, its texts, and what the recorder wrote. */
export function runScript({ path, home }, args, options) {
  const { status, stdout, stderr } = spawnSync(path, args, { encoding: 'utf8', ...options })
  const read = (name) => (fs.existsSync(join(home, name)) ? fs.readFileSync(join(home, name), 'utf8').split('\n').slice(0, -1) : undefined)
  return { status, stdout, stderr, given: read('arguments'), environment: read('environment') }
}

/** Filter and preview server that only count; `log` says in which order they start and stop. */
export function fakeMakers(log, { failing, decisions = [] } = {}) {
  const make = (name, more = () => ({})) => (options) => {
    let port
    return {
      async start() {
        log.push(`start ${name}`)
        if (failing === name) return { ok: false, code: 'browser-start-failed', message: '/secret' }
        port = name === 'proxy' ? 4001 : 4002
        return { ok: true, port }
      },
      async stop() { if (port !== undefined) log.push(`stop ${name}`); port = undefined },
      port: () => port,
      ...more(options),
    }
  }
  return {
    createProxy: make('proxy', ({ rules }) => ({ rules, decisions: () => decisions })),
    createPreviewServer: make('preview', () => ({ addressOf: ({ id, version }) => `http://127.0.0.1:4002/token/${id}/${version}` })),
  }
}

/**
 * A browser part with everything in place. The tests may run as root, which the part
 * refuses, so its user id is another one unless `system` says so.
 */
export function makePart(places, { config = {}, mode = 'test', log = [], makers, system, ...options } = {}) {
  const states = []
  const part = createBrowserPart({
    config: readConfig({ 'browser.enabled': true, 'browser.executable': places.browser, ...config }).config, mode, store: openStore(places.dataRoot), documentOf: () => PAGE,
    dataRoot: places.dataRoot, ownPort: () => 3081, onState: (state) => states.push(state), make: fakeMakers(log, makers),
    system: { platform: 'linux', uid: 1000, home: places.home, checkMs: 5000, ...system }, ...options,
  })
  return { part, states, log }
}

/** A process that has ended. */
export const endedPid = () => Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }))
