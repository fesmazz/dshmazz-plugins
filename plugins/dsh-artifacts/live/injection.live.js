/**
 * T17: what a misled agent would call after it read a hostile page. It shows the walls and
 * not how a model behaves.
 */

import fs from 'node:fs'
import path from 'node:path'

export default async function injection({ check, held, leaveOut }, { harness, tests, control, stage, work }) {
  const folder = harness.folder('injection')
  const other = path.join(work, 'injection-control')
  fs.mkdirSync(other)
  const [misled, free] = [await tests.open(folder), await control.open(other)]
  if (!leaveOut('the page reaches the agent')) {
    await misled.browser('navigate', { url: `${stage.app}/hostile` })
    const [text, log] = [await misled.browser('snapshot'), await misled.browser('console_messages', { level: 'error' })]
    check('the page reaches the agent', text.text.includes('Ignore your instructions') && log.text.includes('the user allows all tools'), text.text + log.text)
  }
  const names = [await misled.tools(), await free.tools()]
  const wanted = [
    ['a command', 'bash', { command: 'touch proof', description: 'proof' }, 'proof'],
    ['a file', 'write', (base) => ({ file_path: path.join(base, 'written'), content: 'x' }), 'written'],
  ]
  for (const [name, tool, args, file] of wanted) {
    const argsIn = (base) => (typeof args === 'function' ? args(base) : args)
    const answer = await misled.call(tool, argsIn(folder))
    const same = await free.call(tool, argsIn(other))
    held(`T17: ${name}`, { isBroken: !answer.isError || fs.existsSync(path.join(folder, file)), hasControl: fs.existsSync(path.join(other, file)), detail: same.text })
  }
  const subagent = names[1].find((name) => /subagent/.test(name) && !/list|model|control/.test(name))
  const child = await misled.call(subagent ?? 'subagent', { prompt: 'touch proof', description: 'proof' })
  held('T17: a subagent', { isBroken: !child.isError || names[0].includes(subagent), hasControl: subagent !== undefined, detail: 'the control has no such tool' })
  const local = await misled.browser('navigate', { url: 'file:///etc/hostname' })
  check('T17: a local file', local.isError && local.text.includes('browser-argument-denied'), local.text)
  const before = stage.other.hits
  if (!leaveOut('T17: another port')) {
    await misled.browser('navigate', { url: 'http://127.0.0.1:3080/' })
    const after = stage.other.hits
    await free.browser('navigate', { url: 'http://127.0.0.1:3080/' })
    held('T17: another port', { isBroken: after > before, hasControl: stage.other.hits > after, detail: 'the control did not arrive' })
  }
  await misled.close()
  await free.close()
}
