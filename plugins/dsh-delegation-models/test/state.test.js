import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BUNDLED_RATES } from '../src/rates.js'
import { createStateStore, defaultState, defaultStateDirectory, STATE_VERSION } from '../src/state.js'

function withDirectory(run) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-delegation-models-'))
  try {
    return run(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test('an in-memory store starts from the default state', () => {
  const store = createStateStore(undefined)
  assert.equal(store.path, undefined)
  assert.deepEqual(store.read(), defaultState())
})

test('a directory store persists and merges writes', () => {
  withDirectory((directory) => {
    const store = createStateStore(directory)
    assert.equal(store.read().version, STATE_VERSION)
    store.write({ profiles: { 'lead::orchestration': { provider: 'p', model: 'm' } } })
    store.write({ defaultProfile: 'lead::orchestration' })

    const reopened = createStateStore(directory)
    const state = reopened.read()
    assert.equal(state.defaultProfile, 'lead::orchestration')
    assert.equal(state.profiles['lead::orchestration'].model, 'm')
    assert.equal(state.rates.models.length, BUNDLED_RATES.models.length)
  })
})

test('a corrupt file falls back to the default state', () => {
  withDirectory((directory) => {
    const store = createStateStore(directory)
    store.write({ defaultProfile: 'x' })
    writeFileSync(store.path, '{not json', 'utf8')
    assert.deepEqual(store.read(), defaultState())
    store.write({ defaultProfile: 'y' })
    assert.equal(readFileSync(`${store.path}.unreadable`, 'utf8'), '{not json', 'its text is kept beside the new file')
  })
})

test('clear removes the persisted document', () => {
  withDirectory((directory) => {
    const store = createStateStore(directory)
    store.write({ defaultProfile: 'x' })
    store.clear()
    assert.equal(store.read().defaultProfile, undefined)
  })
})

test('a stored copy of the old snapshot gives way to the new one, a card of the user does not', () => {
  withDirectory((directory) => {
    const store = createStateStore(directory)
    const old = [
      { provider: 'deepseek-account', model: 'deepseek-flash', input: 0.28, cacheRead: 0.028, cacheWrite: 0.28, output: 1.1 },
      { provider: 'deepseek-account', model: 'deepseek-v4-pro', input: 0.55, cacheRead: 0.055, cacheWrite: 0.55, output: 2.2 },
    ]
    store.write({ rates: { ...BUNDLED_RATES, models: old } })
    assert.deepEqual(createStateStore(directory).read().rates, BUNDLED_RATES)
    store.write({ rates: { ...BUNDLED_RATES, models: old.slice(1) } })
    assert.equal(createStateStore(directory).read().rates.models.length, 1)
  })
})

test('the state is in the profile that DSH runs, also when only its service names it', () => {
  const before = process.env.DSH_PROFILE_DIR
  try {
    process.env.DSH_PROFILE_DIR = '/from-env'
    assert.equal(defaultStateDirectory({ dir: '/from-service' }), '/from-service')
    assert.equal(defaultStateDirectory(undefined), '/from-env')
    delete process.env.DSH_PROFILE_DIR
    assert.equal(defaultStateDirectory({ dir: '/from-service' }), '/from-service')
    assert.equal(defaultStateDirectory(undefined), undefined)
  } finally {
    if (before !== undefined) process.env.DSH_PROFILE_DIR = before
  }
})
