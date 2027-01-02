/**
 * A small app with three planted faults, for `report.live.js` and for trying the skill by hand:
 * an error on the console, a request that fails, and a button that does nothing.
 *
 * Alone: node sample-app.mjs [port]   (5173 without one)
 */

import http from 'node:http'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sample shop</title></head><body>
<h1>Sample shop</h1>
<p>In the basket: <output id="count">0</output></p>
<button id="add">Add</button>
<button id="pay">Pay</button>
<p id="stock">Stock is loading</p>
<script>
document.getElementById('add').onclick = () => { const count = document.getElementById('count'); count.textContent = Number(count.textContent) + 1 }
// Fault 1: a button without an effect. Fault 2: an error on the console. Fault 3: a request that fails.
document.getElementById('pay').onclick = () => {}
console.error('sample fault: price list is missing')
fetch('api/stock').then((answer) => { if (answer.ok) document.getElementById('stock').textContent = 'In stock' })
</script></body></html>`

/** Answers below `base`, such as `/sample/`. */
export function sampleApp(request, response, base = '/') {
  const path = request.url.startsWith(base) ? request.url.slice(base.length) : undefined
  if (path === '') return response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PAGE)
  if (path === 'api/stock') return response.writeHead(500, { 'content-type': 'text/plain' }).end('no stock')
  return response.writeHead(404).end()
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] ?? 5173)
  http.createServer((request, response) => sampleApp(request, response)).listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${port}/`))
}
