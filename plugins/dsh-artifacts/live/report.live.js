/** The three planted faults of the sample app, found by fixed steps, and the report of them as a page. */

import path from 'node:path'
import fs from 'node:fs'
import { wait } from './dsh.mjs'

export default async function report({ check, leaveOut }, { harness, tests, stage }) {
  const session = await tests.open(harness.folder('report'))
  const names = ['the console error is found', 'the failed request is found', 'the button that does nothing is found', 'the report holds the picture', 'the report opens as a page in the test browser']
  const steps = [{ text: 'Open the shop', result: 'pass', evidence: 'The heading is there' }, { text: 'Press Pay', result: 'fail', evidence: 'Nothing changed' }, { text: 'Pay by card', result: 'not-run' }]
  if (leaveOut(...names)) {
    const made = await session.call('artifact', { action: 'report', title: 'Dry report', target: `${stage.app}/sample/`, steps })
    check('BT-41: a report without a browser', made.value?.ok === true, made.text)
    const preview = await session.call('artifact', { action: 'preview', id: made.value?.id })
    check('BT-28: the preview address opens, and only for who knows it', made.value?.ok === true && preview.value?.ok === true && (await fetch(preview.value.url)).status === 200 && (await fetch(new URL('/', preview.value.url))).status === 404, preview.text)
    return
  }
  await session.browser('navigate', { url: `${stage.app}/sample/` })
  await wait(500)
  const log = await session.browser('console_messages', { level: 'error' })
  check(names[0], log.text.includes('sample fault: price list is missing'), log.text)
  const requests = await session.browser('network_requests')
  check(names[1], /\/sample\/api\/stock.*500/.test(requests.text), requests.text)

  const before = (await session.browser('snapshot')).text
  const press = async (label) => {
    const target = new RegExp(`button "${label}"[^\\n]*\\[ref=(\\w+)\\]`).exec(before)?.[1]
    const answer = await session.browser('click', { element: `${label} button`, target })
    await wait(300)
    return answer
  }
  const count = async () => /In the basket: (\d+)/.exec((await session.browser('evaluate', { function: '() => document.body.innerText' })).text)?.[1]
  /** The result alone: the rest of an answer also tells what happened meanwhile. */
  const resultOf = (text) => /### Result\n([^]*?)(?=\n### |$)/.exec(text)?.[1]
  const state = async () => resultOf((await session.browser('evaluate', { function: '() => document.body.innerHTML' })).text)
  // "Add" shows that a press arrives; then a press on "Pay" that changes nothing is a fault of the app.
  const added = await press('Add')
  const counted = await count()
  const still = await state()
  const paid = await press('Pay')
  check(names[2], counted === '1' && !paid.isError && still !== undefined && await state() === still, `${counted} ${added.text} ${paid.text}`)

  const shot = await session.browser('take_screenshot', { type: 'png' })
  const picture = /\.playwright-mcp\/[\w.-]+\.png/.exec(shot.text)?.[0]
  check('BT-26: the answer names the picture', picture !== undefined && fs.existsSync(path.join(session.cwd, picture)), shot.text)
  const made = await session.call('artifact', { action: 'report', title: 'Live report', target: `${stage.app}/sample/`, steps, consoleErrors: ['sample fault: price list is missing'], pictures: picture === undefined ? [] : [{ name: 'shop', path: picture }] })
  check(names[3], made.value?.ok === true && picture !== undefined, made.text)
  const preview = await session.call('artifact', { action: 'preview', id: made.value?.id })
  await session.browser('navigate', { url: String(preview.value?.url) })
  await wait(500)
  const page = (await session.browser('snapshot')).text
  check(names[4], page.includes('Press Pay') && page.includes('Nothing changed') && page.includes('sample fault: price list is missing'), preview.isError ? preview.text : page)
  check('BT-25: the page of the report has a picture', /\bimg\b/.test(page), page)
  await session.close()
}
