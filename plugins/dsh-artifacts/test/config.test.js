import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FIXED_LIMITS, parseHostEntry, readConfig, storeLimits } from '../src/config.js'

const MIB = 1024 * 1024
const DEFAULTS = {
  'artifacts.enabled': true, 'artifacts.maxVersionMiB': 5, 'artifacts.maxVersions': 50, 'artifacts.maxStoreMiB': 500,
  'browser.enabled': false, 'browser.allowedPorts': [], 'browser.allowedHosts': [], 'browser.testFolder': '', 'browser.executable': '', 'computer.enabled': false,
}

test('without settings the defaults hold, with browser and computer off', () => {
  for (const raw of [undefined, null, {}]) assert.deepEqual(readConfig(raw), { config: DEFAULTS, warnings: [] })
  assert.ok(Object.isFrozen(readConfig({}).config))
})

test('settings that are no object give a warning and the defaults', () => {
  for (const raw of ['x', 1, [], true]) {
    const { config, warnings } = readConfig(raw)
    assert.deepEqual(config, DEFAULTS)
    assert.equal(warnings.length, 1)
  }
})

test('a number is taken in its range, both ends included, and refused outside', () => {
  for (const [key, min, max] of [['artifacts.maxVersionMiB', 1, 20], ['artifacts.maxVersions', 5, 200], ['artifacts.maxStoreMiB', 50, 5000]]) {
    for (const value of [min, max]) assert.deepEqual(readConfig({ [key]: value }), { config: { ...DEFAULTS, [key]: value }, warnings: [] })
    for (const value of [min - 1, max + 1, min + 0.5, String(min), NaN, Infinity, -1, null, true, [min]]) {
      const { config, warnings } = readConfig({ [key]: value })
      assert.deepEqual(config, DEFAULTS, `${key} ${value}`)
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], new RegExp(`from ${min} to ${max}`))
    }
  }
})

test('a switch takes only true and false', () => {
  for (const key of ['artifacts.enabled', 'browser.enabled', 'computer.enabled']) {
    for (const value of [true, false]) assert.equal(readConfig({ [key]: value }).config[key], value)
    for (const value of ['true', 1, 0, null, {}]) {
      const { config, warnings } = readConfig({ [key]: value })
      assert.equal(config[key], DEFAULTS[key])
      assert.equal(warnings.length, 1)
    }
  }
})

test('an unknown key is named in one clean line and ignored', () => {
  const { config, warnings } = readConfig({ 'artifacts.maxVersion': 9, browser: { enabled: true }, [`a\nb\u202e${'x'.repeat(500)}`]: 1 })
  assert.deepEqual(config, DEFAULTS)
  assert.equal(warnings.length, 3)
  assert.match(warnings[0], /artifacts\.maxVersion\b/)
  assert.ok(warnings.every((warning) => warning.length < 120 && !/[\n\u202e]/.test(warning)))
  assert.equal(readConfig(Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`k${i}`, i]))).warnings.length, 11)
  assert.deepEqual(readConfig(JSON.parse('{"__proto__": {"browser.enabled": true}}')).config, DEFAULTS)
  assert.deepEqual(readConfig(Object.create({ 'browser.enabled': true })).config, DEFAULTS)
})

test('the limits of the store are bytes and counts', () => {
  assert.deepEqual(storeLimits(readConfig({}).config), { versionBytes: 5 * MIB, versions: 50, storeBytes: 500 * MIB, artifacts: 1000, images: 20 })
  assert.deepEqual(storeLimits(readConfig({ 'artifacts.maxVersionMiB': 1, 'artifacts.maxVersions': 5, 'artifacts.maxStoreMiB': 50 }).config), { versionBytes: MIB, versions: 5, storeBytes: 50 * MIB, artifacts: 1000, images: 20 })
  assert.deepEqual(FIXED_LIMITS, { artifacts: 1000, imagesPerVersion: 20, imageBytes: 5 * MIB, replacementsPerUpdate: 50, readCharacters: 20000, maxReadCharacters: 50000, listRows: 50, maxListRows: 100 })
})

test('BT-35: a host is a plain name with a dot, and a port that is 443 when it is not given', () => {
  const label = 'a'.repeat(63)
  const long = `${label}.${label}.${label}.${'b'.repeat(61)}`
  assert.equal(long.length, 253)
  for (const [text, host, port] of [
    ['example.com', 'example.com', 443], ['Example.COM:8443', 'example.com', 8443], ['a-b.example.com:1', 'a-b.example.com', 1], ['xn--bcher-kva.example:65535', 'xn--bcher-kva.example', 65535],
    ['1.example', '1.example', 443], ['a.1b', 'a.1b', 443], [long, long, 443],
  ]) assert.deepEqual(parseHostEntry(text), { host, port }, text)
  for (const text of [
    '', 'localhost', 'example', '*.example.com', 'example.com.', '.example.com', 'a..b', '-a.example', 'a-.example', 'a.-b', 'a_b.example', `${label}a.example`, `${long}b`,
    '127.0.0.1', '8.8.8.8:53', '0x7f.1', '[::1]', '::1', 'example.1', 'https://example.com', 'example.com/', 'example.com/x', `u${'@'}example.com`, 'example.com:0', 'example.com:65536', 'example.com:080', 'example.com:', 'example.com:1:2',
    ' example.com', 'example.com ', 'example.com\n', 'exam\u212Ale.com', 'b\u00fccher.example', 'a\u3002example', 'a\u0000.example', undefined, null, 1, ['example.com'],
  ]) assert.equal(parseHostEntry(text), undefined, String(text))
})

test('BT-34: a wrong list is empty, and a wrong entry is left out with its place and without its text', () => {
  const ports = Array.from({ length: 20 }, (_, index) => index + 1)
  const { config, warnings } = readConfig({ 'browser.allowedPorts': ports, 'browser.allowedHosts': ['a.example', 'A.example:443', 'a.example:444'] })
  assert.deepEqual([config['browser.allowedPorts'], config['browser.allowedHosts'], warnings], [ports, [{ host: 'a.example', port: 443 }, { host: 'a.example', port: 444 }], []])
  for (const list of [config['browser.allowedPorts'], config['browser.allowedHosts'], config['browser.allowedHosts'][0], readConfig({}).config['browser.allowedPorts']]) assert.ok(Object.isFrozen(list))
  assert.deepEqual(readConfig({ 'browser.allowedPorts': [1, 65535, 1] }).config['browser.allowedPorts'], [1, 65535])
  for (const key of ['browser.allowedPorts', 'browser.allowedHosts']) {
    for (const value of ['5173', 5173, {}, null, true, Array.from({ length: 21 }, () => (key.endsWith('Ports') ? 1 : 'a.example'))]) {
      const read = readConfig({ [key]: value })
      assert.deepEqual([read.config, read.warnings.length], [DEFAULTS, 1], `${key} ${value}`)
    }
    const read = readConfig({ [key]: ['secret', 0, 65536, 1.5, '5173', null, { host: 'a.example', port: 443 }] })
    assert.deepEqual(read.config[key], [])
    assert.equal(read.warnings.length, 7)
    assert.match(read.warnings[0], /entry 1,/)
    assert.ok(!read.warnings.join().includes('secret'))
  }
})

test('a folder or program of the browser part is a full path or empty', () => {
  for (const key of ['browser.testFolder', 'browser.executable']) {
    for (const value of ['', '/opt/a b/chrome', `/${'x'.repeat(4095)}`]) assert.deepEqual(readConfig({ [key]: value }), { config: { ...DEFAULTS, [key]: value }, warnings: [] })
    for (const value of ['x', '~/tests', './x', `/${'x'.repeat(4096)}`, '/a\nb', '/a\u0000', '/a\ud800', 1, null, ['/a']]) {
      const { config, warnings } = readConfig({ [key]: value })
      assert.deepEqual([config, warnings.length], [DEFAULTS, 1], String(value))
    }
  }
})
