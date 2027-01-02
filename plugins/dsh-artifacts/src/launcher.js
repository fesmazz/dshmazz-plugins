/**
 * The browser part (browser-testing.md, sections 3 and 5): it checks the system and the test
 * folder, starts filter and preview server, and writes the script that DSH's browser provider
 * runs in place of Chromium. Linux only; elsewhere it refuses and the plugin works as before.
 */

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { failure } from './codes.js'
import { visible } from './model.js'
import { createPreviewServer } from './preview-server.js'
import { createProxy } from './proxy.js'
import { ok } from './result.js'

const OUTPUT = '.playwright-mcp'
const MAX_OUTPUT_FILES = 1000
const MAX_OUTPUT_BYTES = 200 * 1024 * 1024
/** BT-5: Google Chrome, and the Chromium of Debian. */
const BROWSERS = ['/opt/google/chrome/chrome', '/usr/lib/chromium/chromium']
const CHECK_MS = 20_000
const VERSION_MS = 5_000
/** Of util-linux. It starts a program in a process group of its own, which `execFile` cannot. */
const OWN_GROUP = '/usr/bin/setsid'
/** What the start script itself refuses with (`refuse` in `scriptOf`), and the message for each. */
const SCRIPT_REFUSALS = {
  'browser-off': undefined,
  'browser-test-folder': { fix: 'it has moved or can no longer be read; restart DSH' },
  'browser-output-folder': undefined,
}
const MAX_SCRIPT_BYTES = 64 * 1024

const isPlainPath = (value) => typeof value === 'string' && isAbsolute(value) && !/\p{Cc}/u.test(value)
/** True for `folder` itself and everything below it. Both are real paths. */
const isInside = (path, folder) => path === folder || path.startsWith(folder === '/' ? '/' : `${folder}/`)
/** The value of a file call, or undefined when it fails. */
function attempt(call) {
  try { return call() } catch { return undefined }
}
const realOf = (path) => attempt(() => fs.realpathSync(path))

// ---- checks ----

/**
 * BT-5: the browser to start.
 * @param {string} configured - `browser.executable`; empty means the first known place that exists.
 * @param {{testFolder?: string, places?: string[]}} [options] - the real test folder, and other places for tests.
 * @returns {{ok: true, path: string}|object} its real path, or `browser-not-found`.
 */
export function findBrowser(configured, { testFolder, places = BROWSERS } = {}) {
  const named = configured === '' ? places.find((place) => fs.existsSync(place)) : configured
  const path = named === undefined ? undefined : realOf(named)
  const stats = path === undefined ? undefined : attempt(() => fs.statSync(path))
  const isSafe = isPlainPath(path) && stats?.isFile() && [0, process.getuid?.()].includes(stats.uid) && (stats.mode & 0o022) === 0
    && attempt(() => { fs.accessSync(path, fs.constants.X_OK); return true }) === true && !(testFolder !== undefined && isInside(path, testFolder))
  return isSafe ? ok({ path }) : failure('browser-not-found')
}

/**
 * BT-32: the folder that all browser Sessions live in.
 * @param {string} configured - `browser.testFolder`; empty means `dsh-tests` in the home folder.
 * @param {{home: string, dataRoot: string}} places - the home folder and the data folder of DSH.
 * @returns {{ok: true, path: string}|object} its real path, or `browser-test-folder` with what to do.
 */
export function checkTestFolder(configured, { home, dataRoot }) {
  const refuse = (fix) => failure('browser-test-folder', { fix })
  if (configured === '' && home === undefined) return refuse('the user that runs DSH has no home folder; make a folder and name it in browser.testFolder')
  const make = configured === '' ? 'make it with the command mkdir -m 700 ~/dsh-tests' : 'make the folder that browser.testFolder names with the command mkdir -m 700'
  const path = realOf(configured === '' ? join(home, 'dsh-tests') : configured)
  const stats = path === undefined ? undefined : attempt(() => fs.statSync(path))
  if (stats === undefined) return refuse(make)
  if (!stats.isDirectory() || !isPlainPath(path)) return refuse(`it is no folder that can be used; ${make}`)
  const data = realOf(dataRoot)
  if (path === '/' || path === realOf(home) || data === undefined || isInside(path, data) || isInside(data, path)) return refuse('it must be a folder of its own, not the home folder and apart from the data folder of DSH')
  if (stats.uid !== process.getuid?.()) return refuse('it must belong to the user that runs DSH')
  if ((stats.mode & 0o022) !== 0) return refuse('other users can write in it; set its mode to 700 with chmod')
  return ok({ path })
}

/** BT-21: absent, or a real folder of ours with only regular files and not too many. */
function isOutputFine(path) {
  // What cannot be looked at throws; only a folder that is absent gives undefined.
  const stats = fs.lstatSync(path, { throwIfNoEntry: false })
  if (stats === undefined) return true
  if (!stats.isDirectory() || stats.uid !== process.getuid?.()) return false
  const folder = fs.opendirSync(path)
  try {
    let bytes = 0
    for (let count = 1, entry = folder.readSync(); entry !== null; count++, entry = folder.readSync()) {
      const file = attempt(() => fs.lstatSync(join(path, entry.name)))
      // A file that went meanwhile counts as nothing.
      if (file === undefined) continue
      bytes += file.size
      if (!file.isFile() || count > MAX_OUTPUT_FILES || bytes > MAX_OUTPUT_BYTES) return false
    }
    return true
  } finally {
    folder.closeSync()
  }
}

/**
 * BT-21, BT-33: whether browser tools may run in a Session of this folder now.
 * @param {string} folder - of the Session header.
 * @param {string} testFolder - the real path of `checkTestFolder`.
 */
export function checkSessionFolder(folder, testFolder) {
  const path = isPlainPath(folder) ? realOf(folder) : undefined
  if (path === undefined || !isInside(path, testFolder)) return failure('browser-test-folder')
  return attempt(() => isOutputFine(join(path, OUTPUT))) === true ? ok() : failure('browser-output-folder')
}

// ---- script ----

/** BT-38. What cannot be written safely is a mistake of the caller, which has checked its paths. */
function quoted(value) {
  const text = String(value)
  if (/\p{Cc}/u.test(text) || !text.isWellFormed()) throw new TypeError('a value of the start script has a control character')
  return `'${text.replaceAll("'", "'\\''")}'`
}

/**
 * The start script (BT-1 to BT-4, BT-6, BT-10), for a POSIX shell.
 * @param {{pid: number, startedAt: string, port: number, browser: string, testFolder: string, home: string}} values -
 *   process id and start time of this DSH process, port of the filter, and real paths.
 * @returns {string}
 */
export function scriptOf({ pid, startedAt, port, browser, testFolder, home }) {
  return `#!/bin/sh
# Start script of the browser part of dsh-artifacts. Written at each start of DSH; do not change it.
PID=${quoted(pid)}
STARTED=${quoted(startedAt)}
FILTER=${quoted(port)}
BROWSER=${quoted(browser)}
FOLDER=${quoted(testFolder)}
THROWAWAY=${quoted(home)}
set -f
PATH=/usr/bin:/bin
refuse() { printf '%s\\n' "$1" >&2; exit 1; }

# The name of a program can hold spaces and brackets, so the fields count from the last bracket.
started_at() { set -- \${1##*)}; printf '%s' "\${20}"; }
facts=$(cat "/proc/$PID/stat" 2>/dev/null) || refuse 'browser-off: this DSH process has ended.'
[ "$(started_at "$facts")" = "$STARTED" ] || refuse 'browser-off: this DSH process has ended.'

here=$(pwd -P) || refuse 'browser-test-folder: the folder cannot be read.'
case "$here/" in "$FOLDER"/*) ;; *) refuse 'browser-test-folder: start it in the test folder.' ;; esac
bad='browser-output-folder: .playwright-mcp must be a real folder without links, in a folder that can be written.'
[ -w . ] || refuse "$bad"
if [ -L ${OUTPUT} ] || [ -e ${OUTPUT} ]; then
  [ ! -L ${OUTPUT} ] && [ -d ${OUTPUT} ] || refuse "$bad"
  other=$(find ${OUTPUT} ! -type d ! -type f 2>/dev/null) || refuse "$bad"
  [ -z "$other" ] || refuse "$bad"
fi

# Chromium takes a flag with one or two dashes and ignores spaces around it.
count=$#
while [ "$count" -gt 0 ]; do
  given=$1; shift; count=$((count - 1))
  flag=\${given#"\${given%%[![:space:]]*}"}
  case $flag in
    -*)
      flag=\${flag#-}; flag=\${flag#-}
      case \${flag%%[=[:space:]]*} in
        no-sandbox|disable-setuid-sandbox|disable-seccomp*|disable-namespace-sandbox|disable-gpu-sandbox|no-zygote*|single-process) continue ;;
        no-proxy-server|proxy-*|host-resolver-rules*|host-rules*|remote-debugging-port*|remote-debugging-address*) continue ;;
        disable-web-security|allow-file-access*|load-extension*|force-webrtc-ip-handling-policy|webrtc-ip-handling-policy) continue ;;
      esac ;;
  esac
  set -- "$@" "$given"
done

exec env -i PATH=/usr/bin:/bin LANG=C.UTF-8 HOME="$THROWAWAY" "$BROWSER" \\
  "--proxy-server=http://127.0.0.1:$FILTER" '--proxy-bypass-list=<-loopback>' \\
  '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1' \\
  --force-webrtc-ip-handling-policy=disable_non_proxied_udp --webrtc-ip-handling-policy=disable_non_proxied_udp \\
  --disable-quic "$@"
`
}

/** Field 22 of `/proc/<id>/stat`, or undefined when there is no such process. */
function startTimeOf(pid) {
  const text = attempt(() => fs.readFileSync(`/proc/${pid}/stat`, 'latin1'))
  return text?.slice(text.lastIndexOf(')') + 2).split(' ')[19]
}

/** The process that a start script names, or undefined when it names none that lives. */
function livingOwnerOf(file) {
  const stats = attempt(() => fs.lstatSync(file))
  if (!stats?.isFile() || stats.size > MAX_SCRIPT_BYTES) return undefined
  const text = attempt(() => fs.readFileSync(file, 'utf8')) ?? ''
  const [, pid, startedAt] = /^PID='(\d+)'\nSTARTED='(\d+)'$/m.exec(text) ?? []
  return pid !== undefined && startTimeOf(pid) === startedAt ? Number(pid) : undefined
}

// ---- part ----

/** Ends a start that was stopped meanwhile. */
class Stopped extends Error {}

const SYSTEM = Object.freeze({ platform: process.platform, uid: process.getuid?.(), places: BROWSERS, checkMs: CHECK_MS })

/**
 * The browser part of one start of the plugin.
 * @param {object} options
 * @param {object} options.config - of `readConfig`.
 * @param {'off'|'test'} options.mode - of `modeOf`.
 * @param {object|undefined} options.store - without it the artifact part is off, and so is this one.
 * @param {(version: object) => string} options.documentOf - of `createDocumentOf`.
 * @param {string} options.dataRoot - the data folder of DSH.
 * @param {() => number|undefined} options.ownPort - the port of this DSH, once it listens.
 * @param {boolean} [options.isNameTaken] - the artifact part is off because another plugin has its name.
 * @param {(state: object) => void} [options.onState] - told about each new state.
 * @param {object} [options.system] - other facts than those of this computer, for tests.
 * @param {object} [options.make] - other makers of filter and preview server, for tests.
 */
export function createBrowserPart({ config, mode, store, documentOf, dataRoot, ownPort, isNameTaken = false, onState = () => {}, system: given, make = { createProxy, createPreviewServer } }) {
  // A user without a home folder makes `homedir` throw.
  const system = { home: attempt(homedir), ...SYSTEM, ...given }
  const isSwitchedOn = config['browser.enabled']
  const me = { pid: process.pid, startedAt: startTimeOf(process.pid) }
  let current = mode === 'test' ? { state: 'checking' } : isSwitchedOn ? refusedBy(failure('browser-profile')) : { state: 'off' }
  let isStopped = false
  let running
  let testFolder
  let check
  /** What `stop` undoes, the last one first. */
  const undo = []

  function refusedBy({ code, message }) {
    return { state: 'refused', code, message }
  }

  function setState(next) {
    current = Object.freeze(next)
    attempt(() => onState(current))
  }

  const proxy = mode === 'test' ? make.createProxy({
    rules: () => ({ previewPort: preview.port(), allowedPorts: config['browser.allowedPorts'], allowedHosts: config['browser.allowedHosts'], ownPort: attempt(ownPort) }),
  }) : undefined
  const preview = mode === 'test' && store !== undefined ? make.createPreviewServer({ store, documentOf }) : undefined

  /** The value of a step, or the end of the start. */
  function need(result) {
    if (isStopped) throw new Stopped()
    if (result.ok !== true) throw Object.assign(new Error(result.code), { failure: result })
    return result
  }

  /** Start something that has to be stopped again, also when its start fails. */
  async function open(part, what) {
    undo.push(() => part.stop())
    const started = await Promise.resolve().then(() => part.start()).catch(() => undefined)
    // `stop` may have run before the port was open.
    if (isStopped) await part.stop()
    need(started?.ok === true ? ok() : failure('browser-start-failed', { what }))
  }

  /**
   * Run the start script without a page of its own. Its whole process group ends with it,
   * however it ends: by itself, by `timeout` or by `stop`.
   */
  function run(script, args, timeout) {
    return new Promise((done) => {
      const child = execFile(OWN_GROUP, [script, ...args], { cwd: testFolder, timeout, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, encoding: 'utf8' }, (error, output, errors) => done({
        isFine: error === null, output, errors, exitCode: error === null ? 0 : error.code, isLate: error?.killed === true && typeof error.code !== 'string',
      }))
      const endGroup = () => { if (child.pid !== undefined) attempt(() => process.kill(-child.pid, 'SIGKILL')) }
      child.once('exit', endGroup)
      check = () => {
        endGroup()
        child.kill('SIGKILL')
        child.stdout?.destroy()
        child.stderr?.destroy()
        done({ isFine: false, output: '', errors: '' })
      }
    }).finally(() => { check = undefined })
  }

  /** BT-1, BT-37: the script with a home for the browser, and how to take both away. */
  function writeScript(browser) {
    const data = fs.realpathSync(dataRoot)
    const store = join(data, 'dsh-artifacts')
    const folder = join(store, 'run')
    const script = join(folder, 'chromium')
    const home = join(folder, 'home')
    for (const path of [store, folder]) {
      fs.mkdirSync(path, { recursive: true, mode: 0o700 })
      const stats = fs.lstatSync(path)
      if (!stats.isDirectory() || stats.uid !== process.getuid?.() || (stats.mode & 0o077) !== 0) return failure('browser-start-failed', { what: 'the check of the folder for the start script' })
    }
    const owner = livingOwnerOf(script)
    if (owner !== undefined && owner !== me.pid) return failure('browser-busy')
    fs.rmSync(home, { recursive: true, force: true })
    fs.mkdirSync(home, { mode: 0o700 })
    const text = scriptOf({ ...me, port: proxy.port(), browser, testFolder, home })
    const temporary = join(folder, `.chromium-${randomBytes(8).toString('hex')}`)
    try {
      fs.writeFileSync(temporary, text, { mode: 0o700, flag: 'wx' })
      fs.renameSync(temporary, script)
    } finally {
      fs.rmSync(temporary, { force: true })
    }
    undo.push(() => {
      // Another DSH process can have taken the place of an ended one; its files stay.
      if (livingOwnerOf(script) !== me.pid) return
      attempt(() => fs.rmSync(script, { force: true }))
      attempt(() => fs.rmSync(home, { recursive: true, force: true }))
    })
    return ok({ script, home })
  }

  /** BT-36: one empty page, with the sandbox. */
  async function checkBrowser({ script, home }) {
    const { isFine, output, errors, exitCode, isLate } = await run(script, ['--headless', '--disable-gpu', '--no-first-run', `--user-data-dir=${join(home, 'check')}`, '--dump-dom', 'about:blank'], system.checkMs)
    attempt(() => fs.rmSync(join(home, 'check'), { recursive: true, force: true }))
    if (isFine && /<html/i.test(output)) return ok()
    const [, refusal] = /^(browser-[a-z-]+): /.exec(errors) ?? []
    if (exitCode === 1 && Object.hasOwn(SCRIPT_REFUSALS, refusal)) return failure(refusal, SCRIPT_REFUSALS[refusal])
    const isWithoutSandbox = /no usable sandbox|running as root without --no-sandbox|s(?:et)?uid sandbox|failed to move to new namespace/i.test(errors)
    if (isWithoutSandbox) return failure('browser-sandbox-missing')
    if (exitCode === 'ENOENT' && !fs.existsSync(testFolder)) return failure('browser-test-folder', SCRIPT_REFUSALS['browser-test-folder'])
    if (exitCode === 'ENOENT') return failure('browser-start-failed', { what: `the program ${OWN_GROUP} of the package util-linux` })
    const isLibraryMissing = exitCode === 127 && /error while loading shared libraries|cannot open shared object/i.test(errors)
    return failure('browser-start-failed', { why: isLate ? 'timeout' : isLibraryMissing ? 'library' : 'exit' })
  }

  async function begin() {
    if (system.platform !== 'linux' || me.startedAt === undefined) return failure('browser-system')
    if (system.uid === 0) return failure('browser-sandbox-missing', { isRoot: true })
    if (store === undefined) return failure('part-off', { isNameTaken })
    need(await store.place())
    testFolder = need(checkTestFolder(config['browser.testFolder'], { home: system.home, dataRoot })).path
    const browser = need(findBrowser(config['browser.executable'], { testFolder, places: system.places })).path
    await open(proxy, 'the network filter')
    await open(preview, 'the preview server')
    const files = need(writeScript(browser))
    need(await checkBrowser(files))
    const { isFine, output } = await run(files.script, ['--version'], VERSION_MS)
    // Two processes that started in the same moment both wrote the script; the last one has it.
    need(livingOwnerOf(files.script) === me.pid ? ok() : failure('browser-busy'))
    const version = isFine ? visible(output.trim(), 100) : ''
    return ok(version === '' ? {} : { version })
  }

  /** Undo the last step first. Files go at once, because DSH may load the plugin again right away. */
  async function undoAll() {
    const ends = undo.splice(0).reverse().map((step) => { try { return step() } catch { return undefined } })
    await Promise.allSettled(ends)
  }

  return {
    /** Start once; later calls give the same answer. It never throws, and a refusal leaves nothing open. */
    start() {
      if (mode !== 'test') return Promise.resolve(current)
      running ??= begin().catch((error) => error.failure ?? failure('browser-start-failed', { what: 'a step' })).then(async (result) => {
        if (isStopped || !result.ok) await undoAll()
        if (!isStopped) setState(result.ok ? { state: 'on', ...(result.version !== undefined && { version: result.version }) } : refusedBy(result))
        return current
      })
      return running
    },

    /** Take away all that `start` made, also in the middle of it. */
    async stop() {
      isStopped = true
      if (mode === 'test') setState(refusedBy(failure('browser-off')))
      check?.()
      await undoAll()
      await running
      await undoAll()
    },

    /** `{state, code?, message?, version?}`; the state is `off`, `checking`, `on` or `refused`. */
    state: () => current,

    /** BT-21 and BT-33 for the guard. */
    checkFolder: (folder) => (testFolder === undefined ? failure('browser-not-ready') : checkSessionFolder(folder, testFolder)),

    /**
     * BT-28: the address of a version in the preview server. Whoever calls has checked that
     * the artifact belongs to the Session.
     */
    async preview({ id, version }) {
      const notOn = () => (current.state === 'checking' ? failure('browser-not-ready') : { ok: false, code: current.code ?? 'browser-off', message: current.message ?? failure('browser-off').message })
      if (current.state !== 'on') return notOn()
      const read = await store.read({ id, version, withImages: true })
      if (!read.ok) return read
      if (current.state !== 'on') return notOn()
      const url = preview.addressOf({ id, version: read.version })
      return url === undefined ? failure('browser-off') : ok({ id, version: read.version, url })
    },

    /** BT-17: what the filter decided last. */
    decisions: () => attempt(() => proxy?.decisions()) ?? [],
  }
}
