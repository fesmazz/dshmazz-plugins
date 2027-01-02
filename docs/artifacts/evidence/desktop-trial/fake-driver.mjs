// A stand-in for the driver, to try trial.mjs without a desktop. It proves nothing about the driver.
import fs from 'node:fs'
import readline from 'node:readline'
const log = (app, line) => fs.appendFileSync(`${process.env.FAKE_OUT ?? '/tmp/fake-out'}/${app}.jsonl`, `${JSON.stringify({ at: Date.now(), ...line })}\n`)
const tool = (name) => ({ name, description: name, inputSchema: { type: 'object', additionalProperties: true } })
const answer = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
const done = (id, structuredContent, more = []) => answer(id, { content: [{ type: 'text', text: 'ok' }, ...more], structuredContent })
readline.createInterface({ input: process.stdin }).on('line', (text) => {
  const { id, method, params } = JSON.parse(text)
  if (method === 'initialize') answer(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0' } })
  else if (method === 'tools/list') answer(id, { tools: ['list_windows', 'get_window_state', 'click', 'type_text', 'drag'].map(tool) })
  else if (method === 'tools/call') {
    const app = params.arguments.pid === 2 ? 'electron' : 'gtk'
    if (params.name === 'list_windows') done(id, { windows: [{ pid: 1, window_id: 1, title: 'Trial GTK', bounds: { x: 0, y: 0 } }, { pid: 2, window_id: 2, title: 'Trial Electron', bounds: { x: 0, y: 0 } }] })
    else if (params.name === 'get_window_state') done(id, { elements: [{ role: 'push button', label: 'Press me', element_token: 'a', frame: { x: 1, y: 1, w: 4, h: 4 } }, { role: 'text', label: 'Your name', element_token: 'b' }] }, [{ type: 'image', mimeType: 'image/png', data: fs.readFileSync(process.env.FAKE_PICTURE ?? '/tmp/fake-out/green.png').toString('base64') }])
    else if (params.name === 'click') { log(app, { event: 'click' }); done(id, {}) }
    else if (params.name === 'type_text') { log(app, { event: 'text', value: 'Ana' }); done(id, {}) }
    else { let n = 0; const timer = setInterval(() => { log('gtk', { event: 'move' }); if (++n > 80) { clearInterval(timer); done(id, {}) } }, 100) }
  }
  else if (id !== undefined) process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'unknown method' } })}\n`)
}).on('close', () => process.exit(0))
