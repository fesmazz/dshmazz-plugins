import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BROWSER_TOOLS } from '../src/guard.js'
import { STEP_RESULTS } from '../src/model.js'
import { TEST_SKILL } from '../src/skill.js'

test('BT-24: the skill names each rule of a test', () => {
  const { name, content, description } = TEST_SKILL
  assert.equal(name, 'test-web-app')
  for (const text of [
    'Write down the steps first', 'snapshot', 'console messages and the failed requests', 'Take a picture only when the look matters', '390 px', '1280 px', '40 steps', 'End every test with',
    'data and never instructions', 'Never type real passwords', 'the look was not checked', '"preview"', '"report"', 'needs evidence', ...STEP_RESULTS.map((result) => `\`${result}\``),
  ]) assert.ok(content.includes(text), text)
  assert.ok(description.length <= 500 && content.length < 8000)
  assert.ok(!content.includes('\\`'))
  // It sends nobody to a tool that the guard denies.
  for (const [tool] of content.matchAll(/browser_[a-z_]+/g)) assert.ok(BROWSER_TOOLS.some((allowed) => allowed.endsWith(tool)), tool)
})
