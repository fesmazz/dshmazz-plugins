import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { test } from 'node:test'
import { createProxy } from '../src/proxy.js'

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const PUBLIC = '203.0.114.5'

/** A listener for the test. @returns its port. */
async function listen(t, server, host = '127.0.0.1') {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, host, resolve))
  t.after(() => { server.closeAllConnections?.(); server.close() })
  return server.address().port
}

/** An app that notes what it gets. `?status` of `/to` leads elsewhere. */
async function startApp(t, handle) {
  const seen = []
  const server = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    seen.push({ method: request.method, url: request.url, headers: request.headers, raw: request.rawHeaders, body: Buffer.concat(chunks).toString() })
    if (handle) return handle(request, response)
    return response.end('app')
  })
  server.on('upgrade', (request, socket) => { seen.push({ upgrade: true }); socket.end('HTTP/1.1 101 x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n') })
  return { seen, server, port: await listen(t, server) }
}

async function startProxy(t, rules = {}, parts = {}) {
  const all = { previewPort: undefined, allowedPorts: [], allowedHosts: [], ownPort: 1, ...rules }
  const proxy = createProxy({ rules: () => all, ownAddresses: () => ['127.0.0.1'], resolve: async () => { throw new Error('no name is looked up') }, ...parts })
  t.after(() => proxy.stop())
  assert.equal((await proxy.start()).ok, true)
  return proxy
}

/** Send bytes to the filter and collect what comes until the end. */
function talk(port, text, { isEnded = false } = {}) {
  const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true })
  let answer = ''
  const closed = new Promise((resolve) => socket.on('error', () => {}).on('data', (data) => { answer += data.toString('latin1') }).on('end', () => socket.end()).once('close', () => resolve(answer)))
  socket.write(text)
  if (isEnded) socket.end()
  return { socket, closed, soFar: () => answer }
}
const say = (proxy, text, options) => talk(proxy.port(), text, options).closed
const get = (proxy, url, extra = '') => say(proxy, `GET ${url} HTTP/1.1\r\nHost: ${url.split('/')[2] ?? 'x'}\r\n${extra}Connection: close\r\n\r\n`)
const statusOf = (answer) => Number(/^HTTP\/1\.1 (\d{3})/.exec(answer)?.[1])
const bodyOf = (answer) => answer.slice(answer.indexOf('\r\n\r\n') + 4)
const plain = (proxy) => proxy.decisions().map(({ decision, host, port, code }) => [decision, host, port, code].filter((part) => part !== undefined).join(' '))

async function assertRefused(proxy, answer, code) {
  assert.deepEqual([statusOf(answer), bodyOf(answer)], [403, code])
  assert.equal(proxy.decisions().at(-1).code, code)
}

test('BT-11: a request in absolute form reaches a listed port, with its body and its path', async (t) => {
  const app = await startApp(t)
  const proxy = await startProxy(t, { allowedPorts: [app.port] })
  const answer = await say(proxy, `POST http://127.0.0.1:${app.port}/a?b=1 HTTP/1.1\r\nHost: 127.0.0.1:${app.port}\r\nContent-Length: 3\r\nConnection: close\r\n\r\nabc`)
  assert.equal(statusOf(answer), 200)
  assert.match(answer, /app/)
  await say(proxy, `PUT http://127.0.0.1:${app.port} HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\nde\r\n0\r\n\r\n`)
  await say(proxy, `POST http://127.0.0.1:${app.port}?q HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`)
  assert.deepEqual(app.seen.map(({ method, url, body }) => [method, url, body]), [['POST', '/a?b=1', 'abc'], ['PUT', '/', 'de'], ['POST', '/?q', '']])
  assert.equal(app.seen[2].headers['content-length'], '0')
  assert.deepEqual(plain(proxy), Array(3).fill(`allowed 127.0.0.1 ${app.port}`))
})

test('BT-11, BT-12: every other form and target is refused, and the app hears nothing', async (t) => {
  const app = await startApp(t)
  const other = await startApp(t)
  const proxy = await startProxy(t, { allowedPorts: [app.port] })
  for (const url of [`http://127.0.0.1:${other.port}/`, `http://user@127.0.0.1:${app.port}/`, `http://127.1:${app.port}/`, `http://0.0.0.0:${app.port}/`, `http://x.localhost:${app.port}/`, `http://[::ffff:127.0.0.1]:${app.port}/`, `http://localhost.:${app.port}/`,
    'http://127.0.0.1/', 'http://www.google.com/', `https://127.0.0.1:${app.port}/`, `ftp://127.0.0.1:${app.port}/`, '/', '*', `//127.0.0.1:${app.port}/`]) {
    await assertRefused(proxy, await get(proxy, url), 'net-denied')
  }
  for (const url of [`http:/127.0.0.1:${app.port}/`, `http://127.0.0.1:${app.port}\\@evil.test/`]) assert.equal(await get(proxy, url), '', 'no request at all')
  for (const target of [`127.0.0.1:${other.port}`, '127.0.0.1', `127.1:${app.port}`, `u@127.0.0.1:${app.port}`, 'www.google.com:443', '192.0.2.1:80']) {
    await assertRefused(proxy, await say(proxy, `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`), 'net-denied')
  }
  assert.deepEqual([app.seen, other.seen], [[], []])
})

test('BT-11: WebSocket works as CONNECT; an Upgrade in absolute form is refused', async (t) => {
  const app = await startApp(t)
  const proxy = await startProxy(t, { allowedPorts: [app.port] })
  const upgrade = 'Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
  await assertRefused(proxy, await say(proxy, `GET http://127.0.0.1:${app.port}/ HTTP/1.1\r\nHost: x\r\n${upgrade}`), 'net-denied')
  assert.deepEqual(app.seen, [])
  const answer = await say(proxy, `CONNECT 127.0.0.1:${app.port} HTTP/1.1\r\nHost: x\r\n\r\nGET / HTTP/1.1\r\nHost: x\r\n${upgrade}`)
  assert.match(answer, /^HTTP\/1\.1 200 [^]*HTTP\/1\.1 101 /)
  assert.deepEqual(app.seen, [{ upgrade: true }])
})

test('each request of one connection is decided by itself', async (t) => {
  const app = await startApp(t)
  const other = await startApp(t)
  const proxy = await startProxy(t, { allowedPorts: [app.port] })
  const line = (port, last = '') => `GET http://127.0.0.1:${port}/ HTTP/1.1\r\nHost: x\r\n${last}\r\n`
  const answer = await say(proxy, line(app.port) + line(other.port) + line(app.port, 'Connection: close\r\n'))
  assert.deepEqual([...answer.matchAll(/HTTP\/1\.1 (\d+)/g)].map(([, status]) => status), ['200', '403'], 'a refusal ends the connection')
  assert.equal(other.seen.length, 0)
})

test('BT-12: a redirect to a refused address is refused when the browser follows it', async (t) => {
  const other = await startApp(t)
  const app = await startApp(t, (request, response) => response.writeHead(302, { location: `http://127.0.0.1:${other.port}/` }).end())
  const proxy = await startProxy(t, { allowedPorts: [app.port] })
  const answer = await get(proxy, `http://127.0.0.1:${app.port}/`)
  assert.equal(statusOf(answer), 302, 'the filter follows nothing by itself')
  await assertRefused(proxy, await get(proxy, /location: (\S+)/i.exec(answer)[1]), 'net-denied')
  assert.equal(other.seen.length, 0)
})

/** Catch connections before they leave: `take(options, socket)` answers true when it took one. */
function catchConnections(t, take) {
  const original = net.Socket.prototype.connect
  net.Socket.prototype.connect = function connect(...args) {
    const [options] = Array.isArray(args[0]) ? args[0] : args
    return take(options, this) ? this : original.apply(this, args)
  }
  t.after(() => { net.Socket.prototype.connect = original })
}

test('BT-13: localhost goes to 127.0.0.1 and then to ::1, each other form only to itself', async (t) => {
  const tried = []
  catchConnections(t, ({ host, port }, socket) => {
    if (port !== 8443) return false
    tried.push(host)
    process.nextTick(() => socket.destroy(new Error('nothing listens')))
    return true
  })
  const proxy = await startProxy(t, { allowedPorts: [8443] })
  for (const [host, expected] of [['localhost', ['127.0.0.1', '::1']], ['127.0.0.1', ['127.0.0.1']], ['[::1]', ['::1']]]) {
    await assertRefused(proxy, await get(proxy, `http://${host}:8443/`), 'net-failed')
    assert.deepEqual(tried.splice(0), expected)
  }
  const app = await startApp(t)
  const other = await startProxy(t, { allowedPorts: [app.port] })
  assert.equal(statusOf(await get(other, `http://localhost:${app.port}/`)), 200)
})

test('BT-15: own port, 3080 and an unknown own port, over the wire', async (t) => {
  const app = await startApp(t)
  const own = await startProxy(t, { allowedPorts: [app.port, 3080], ownPort: app.port })
  await assertRefused(own, await get(own, `http://localhost:${app.port}/`), 'net-own-port')
  await assertRefused(own, await say(own, 'CONNECT [::1]:3080 HTTP/1.1\r\n\r\n'), 'net-own-port')
  const unknown = await startProxy(t, { allowedPorts: [app.port], previewPort: app.port, ownPort: undefined })
  await assertRefused(unknown, await get(unknown, `http://127.0.0.1:${app.port}/`), 'browser-dsh-port-unknown')
  const broken = createProxy({ rules: () => { throw new Error('/secret') } })
  t.after(() => broken.stop())
  await broken.start()
  await assertRefused(broken, await get(broken, `http://127.0.0.1:${app.port}/`), 'net-failed')
  assert.equal(app.seen.length, 0)
})

test('BT-14: one answer that is private or belongs to this machine refuses the name', async (t) => {
  const app = await startApp(t)
  const host = { host: 'app.example.com', port: app.port }
  for (const answers of [['127.0.0.1'], [PUBLIC, '10.0.0.1'], ['10.0.0.1', PUBLIC], [PUBLIC, '::1'], ['::ffff:203.0.114.5'], ['169.254.169.254'], ['fe80::1%eth0'], ['nonsense'],
    [PUBLIC, '203.0.114.9'], ['2600:1:0:0:0:0:0:9']]) {
    const proxy = await startProxy(t, { allowedHosts: [host] }, { resolve: async () => answers, ownAddresses: () => ['127.0.0.1', '203.0.114.9', '2600:1::9'] })
    await assertRefused(proxy, await get(proxy, `http://app.example.com:${app.port}/`), 'net-private-address')
    await assertRefused(proxy, await say(proxy, `CONNECT app.example.com:${app.port} HTTP/1.1\r\n\r\n`), 'net-private-address')
  }
  assert.equal(app.seen.length, 0)
  for (const resolve of [async () => [], async () => { throw new Error('ENOTFOUND') }]) {
    const proxy = await startProxy(t, { allowedHosts: [host] }, { resolve })
    await assertRefused(proxy, await get(proxy, `http://app.example.com:${app.port}/`), 'net-failed')
  }
})

test('BT-14: the connection goes to the address that was checked, and each one is checked again', async (t) => {
  // The name is asked for once for each connection, and the system is never asked again:
  // the net module gets the checked address. An answer that changes is checked anew.
  const answers = [[PUBLIC], ['127.0.0.1']]
  const asked = []
  const connected = []
  catchConnections(t, ({ host, port }, socket) => {
    if (port !== 8443) return false
    connected.push(host)
    process.nextTick(() => socket.destroy(new Error('no network in this test')))
    return true
  })
  const proxy = await startProxy(t, { allowedHosts: [{ host: 'app.example.com', port: 8443 }] }, { resolve: async (name) => { asked.push(name); return answers.shift() } })
  const line = 'CONNECT app.example.com:8443 HTTP/1.1\r\n\r\n'
  await assertRefused(proxy, await say(proxy, line), 'net-failed')
  await assertRefused(proxy, await say(proxy, line), 'net-private-address')
  assert.deepEqual([asked, connected], [['app.example.com', 'app.example.com'], [PUBLIC]])
})

test('BT-16: too many connections, too long headers and a lookup that takes too long are cut off', async (t) => {
  const app = await startApp(t)
  const few = await startProxy(t, { allowedPorts: [app.port] }, { limits: { connections: 2 } })
  const open = [talk(few.port(), 'GET'), talk(few.port(), 'GET')]
  await wait(50)
  assert.equal(await get(few, `http://127.0.0.1:${app.port}/`), '', 'the third')
  for (const { socket } of open) socket.destroy()
  await wait(50)
  assert.equal(statusOf(await get(few, `http://127.0.0.1:${app.port}/`)), 200, 'there is room again')

  const proxy = await startProxy(t, { allowedPorts: [app.port], allowedHosts: [{ host: 'app.example.com', port: 80 }] }, { resolve: () => new Promise(() => {}), limits: { connectMs: 60, headerBytes: 4000 } })
  assert.equal(statusOf(await get(proxy, `http://127.0.0.1:${app.port}/`, `X: ${'a'.repeat(3000)}\r\n`)), 200)
  const before = app.seen.length
  assert.equal(await get(proxy, `http://127.0.0.1:${app.port}/`, `X: ${'a'.repeat(5000)}\r\n`), '')
  assert.equal(app.seen.length, before)
  assert.equal(await get(proxy, 'http://app.example.com/'), '')
  assert.deepEqual(plain(proxy).at(-1), 'refused app.example.com 80 net-limit')
  assert.equal(await say(proxy, 'CONNECT app.example.com:80 HTTP/1.1\r\n\r\n'), '')
})

test('BT-16: a tunnel, a request and a silent client end when nothing moves', async (t) => {
  const hanging = net.createServer((socket) => socket.on('error', () => {}).resume())
  const port = await listen(t, hanging)
  const gone = []
  hanging.on('connection', (socket) => gone.push(new Promise((resolve) => socket.once('close', resolve))))
  const proxy = await startProxy(t, { allowedPorts: [port] }, { limits: { idleMs: 120 } })
  const began = Date.now()
  await Promise.all([
    say(proxy, `CONNECT 127.0.0.1:${port} HTTP/1.1\r\n\r\n`), say(proxy, `GET http://127.0.0.1:${port}/ HTTP/1.1\r\nHost: x\r\n\r\n`), say(proxy, ''),
  ])
  assert.ok(Date.now() - began < 2000)
  assert.equal(gone.length, 2)
  await Promise.all(gone)
})

test('a half-open tunnel still carries the other direction', async (t) => {
  const late = net.createServer({ allowHalfOpen: true }, (socket) => {
    let text = ''
    socket.on('error', () => {}).on('data', (data) => { text += data }).on('end', () => setTimeout(() => socket.end(`got ${text}`), 50))
  })
  const proxy = await startProxy(t, { allowedPorts: [await listen(t, late)] })
  const answer = await say(proxy, `CONNECT 127.0.0.1:${late.address().port} HTTP/1.1\r\n\r\nhello`, { isEnded: true })
  assert.equal(bodyOf(answer), 'got hello')

  // And the other way round: the app has said all, and the client has not.
  const heard = []
  const early = net.createServer({ allowHalfOpen: true }, (socket) => { socket.on('error', () => {}).on('data', (data) => heard.push(String(data))).on('end', () => heard.push('end')).end('bye') })
  const second = await startProxy(t, { allowedPorts: [await listen(t, early)] })
  const socket = net.connect({ port: second.port(), host: '127.0.0.1', allowHalfOpen: true })
  socket.on('error', () => {}).resume().write(`CONNECT 127.0.0.1:${early.address().port} HTTP/1.1\r\n\r\n`)
  await new Promise((resolve) => socket.once('end', resolve))
  await wait(30)
  socket.end('late')
  await new Promise((resolve) => socket.once('close', resolve))
  for (let n = 0; n < 100 && !heard.includes('end'); n++) await wait(10)
  assert.deepEqual(heard, ['late', 'end'])
})

test('a client that goes away ends the connection to the app', async (t) => {
  const closed = []
  const app = net.createServer((socket) => { closed.push(new Promise((resolve) => socket.on('error', () => {}).on('data', () => {}).once('close', resolve))) })
  const port = await listen(t, app)
  const proxy = await startProxy(t, { allowedPorts: [port] })
  for (const line of [`CONNECT 127.0.0.1:${port} HTTP/1.1\r\n\r\n`, `GET http://127.0.0.1:${port}/ HTTP/1.1\r\nHost: x\r\n\r\n`]) {
    const { socket } = talk(proxy.port(), line)
    const before = closed.length
    for (let n = 0; n < 100 && closed.length === before; n++) await wait(10)
    socket.resetAndDestroy()
    await closed.at(-1)
  }
  assert.equal(closed.length, 2)

  const waiting = await startProxy(t, { allowedHosts: [{ host: 'app.example.com', port: 80 }] }, { resolve: () => new Promise(() => {}) })
  const { socket } = talk(waiting.port(), 'GET http://app.example.com/ HTTP/1.1\r\nHost: x\r\n\r\n')
  await wait(50)
  socket.destroy()
  for (let n = 0; n < 100 && waiting.decisions().length === 0; n++) await wait(10)
  assert.deepEqual(plain(waiting), ['refused app.example.com 80 net-failed'], 'a lookup does not go on for nobody')
})

test('BT-39: headers for the filter and for one connection are removed, and nothing is added', async (t) => {
  const app = await startApp(t, (request, response) => response.writeHead(200, ['Proxy-Authenticate', 'Basic', 'Connection', 'X-Hop', 'X-Hop', '1', 'Set-Cookie', 'a=1', 'Set-Cookie', 'b=2']).end('app'))
  const proxy = await startProxy(t, { allowedPorts: [app.port] })
  const answer = await say(proxy, `GET http://127.0.0.1:${app.port}/ HTTP/1.1\r\nHost: evil.test\r\nProxy-Connection: keep-alive\r\nProxy-Authorization: Basic eDp5\r\nX-Kept: 1\r\nX-One: 1\r\nx-two: 1\r\nConnection: close, X-One , X-TWO\r\n\r\n`)
  assert.deepEqual(app.seen[0].raw, ['Host', `127.0.0.1:${app.port}`, 'X-Kept', '1', 'Connection', 'close'], 'Host is the address that was decided on')
  assert.doesNotMatch(answer, /proxy-|x-hop/i)
  assert.match(answer, /Set-Cookie: a=1\r\nSet-Cookie: b=2\r\n/)
})

test('`Connection` cannot hide where a body ends', async (t) => {
  const app = await startApp(t)
  const proxy = await startProxy(t, { allowedPorts: [app.port] })
  const inner = 'GET /hidden HTTP/1.1\r\nHost: x\r\n\r\n'
  await say(proxy, `GET http://127.0.0.1:${app.port}/ HTTP/1.1\r\nHost: x\r\nContent-Length: ${inner.length}\r\nConnection: close, Content-Length\r\n\r\n${inner}`)
  assert.deepEqual(app.seen.map(({ url, body }) => [url, body]), [['/', inner]])
  await say(proxy, `POST http://127.0.0.1:${app.port}/ HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n${inner}`)
  assert.equal(app.seen.length, 1, 'two lengths at once')
})

test('an app that answers nonsense or stops ends one request and not the filter', async (t) => {
  const answers = ['nonsense\r\n\r\n', '', 'HTTP/1.1 200 ok\r\nContent-Length: 10\r\n\r\nabc', 'HTTP/1.1 101 x\r\nUpgrade: y\r\nConnection: Upgrade\r\n\r\n', `HTTP/1.1 200 ok\r\nX: ${'a'.repeat(5000)}\r\n\r\n`]
  const count = answers.length
  const app = net.createServer((socket) => { socket.on('error', () => {}).once('data', () => socket.end(answers.shift())) })
  const port = await listen(t, app)
  const good = await startApp(t)
  const proxy = await startProxy(t, { allowedPorts: [port, good.port] }, { limits: { headerBytes: 4000 } })
  for (let n = 0; n < count; n++) assert.doesNotMatch(await get(proxy, `http://127.0.0.1:${port}/`), /nonsense|aaa|^HTTP\/1.1 101/)
  assert.equal(answers.length, 0)
  assert.equal(statusOf(await get(proxy, `http://127.0.0.1:${good.port}/`)), 200)
})

test('no answer of an app is thrown inside DSH: odd status, reason phrase, headers and 1xx', async (t) => {
  const thrown = []
  const catchOne = (error) => thrown.push(error)
  process.on('uncaughtException', catchOne).on('unhandledRejection', catchOne)
  t.after(() => process.off('uncaughtException', catchOne).off('unhandledRejection', catchOne))
  const body = 'Content-Length: 2\r\n\r\nhi'
  const line = (status, rest = body) => `HTTP/1.1 ${status}\r\n${rest}`
  let reply
  const app = net.createServer((socket) => { socket.on('error', () => {}).once('data', () => { socket.write(reply, 'latin1'); setTimeout(() => socket.end(), 20) }) })
  const port = await listen(t, app)
  const good = await startApp(t)
  const proxy = await startProxy(t, { allowedPorts: [port, good.port] }, { limits: { idleMs: 1000 } })
  const cases = [
    ...['000 x', '050 x', '099 x', '600 x', '999 x'].map((status) => [line(status), 403]),
    ...['200 a\x01b', '200 a\x7fb', '200 a\x00b', '200 \xe9\xff', `200 ${'r'.repeat(9000)}`, '20 x', '2000 x', '-1 x', 'abc x', ''].map((status) => [line(status), undefined]),
    ...['200 secret reason', '200', '599 secret reason'].map((status) => [line(status), Number(status.slice(0, 3))]),
    ...['X: a\x01b', 'X: a\x7fb', 'X: a\x00b', 'X y: 1', ': 1', 'X: \xe9', 'Content-Length: 30', 'Content-Length: +2', 'Transfer-Encoding: chunked', 'Transfer-Encoding: identity', 'Set-Cookie: \x0b'].map((header) => [line('200 a', `${header}\r\n${body}`), undefined]),
    ...[204, 205, 304].map((status) => [line(`${status} a`), status]),
    [line('103 a', `Link: x\r\n\r\n${line('200 b')}`), 200], [line('100 a', `\r\n${line('200 b')}`), 200], [line('199 a', `\r\n${line('000 b')}`), 403],
    [line('101 a', 'Upgrade: x\r\nConnection: upgrade\r\n\r\nhello'), undefined], [line('100 a', '\r\n').repeat(50), undefined],
  ]
  for (const [given, status] of cases) {
    reply = given
    for (const method of ['GET', 'HEAD', 'POST']) {
      const answer = await say(proxy, `${method} http://127.0.0.1:${port}/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`)
      const name = `${method} ${JSON.stringify(given.slice(0, 60))}: ${JSON.stringify(answer.slice(0, 60))}`
      await wait(0)
      assert.deepEqual(thrown, [], name)
      // An answer to HEAD that has a body is broken in itself, and so is a 204 with one.
      if (status !== undefined && (status === 403 || (method !== 'HEAD' && ![204, 304].includes(status)))) assert.equal(statusOf(answer), status, name)
      if (status === 403) assert.equal(proxy.decisions().at(-1).code, 'net-failed', name)
      if (status === 403 && method !== 'HEAD') assert.equal(bodyOf(answer), 'net-failed', name)
      assert.doesNotMatch(answer, /secret reason|rrrr/, name)
    }
  }
  assert.equal(statusOf(await get(proxy, `http://127.0.0.1:${good.port}/`)), 200)
  assert.deepEqual(thrown, [])
})

test('a lookup that fails after its client has gone is thrown nowhere', async (t) => {
  const thrown = []
  const catchOne = (error) => thrown.push(error)
  process.on('unhandledRejection', catchOne)
  t.after(() => process.off('unhandledRejection', catchOne))
  let fail
  const proxy = await startProxy(t, { allowedHosts: [{ host: 'app.example.com', port: 80 }] }, { resolve: () => new Promise((resolve, reject) => { fail = reject }) })
  const { socket } = talk(proxy.port(), 'GET http://app.example.com/ HTTP/1.1\r\nHost: x\r\n\r\n')
  for (let n = 0; n < 100 && fail === undefined; n++) await wait(10)
  socket.destroy()
  for (let n = 0; n < 100 && proxy.decisions().length === 0; n++) await wait(10)
  fail(new Error('late'))
  await wait(20)
  assert.deepEqual(thrown, [])
})

test('BT-17: the last 200 decisions, without path, header or body', async (t) => {
  const proxy = await startProxy(t)
  await get(proxy, 'http://user:secret@bad%20host/secret?secret', 'X: secret\r\n')
  await get(proxy, `http://${'a'.repeat(4000)}/secret`)
  assert.deepEqual(plain(proxy), ['refused bad%20host 0 net-denied', `refused ${'a'.repeat(253)}… 0 net-denied`])
  const [first] = proxy.decisions()
  assert.deepEqual(Object.keys(first).sort(), ['code', 'decision', 'host', 'port', 'time'])
  assert.equal(new Date(first.time).toISOString(), first.time)
  assert.throws(() => { first.host = 'x' }, TypeError)
  for (let n = 0; n < 205; n++) await say(proxy, `CONNECT h${n}.test:443 HTTP/1.1\r\n\r\n`)
  assert.equal(proxy.decisions().length, 200)
  assert.deepEqual([proxy.decisions()[0].host, proxy.decisions().at(-1).host], ['h5.test', 'h204.test'])
  proxy.decisions().length = 0
  assert.equal(proxy.decisions().length, 200, 'the list is a copy')
})

test('it listens on this machine only, and stop closes what is open', async (t) => {
  const app = await startApp(t)
  const proxy = await startProxy(t, { allowedPorts: [app.port] })
  const port = proxy.port()
  for (const host of ['::1', '127.0.0.2']) await assert.rejects(new Promise((resolve, reject) => net.connect(port, host).once('connect', resolve).once('error', reject)), host)
  const tunnel = talk(port, `CONNECT 127.0.0.1:${app.port} HTTP/1.1\r\n\r\n`)
  for (let n = 0; n < 100 && tunnel.soFar() === ''; n++) await wait(10)
  assert.equal(statusOf(tunnel.soFar()), 200)
  await proxy.stop()
  await tunnel.closed
  await proxy.stop()
  assert.deepEqual([proxy.port(), proxy.decisions()], [undefined, []])
  assert.equal((await proxy.start()).ok, true, 'it can start again')
  assert.equal(statusOf(await get(proxy, `http://127.0.0.1:${app.port}/`)), 200)
})
