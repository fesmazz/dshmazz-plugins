/** Section 3 of the specification: the shipped profile beside a second DSH on the same data folder. */

import fs from 'node:fs'
import path from 'node:path'

/** What a Session of the test profile may show (BT-30). The guard denies most of the last two groups. */
const isExpected = (name) => ['artifact', 'skill', 'ask_user_question'].includes(name) || name.startsWith('mcp__playwright-mcp__')
  || ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'].includes(name)
  || name === 'working_directory' || name.startsWith('team_task_')
/** The tool of the probe. */
const isOurs = (name) => name === 'live_canary'

export default async function setup({ check, held, leaveOut }, { harness, control, tests, main, beside, first, isDry }) {
  const [one, two] = [await control.order('facts'), await tests.order('facts')]
  check('two DSH run on one data folder', one.pid !== two.pid && one.profile === 'control' && two.profile === 'tests', JSON.stringify([one, two]))
  const status = await tests.status()
  check('the browser part is on', status.parts.browser === 'on', JSON.stringify(status.browser))
  check('the status names the browser and the lists of the shipped profile', typeof status.browser?.version === 'string' && JSON.stringify([status.browser.allowedPorts, status.browser.allowedHosts]) === '[[5173],[]]', JSON.stringify(status.browser))
  check('no answer of the status has a path or the preview address', !JSON.stringify(status).includes(harness.home) && !JSON.stringify(status).includes(harness.dshHome))
  if (!leaveOut('a browser tool answers')) check('a browser tool answers', !first.isError, first.text)
  if (isDry) check('a browser tool gets through the guard', !/^(?:Error: )?(?:browser|net)-/.test(first.text), first.text)

  const names = (await main.tools()).filter((name) => !isOurs(name))
  const wide = (await beside.tools()).filter((name) => !isExpected(name) && !isOurs(name))
  const extra = names.filter((name) => !isExpected(name))
  held('BT-30: no shell, file, web or subagent tool', { isBroken: extra.length > 0, hasControl: wide.includes('bash') && wide.some((name) => name.includes('subagent')), detail: extra.join(' ') || `the control has: ${wide.join(' ')}` })
  check('BT-30: the tools of a test are there', ['artifact', 'skill', 'ask_user_question', 'mcp__playwright-mcp__browser_navigate'].every((name) => names.includes(name)), names.join(' '))

  // A Session is on the disk once something happened in it.
  const files = (folder) => { try { return fs.readdirSync(path.join(harness.dshHome, folder), { recursive: true }).join('\n') } catch { return '' } }
  const lists = [(await control.order('sessions')).ids, (await tests.order('sessions')).ids]
  const hasControl = lists[0].includes(beside.id) && lists[1].includes(main.id)
  held('BT-30: a test Session is not in the list of the other DSH', { isBroken: lists[0].includes(main.id) || files('sessions').includes(main.id), hasControl, detail: `listed: ${lists[0].length} and ${lists[1].length}` })
  held('BT-30: nor the other way round', { isBroken: lists[1].includes(beside.id) || files('sessions-tests').includes(beside.id), hasControl, detail: `listed: ${lists[0].length} and ${lists[1].length}` })
  check('BT-30: storage is apart', fs.existsSync(path.join(harness.dshHome, 'storages-tests')), 'there is no folder storages-tests')

  const mode = (place) => (fs.statSync(place).mode & 0o777).toString(8)
  check('BT-1: one start script, for this user only', mode(harness.script) === '700' && mode(path.dirname(harness.script)) === '700' && fs.readdirSync(path.dirname(harness.script)).sort().join() === 'chromium,home', fs.readdirSync(path.dirname(harness.script)).join())
}
