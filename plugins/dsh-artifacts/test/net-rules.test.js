import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decide, isPublicAddress, isSameAddress, parseTarget } from '../src/net-rules.js'

const RULES = Object.freeze({ previewPort: 41000, allowedPorts: [5173, 3080, 4000], allowedHosts: [{ host: 'app.example.com', port: 443 }, { host: 'api.example.com', port: 8443 }], ownPort: 4000 })
/** What the filter does with a text: the code of a refusal, or where it goes. */
const go = (text, rules = RULES, defaultPort = undefined) => {
  const target = parseTarget(text, defaultPort)
  const result = target.ok ? decide(target, rules) : target
  return result.ok ? result.addresses ?? result.name : result.code
}

test('parseTarget reads host and port and nothing else', () => {
  assert.deepEqual(parseTarget('127.0.0.1:5173'), { ok: true, host: '127.0.0.1', port: 5173 })
  assert.deepEqual(parseTarget('App.Example.com', 80), { ok: true, host: 'app.example.com', port: 80 })
  assert.deepEqual(parseTarget('[::1]:1'), { ok: true, host: '::1', port: 1 })
  for (const text of ['app.example.com', 'a:0', 'a:05173', 'a:65536', 'a:99999', 'a:', 'a:+80', 'a:80 ', ' a:80', ':80', '', 'u@127.0.0.1:5173', 'u:p@127.0.0.1:5173', '::1:5173', '[::1:5173',
    '[fe80::1%lo]:80', '[fe80::1%25lo]:80', '127.0.0.1:5173/x', '127.0.0.1:5173\n', '127.0.0.1\\:80', '127.0.0.1%00:80', 'ａ.example:80', undefined, null, 80, {}]) assert.equal(parseTarget(text).code, 'net-denied', String(text))
  assert.ok(Object.keys(parseTarget('x')).includes('message'))
})

test('BT-12: this machine only on the preview address and the listed ports', () => {
  assert.deepEqual(go('127.0.0.1:41000'), ['127.0.0.1'])
  assert.deepEqual(go('127.0.0.1:5173'), ['127.0.0.1'])
  assert.deepEqual(go('localhost:5173'), ['127.0.0.1', '::1'])
  assert.deepEqual(go('LOCALHOST:5173'), ['127.0.0.1', '::1'])
  assert.deepEqual(go('[::1]:5173'), ['::1'])
  for (const text of ['127.0.0.1:5174', '127.0.0.1:22', 'localhost:41000', '[::1]:41000', 'localhost:80']) assert.equal(go(text), 'net-denied', text)
  assert.equal(go('127.0.0.1:41000', { ...RULES, previewPort: undefined }), 'net-denied')
})

test('BT-12: a host only with its port', () => {
  assert.equal(go('app.example.com:443'), 'app.example.com')
  assert.equal(go('api.example.com:8443'), 'api.example.com')
  for (const text of ['app.example.com:80', 'app.example.com:8443', 'api.example.com:443', 'example.com:443', 'x.app.example.com:443', 'app.example.com.evil.test:443', 'evil-app.example.com:443', 'www.google.com:443']) assert.equal(go(text), 'net-denied', text)
})

test('BT-13: another way to write an address is refused and not repaired', () => {
  for (const host of ['127.1', '127.0.1', '2130706433', '0x7f000001', '0x7f.0.0.1', '0177.0.0.1', '127.0.0.01', '127.0.0.1.', 'localhost.', 'x.localhost', 'app.localhost', '0.0.0.0', '0', '127.0.0.2', '10.0.0.1',
    '169.254.169.254', '192.168.0.1', '8.8.8.8', 'localhost6', 'ip6-localhost', '[::]', '[0:0:0:0:0:0:0:1]', '[::0001]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[::127.0.0.1]', '[64:ff9b::7f00:1]', '[2001:4860:4860::8888]']) {
    assert.equal(go(`${host}:5173`), 'net-denied', host)
  }
  assert.equal(go('app.example.com.:443'), 'net-denied')
})

test('BT-15: the port of this DSH and 3080 are refused on this machine even when listed', () => {
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) for (const port of [4000, 3080]) assert.equal(go(`${host}:${port}`), 'net-own-port', `${host}:${port}`)
  assert.equal(go('127.0.0.1:4000', { ...RULES, previewPort: 4000 }), 'net-own-port')
  assert.equal(go('app.example.com:3080', { ...RULES, allowedHosts: [{ host: 'app.example.com', port: 3080 }] }), 'app.example.com', 'the port of another machine')
})

test('BT-15: while the own port is unknown nothing passes', () => {
  for (const ownPort of [undefined, null, '4000', NaN]) for (const text of ['127.0.0.1:41000', '127.0.0.1:5173', 'app.example.com:443', 'evil.test:443']) {
    assert.equal(go(text, { ...RULES, ownPort }), 'browser-dsh-port-unknown', `${ownPort} ${text}`)
  }
})

test('BT-14: each special IPv4 range at its edges', () => {
  const ranges = [['0.0.0.0', '0.255.255.255'], ['10.0.0.0', '10.255.255.255'], ['100.64.0.0', '100.127.255.255'], ['127.0.0.0', '127.255.255.255'], ['169.254.0.0', '169.254.255.255'], ['172.16.0.0', '172.31.255.255'],
    ['192.0.0.0', '192.0.0.255'], ['192.0.2.0', '192.0.2.255'], ['192.88.99.0', '192.88.99.255'], ['192.168.0.0', '192.168.255.255'], ['198.18.0.0', '198.19.255.255'], ['198.51.100.0', '198.51.100.255'], ['203.0.113.0', '203.0.113.255'], ['224.0.0.0', '255.255.255.255']]
  for (const range of ranges) for (const address of range) assert.equal(isPublicAddress(address), false, address)
  for (const address of ['1.0.0.0', '9.255.255.255', '11.0.0.0', '100.63.255.255', '100.128.0.0', '126.255.255.255', '128.0.0.0', '169.253.255.255', '169.255.0.0', '172.15.255.255', '172.32.0.0', '191.255.255.255', '192.0.1.0', '192.0.1.255',
    '192.0.3.0', '192.88.98.255', '192.88.100.0', '192.167.255.255', '192.169.0.0', '198.17.255.255', '198.20.0.0', '198.51.99.255', '198.51.101.0', '203.0.112.255', '203.0.114.0', '223.255.255.255']) assert.equal(isPublicAddress(address), true, address)
})

test('BT-14: each special IPv6 range at its edges', () => {
  for (const address of ['::', '::1', '1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', '4000::', '2001::', '2001:1ff:ffff::', '2001:db8::', '2001:db8:ffff:ffff::1', '2002::', '2002:7f00:1::', '2002:ffff::', '3fff::', '3fff:fff:ffff::',
    '64:ff9b::808:808', 'fc00::1', 'fd00::1', 'fe80::1', 'ff02::1', '::ffff:8.8.8.8', '::ffff:808:808']) assert.equal(isPublicAddress(address), false, address)
  for (const address of ['2000::', '2001:200::', '2001:db7:ffff::', '2001:db9::', '2001:ffff::', '2003::', '3ffe:ffff::', '3fff:1000::', '2001:4860:4860::8888', '2606:4700:4700:0:0:0:0:1111']) assert.equal(isPublicAddress(address), true, address)
})

test('a text that is no plain address is not public', () => {
  for (const text of ['', 'a', '8.8.8', '8.8.8.8.8', '8.8.8.08', '8.8.8.256', '0x8.8.8.8', '134744072', ' 8.8.8.8', '8.8.8.8\n', '2001:4860::1%eth0', '2001:4860:::1', '2001::4860::1', '2001:4860', '2001:4860:0:0:0:0:0:0:1', '1:2:3:4:5:6:7::8',
    '20010:4860::1', '[2001:4860::1]', '2001:4860::1.2.3.4', undefined, null, 8, {}]) assert.equal(isPublicAddress(text), false, String(text))
})

test('two ways to write one address are the same', () => {
  assert.equal(isSameAddress('2001:4860:0:0::1', '2001:4860::0001'), true)
  assert.equal(isSameAddress('2001:4860::A', '2001:4860::a'), true)
  for (const [a, b] of [['8.8.8.8', '8.8.4.4'], ['x', 'x'], ['8.8.8.8', '::808:808'], [undefined, undefined]]) assert.equal(isSameAddress(a, b), false)
})
