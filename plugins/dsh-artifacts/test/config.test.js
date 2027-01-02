import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FIXED_LIMITS, readConfig, storeLimits } from '../src/config.js'

const MIB = 1024 * 1024
const DEFAULTS = {
  'artifacts.enabled': true, 'artifacts.maxVersionMiB': 5, 'artifacts.maxVersions': 50, 'artifacts.maxStoreMiB': 500,
  'browser.enabled': false, 'computer.enabled': false,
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
