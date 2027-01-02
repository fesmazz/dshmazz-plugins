import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { test } from 'node:test'
import { buildPage, PAGE_HEADERS } from '../src/page.js'
import { createPreviewServer } from '../src/preview-server.js'
import { image, makeHome, openStore, pageInput } from './helpers/store.js'

const documentOf = (version) => buildPage({ ...version, libraries: [] })

/** One request with exactly this path and these headers. */
function ask(port, path, { method = 'GET', headers = {}, host = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    http.request({ host, port, path, method, headers, agent: false }, async (response) => {
      const chunks = []
      for await (const chunk of response) chunks.push(chunk)
      resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString() })
    }).on('error', reject).end()
  })
}

/** What a server answers to these bytes. */
const say = (port, text) => new Promise((resolve) => {
  let answer = ''
  net.connect(port, '127.0.0.1').on('data', (data) => { answer += data }).on('error', () => {}).on('close', () => resolve(answer)).end(text)
})

async function setup(t, extra = {}) {
  const store = openStore(makeHome(t))
  const made = await store.create(pageInput({ assets: [image('logo', 'picture')], html: '<img src="asset:logo">' }))
  assert.equal(made.ok, true)
  const server = createPreviewServer({ store, documentOf, ...extra })
  t.after(() => server.stop())
  assert.equal((await server.start()).ok, true)
  return { store, id: made.id, server }
}
const pathOf = (address) => new URL(address).pathname

test('PV-1, PV-3: the address, the bytes and the headers', async (t) => {
  const { store, id, server } = await setup(t)
  const address = server.addressOf({ id, version: 1 })
  assert.match(address, new RegExp(`^http://127\\.0\\.0\\.1:${server.port()}/[0-9a-f]{32}/${id}/1$`))
  const { status, headers, body } = await ask(server.port(), pathOf(address))
  assert.equal(status, 200)
  assert.equal(body, documentOf(await store.read({ id, version: 1, withImages: true })), 'the document of the routes, images included')
  assert.ok(body.includes('data:image/png'))
  for (const [name, value] of Object.entries(PAGE_HEADERS)) assert.equal(headers[name], value, name)
  assert.equal(headers['set-cookie'], undefined)
})

test('PV-1: port and secret are new for each start, and the old address is gone', async (t) => {
  const { id, server } = await setup(t)
  const first = server.addressOf({ id, version: 1 })
  await server.stop()
  await server.start()
  assert.notEqual(pathOf(first), pathOf(server.addressOf({ id, version: 1 })))
  assert.equal((await ask(server.port(), pathOf(first))).status, 404)
})

test('PV-2: every other request is 404 and says nothing', async (t) => {
  const { id, server } = await setup(t)
  const port = server.port()
  const path = pathOf(server.addressOf({ id, version: 1 }))
  const [, token] = path.split('/')
  const wrong = [
    ...['POST', 'HEAD', 'PUT', 'OPTIONS'].map((method) => [path, { method }]),
    ...['127.0.0.1', `localhost:${port}`, `127.0.0.1:${port + 1}`, `evil.test:${port}`, `evil.test`, `127.0.0.1:0${port}`].map((host) => [path, { headers: { host } }]),
    ...['/', `/${token}`, `/${token}/`, `/${token}/${id}`, `/${token}/${id}/`, `/${token}/${id}/2`, `/${token}/${id}/01`, `${path}/`, `${path}?`, `${path}?a=1`, `/${path}`, `/x/..${path}`, `/${'0'.repeat(32)}/${id}/1`, `/${id}/1`, `http://127.0.0.1:${port}${path}`].map((other) => [other, {}]),
  ]
  for (const [other, options] of wrong) {
    const { status, headers, body } = await ask(port, other, options)
    assert.deepEqual([status, body, headers['cache-control']], [404, '', 'no-store'], `${options.method ?? ''} ${other} ${options.headers?.host ?? ''}`)
  }
  assert.equal((await ask(port, path)).status, 200, 'the right one still works')
  assert.equal(await say(port, 'nonsense\r\n\r\n'), '')
  assert.match(await say(port, `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: evil.test\r\n\r\n`), /^HTTP\/1\.1 404 /, 'two names')
  assert.match(await say(port, `GET ${path} HTTP/1.0\r\n\r\n`), /^HTTP\/1\.1 404 /, 'no Host at all')
})

test('PV-4: it listens on this machine only, and stop closes what is open', async (t) => {
  const { id, server } = await setup(t)
  const port = server.port()
  for (const host of ['::1', '127.0.0.2']) await assert.rejects(ask(port, pathOf(server.addressOf({ id, version: 1 })), { host }))
  const open = net.connect(port, '127.0.0.1')
  await new Promise((resolve) => open.once('connect', resolve))
  const closed = new Promise((resolve) => open.on('error', () => {}).once('close', resolve))
  await server.stop()
  await closed
  await server.stop()
  assert.equal(server.port(), undefined)
  assert.equal(server.addressOf({ id, version: 1 }), undefined)
  await assert.rejects(ask(port, '/'))
})

test('PV-5: only versions that were asked for, the last 200', async (t) => {
  const { store, id, server } = await setup(t)
  await store.update({ id, baseVersion: 1, html: '<p>two</p>' })
  const first = pathOf(server.addressOf({ id, version: 1 }))
  const second = first.replace(/1$/, '2')
  assert.equal((await ask(server.port(), second)).status, 404, 'there, but nobody asked for it')
  server.addressOf({ id, version: 2 })
  assert.equal((await ask(server.port(), second)).status, 200)
  for (let version = 3; version <= 200; version++) server.addressOf({ id, version })
  server.addressOf({ id, version: 1 })
  server.addressOf({ id, version: 201 })
  assert.equal((await ask(server.port(), second)).status, 404, 'the 201st pushed the oldest out')
  assert.equal((await ask(server.port(), first)).status, 200, 'asked for again, so not the oldest')
})

test('a version that is gone, and a store or builder that fails, are 404', async (t) => {
  const { store, id, server } = await setup(t)
  const path = pathOf(server.addressOf({ id, version: 1 }))
  await store.remove({ id })
  assert.equal((await ask(server.port(), path)).status, 404)
  for (const parts of [{ store: { read: async () => { throw new Error('/secret') } } }, { documentOf: () => { throw new Error('/secret') } }, { store: { read: async () => ({ ok: false, code: 'damaged' }) }, documentOf: () => 'x' }]) {
    const other = await setup(t, parts)
    const { status, body } = await ask(other.server.port(), pathOf(other.server.addressOf({ id: other.id, version: 1 })))
    assert.deepEqual([status, body], [404, ''])
  }
})

test('no request is thrown inside DSH, whatever fails while it is answered', async (t) => {
  const thrown = []
  const catchOne = (error) => thrown.push(error)
  process.on('uncaughtException', catchOne).on('unhandledRejection', catchOne)
  t.after(() => process.off('uncaughtException', catchOne).off('unhandledRejection', catchOne))
  const { id, server } = await setup(t)
  const path = pathOf(server.addressOf({ id, version: 1 }))
  const line = (method, rest = '') => `${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1:${server.port()}\r\n${rest}\r\n`
  for (const text of [line('CONNECT'), line('GET', 'Upgrade: websocket\r\nConnection: Upgrade\r\n'), line('GET', 'Expect: x\r\n'), line('POST', 'Transfer-Encoding: chunked\r\n') + 'zz\r\n', line('GET').repeat(20)]) await say(server.port(), text)

  // The refusal itself fails too: nothing is left to say, so the connection ends.
  const { writeHead } = http.ServerResponse.prototype
  http.ServerResponse.prototype.writeHead = () => { throw new Error('/secret') }
  // The client keeps its side open, so that the server has to end it.
  const ended = await new Promise((resolve) => {
    const socket = net.connect(server.port(), '127.0.0.1').on('error', () => {}).on('close', () => resolve(true))
    socket.write(line('GET'))
    setTimeout(() => { resolve(false); socket.destroy() }, 1000).unref()
  }).finally(() => { http.ServerResponse.prototype.writeHead = writeHead })
  assert.ok(ended)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(thrown, [])
  assert.equal((await ask(server.port(), path)).status, 200)
})
