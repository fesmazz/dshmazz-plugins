/** BT-36: the sandbox of the browser runs, and without one the part refuses. */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { familyOf, untilReady, wait } from './dsh.mjs'

/** Flags and facts of the browser processes below a DSH process. */
function browserProcesses(pid) {
  return familyOf(pid).flatMap((id) => {
    try {
      const args = fs.readFileSync(`/proc/${id}/cmdline`, 'utf8').split(/[\0 ]/)
      const status = fs.readFileSync(`/proc/${id}/status`, 'utf8')
      const field = (name) => new RegExp(`^${name}:\\s*(.*)$`, 'm').exec(status)?.[1] ?? ''
      const type = args.find((arg) => arg.startsWith('--type='))?.slice(7)
      return args.some((arg) => arg.startsWith('--user-data-dir=') || arg.startsWith('--type=')) && /chrom/.test(args[0]) ? [{ type: type ?? 'main', args, seccomp: field('Seccomp'), namespaces: field('NSpid').split('\t').length }] : []
    } catch { return [] }
  })
}

export default async function sandbox({ check, leaveOut }, { tests, main, stage }) {
  if (leaveOut('BT-36: page processes run in the sandbox', 'BT-4, BT-10: the flags of the running browser')) return
  await main.browser('navigate', { url: `${stage.app}/` })
  const all = browserProcesses(tests.pid)
  const pages = all.filter(({ type }) => type === 'renderer')
  check('BT-36: page processes run in the sandbox', pages.length > 0 && pages.every(({ seccomp, namespaces }) => seccomp === '2' && namespaces > 1), JSON.stringify(pages.map(({ seccomp, namespaces }) => [seccomp, namespaces])))
  const flags = all.find(({ type }) => type === 'main')?.args ?? []
  check('BT-4, BT-10: the flags of the running browser', !flags.includes('--no-sandbox') && ['--proxy-server=http://127.0.0.1:', '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'].every((flag) => flags.some((arg) => arg.startsWith(flag))), flags.join(' '))
}

/**
 * A copy of the browser at another place: Ubuntu allows user namespaces to the installed one
 * only, and a copy has no helper program with rights of root.
 */
export async function sandboxMissing({ check, held, leaveOut }, { harness, stage, work }) {
  if (leaveOut('BT-36: a browser without a usable sandbox is refused')) return
  const copy = path.join(work, 'browser-copy')
  fs.cpSync(path.dirname(harness.browser), copy, { recursive: true, dereference: true })
  const program = path.join(copy, path.basename(harness.browser))
  const page = (...flags) => {
    try {
      return execFileSync(program, [...flags, '--headless', '--disable-gpu', '--no-first-run', `--user-data-dir=${path.join(work, 'copy-profile')}`, '--dump-dom', 'about:blank'], { timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }).includes('<html')
    } catch { return false }
  }
  // The copy must work without a sandbox and must not with one. Else this machine cannot show it.
  const hasControl = page('--no-sandbox') && !page()
  harness.makeProfile('tests', { hasPlugin: true, patch: harness.patchWith({ 'browser.executable': program }) })
  const tests = await harness.start('tests')
  const session = await tests.open(harness.testFolder)
  const answer = await untilReady(session)
  held('BT-36: a browser without a usable sandbox is refused', { isBroken: hasControl && !(answer.isError && answer.text.includes('browser-sandbox-missing')), hasControl, detail: hasControl ? answer.text : 'on this machine the copy has a sandbox, or does not start at all' })
  if (hasControl) {
    await session.browser('navigate', { url: `${stage.app}/` })
    await wait(500)
    const left = fs.readdirSync('/proc').filter((id) => { try { return /^\d+$/.test(id) && fs.readlinkSync(`/proc/${id}/exe`).startsWith(`${copy}/`) } catch { return false } })
    check('BT-36: and leaves no process', left.length === 0, left.join(' '))
    check('BT-36: and no start script', !fs.existsSync(harness.script))
  }
  await tests.stop()
}
