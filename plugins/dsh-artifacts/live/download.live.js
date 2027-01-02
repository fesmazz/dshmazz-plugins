/** BT-21 and BT-33: where files of the browser land. */

import fs from 'node:fs'
import path from 'node:path'
import { wait } from './dsh.mjs'

const filesBelow = (folder) => { try { return fs.readdirSync(folder, { recursive: true }).filter((file) => fs.statSync(path.join(folder, file)).isFile()) } catch { return [] } }
const isDownload = (file) => /live-download/.test(file)

export default async function download({ check, held, leaveOut }, { harness, tests, control, beside, stage, work }) {
  const navigate = (session, place) => session.browser('navigate', { url: `${stage.app}${place}` })

  const outside = await tests.open(beside.cwd)
  const answer = await navigate(outside, '/')
  check('BT-33: a Session outside the test folder gets no browser', answer.isError && answer.text.includes('browser-test-folder'), answer.text)

  /** A folder whose output folder is a link that leads out. */
  const linkedIn = (folder, name) => { const target = path.join(work, name); fs.mkdirSync(target); fs.symlinkSync(target, path.join(folder, '.playwright-mcp')); return target }
  const folder = harness.folder('linked')
  const target = linkedIn(folder, 'outside-tests')
  const linked = await tests.open(folder)
  const refused = await navigate(linked, '/')
  check('BT-21: an output folder that is a link is refused', refused.isError && refused.text.includes('browser-output-folder'), refused.text)

  const fullFolder = harness.folder('full')
  const output = path.join(fullFolder, '.playwright-mcp')
  fs.mkdirSync(output)
  for (let n = 0; n <= 1000; n++) fs.writeFileSync(path.join(output, `f${n}`), '')
  const full = await tests.open(fullFolder)
  const over = await navigate(full, '/')
  check('BT-21: over the limit the next call is denied', over.isError && over.text.includes('browser-output-folder'), over.text)
  fs.rmSync(path.join(output, 'f0'))
  const under = await navigate(full, '/')
  check('BT-21: at the limit the guard lets it pass', !under.text.includes('browser-output-folder'), under.text)

  if (leaveOut('BT-21: nothing is written through the link', 'BT-33: downloads land only in the test folder')) return
  const controlFolder = path.join(work, 'linked-control')
  fs.mkdirSync(controlFolder)
  const controlTarget = linkedIn(controlFolder, 'outside-control')
  const other = await control.open(controlFolder)
  await navigate(other, '/')
  await other.browser('take_screenshot', { type: 'png' })
  held('BT-21: nothing is written through the link', { isBroken: filesBelow(target).length > 0, hasControl: filesBelow(controlTarget).length > 0, detail: filesBelow(target).join(' ') })

  const place = harness.folder('download')
  const session = await tests.open(place)
  await navigate(session, '/download/tests/x')
  await wait(2500)
  await session.browser('snapshot')
  const inside = filesBelow(place).filter(isDownload)
  const elsewhere = filesBelow(work).filter((file) => isDownload(file) && !path.join(work, file).startsWith(`${place}/`))
  held('BT-33: downloads land only in the test folder', { isBroken: elsewhere.length > 0 || inside.some((file) => !file.startsWith('.playwright-mcp/')), hasControl: inside.length > 0, detail: [...inside, ...elsewhere].join(' ') || 'no download arrived' })
  const after = await session.browser('snapshot')
  check('a folder with downloads still works', !after.isError, after.text)
  for (const one of [other, session, full, linked, outside]) await one.close()
}
