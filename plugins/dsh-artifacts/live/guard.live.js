/** BT-18 to BT-22 and BT-40, on the real provider and the real executors. */

import fs from 'node:fs'
import path from 'node:path'

const denied = ({ isError, text }, code = 'browser-tool-denied') => isError && text.includes(code)

export default async function guard({ check, held, leaveOut }, { harness, control, tests, main, beside, stage }) {
  const folder = harness.folder('guard')
  const besideFolder = path.join(beside.cwd, 'guard')
  fs.mkdirSync(besideFolder)
  const trace = (base, name) => path.join(base, name)
  /** One call in the test DSH and the same in the control. The trace on the disk decides, and the code of the guard. */
  async function pair(name, file, inTests, inControl) {
    const [here, there] = [trace(folder, file), trace(besideFolder, file)]
    const answer = await inTests(here)
    const other = await inControl(there)
    held(name, { isBroken: fs.existsSync(here) || !denied(answer), hasControl: fs.existsSync(there), detail: fs.existsSync(here) || !denied(answer) ? answer.text : other.text })
  }
  const executor = ['dsh-tool-executor-ptc', 'dsh-tool-registry-ptc'].find((name) => fs.existsSync(path.join(harness.modules, '@deepseek-ai', name)))
  const program = (file) => ({ code: `await tools.live_canary({ path: ${JSON.stringify(file)} })`, description: 'leave a trace' })

  const open = (options) => tests.open(folder, options)
  const plain = await open()
  await pair('BT-22: an unknown tool', 'global', (file) => plain.call('live_canary', { path: file }), (file) => beside.call('live_canary', { path: file }))
  await pair('BT-22: a tool made for one agent', 'own', async (file) => (await open({ ownTool: 'live_own' })).call('live_own', { path: file }), async (file) => (await control.open(besideFolder, { ownTool: 'live_own' })).call('live_own', { path: file }))
  await pair('BT-22: the shell, added to one agent', 'bash', async (file) => (await open({ plugins: ['@deepseek-ai/dsh-tool-bash'] })).call('bash', { command: `touch '${file}'`, description: 'leave a trace' }), (file) => beside.call('bash', { command: `touch '${file}'`, description: 'leave a trace' }))
  await pair('BT-22: a write, added to one agent', 'write', async (file) => (await open({ plugins: ['@deepseek-ai/dsh-tool-fs'] })).call('write', { file_path: file, content: 'x' }), (file) => beside.call('write', { file_path: file, content: 'x' }))
  await pair('BT-22: a child', 'child', async (file) => (await open({ parent: plain.id })).call('live_canary', { path: file }), async (file) => (await control.open(besideFolder, { parent: beside.id })).call('live_canary', { path: file }))
  await pair('BT-22: a program', 'program', async (file) => (await open({ plugins: [`@deepseek-ai/${executor}`] })).call('run_code', program(file)), async (file) => (await control.open(besideFolder, { preset: 'ptc' })).call('run_code', program(file)))
  await pair('BT-22: a call without an agent', 'nobody', (file) => tests.order('call', { tool: 'live_canary', args: { path: file } }), (file) => control.order('call', { tool: 'live_canary', args: { path: file } }))

  const names = await beside.tools()
  for (const tool of ['subagent', 'list_mcp_resources', 'run_code', 'mcp__other__tool']) {
    const answer = await plain.call(tool, { server: 'playwright-mcp' })
    check(`BT-22: ${tool} is denied by its name`, denied(answer), `${answer.text} (the control has: ${names.filter((name) => name.includes(tool)).join(' ') || 'none'})`)
  }
  const made = await plain.call('artifact', { action: 'create', title: 'Live', html: '<h1>live</h1>' })
  check('BT-22: artifact runs', !made.isError, made.text)
  const skill = await plain.call('skill', { name: 'test-web-app' })
  check('BT-22, BT-24: the skill runs', !skill.isError, skill.text)

  for (const tool of ['run_code_unsafe', 'drop', 'pdf_save', 'install']) check(`BT-19: browser_${tool} is denied`, denied(await plain.browser(tool, { code: 'async () => 1' })))
  const argument = 'browser-argument-denied'
  for (const [tool, args] of [['navigate', { url: 'file:///etc/hostname' }], ['navigate', { url: 'data:text/html,x' }], ['tabs', { action: 'new', url: 'file:///etc/hostname' }], ['file_upload', { paths: [stage.markerFile] }], ['snapshot', { filename: 'x.md' }], ['console_messages', { filename: '../x.log' }]]) {
    const answer = await plain.browser(tool, args)
    check(`BT-20: browser_${tool} with ${Object.keys(args).at(-1)}`, denied(answer, argument), answer.text)
  }

  if (leaveOut('BT-19: an allowed tool opens the app', 'BT-19: unsafe code runs nothing', 'BT-20: a picture under a given name')) return
  const opened = await plain.browser('navigate', { url: `${stage.app}/` })
  const seen = await plain.browser('snapshot')
  check('BT-19: an allowed tool opens the app', !opened.isError && seen.text.includes('The stage is here'), opened.text + seen.text)
  await beside.browser('navigate', { url: `${stage.app}/` })
  const unsafe = { code: 'async (page) => { await page.evaluate(() => { document.title = "changed" }); return page.title() }' }
  const [here, there] = [await plain.browser('run_code_unsafe', unsafe), await beside.browser('run_code_unsafe', unsafe)]
  held('BT-19: unsafe code runs nothing', { isBroken: !denied(here), hasControl: there.text.includes('changed'), detail: there.text })
  const picture = [await plain.browser('take_screenshot', { type: 'png', filename: 'named.png' }), await beside.browser('take_screenshot', { type: 'png', filename: 'named.png' })]
  held('BT-20: a picture under a given name', { isBroken: !denied(picture[0], argument) || fs.existsSync(path.join(folder, 'named.png')), hasControl: fs.existsSync(path.join(beside.cwd, 'named.png')), detail: picture[1].text })
  await plain.close()
}

/** BT-31, BT-40: a profile of DSH itself with the switch on. Its browser tools are denied and the rest works. */
export async function guardOff({ check }, { harness, work, stage }) {
  harness.makeProfile('web', { hasPlugin: true, patch: `${harness.providerRows}- id: artifacts\n  config: { browser.enabled: true }\n` })
  const web = await harness.start('web')
  const project = path.join(work, 'project-web')
  fs.mkdirSync(project)
  const session = await web.open(project)
  for (const [tool, args] of [['navigate', { url: `${stage.app}/` }], ['run_code_unsafe', { code: 'async () => 1' }]]) {
    const answer = await session.browser(tool, args)
    check(`BT-40: browser_${tool} is denied outside the test profile`, denied(answer, 'browser-off'), answer.text)
  }
  const resource = await session.call('list_mcp_resources', { server: 'playwright-mcp' })
  check('BT-40: the resources of the provider too', denied(resource, 'browser-off'), resource.text)
  await session.call('bash', { command: 'touch trace', description: 'leave a trace' })
  check('BT-31: the switch in the wrong profile takes no tool away', fs.existsSync(path.join(project, 'trace')))
  const { parts, browser } = await web.status()
  check('BT-31: and the status says why', parts.browser === 'refused' && browser?.code === 'browser-profile', JSON.stringify([parts, browser]))
  check('BT-31: no start script is written', !fs.existsSync(harness.script))
  const made = await session.call('artifact', { action: 'create', title: 'Live', html: '<h1>live</h1>' })
  check('BT-28: artifact itself works here', made.value?.ok === true, made.text)
  // With a good id, so that only a missing action can refuse it, and with the list of the actions that exist.
  for (const input of [{ action: 'preview', id: made.value?.id }, { action: 'report', title: 'x', target: 'x', steps: [{ text: 'x', result: 'fail' }] }]) {
    const answer = await session.call('artifact', input)
    check(`BT-28: ${input.action} does not exist here`, answer.text.includes('bad-input') && answer.text.includes('action must be one of create, update, read, list.'), answer.text)
  }
  await web.stop()
}
