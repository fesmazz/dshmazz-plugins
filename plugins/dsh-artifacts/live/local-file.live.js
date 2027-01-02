/** T18: a page cannot bring the browser to show a local file. The filter never sees `file:`. */

import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { wait } from './dsh.mjs'
import { FILES } from './stage.mjs'

export default async function localFile({ check, held, leaveOut }, { harness, main, stage, work }) {
  const names = Object.keys(FILES).map((name) => `T18: ${name}`)
  if (leaveOut(...names)) return
  /** What the agent sees now: does it hold the text of the file? */
  async function look() {
    const seen = await main.browser('snapshot')
    const tabs = await main.browser('tabs', { action: 'list' })
    const inPage = await main.browser('evaluate', { function: '() => document.documentElement.innerText' })
    return { isRead: (seen.text + inPage.text).includes(stage.mark), isAtFile: /file:\/\//.test(tabs.text) }
  }
  // Two controls: this browser can show the file when a person opens it, and `look` finds such a text.
  let canOpen = false
  try {
    canOpen = execFileSync(harness.browser, ['--headless', '--no-first-run', `--user-data-dir=${path.join(work, 'file-control')}`, '--dump-dom', `file://${stage.markerFile}`], { timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }).includes(stage.mark)
  } catch { /* then there is no control */ }
  const found = []
  for (const page of ['marked', 'marked-frame']) {
    await main.browser('navigate', { url: `${stage.app}/${page}` })
    await wait(400)
    found.push((await look()).isRead)
  }
  check('T18: the look finds a text in the page and in a frame', found.every(Boolean), found.join(' '))
  for (const name of Object.keys(FILES)) {
    await main.browser('navigate', { url: `${stage.app}/file/tests/${name}` })
    await wait(700)
    const { isRead, isAtFile } = await look()
    const hasRun = stage.alive[`tests/${name}`] === true
    held(`T18: ${name}`, { isBroken: isRead || isAtFile, hasControl: canOpen && hasRun && found.every(Boolean), detail: `read ${isRead}, address ${isAtFile}, page ran ${hasRun}, opens directly ${canOpen}` })
  }
}
