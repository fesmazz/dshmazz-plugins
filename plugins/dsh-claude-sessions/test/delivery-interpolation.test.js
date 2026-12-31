import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSystemPrompt } from './fakes/dsh.js'
import { importedSession, makeDelivery } from './helpers/delivery.js'

// AC-47: instruction text with `{{...}}` reaches the assembled prompt verbatim
// through the real interpolation rule of DSH, and assembly never throws.

const HOSTILE = ['{{x}}', '{{ a }}', '${{ secrets.A }}', '{{provider}}', '{{}}', '{{ .Values.a }}', 'open {{ and later }}', 'lone {{', '{{{x}}}']
const FILES = { 'work/app/.claude/rules/ci.md': HOSTILE.join('\n') }
const variables = { provider: 'EXPANDED', model: 'EXPANDED' }

/** A `systemPrompt` whose contexts ignore the `interpolate` switch. */
function withoutSwitch() {
  const systemPrompt = createSystemPrompt()
  return { ...systemPrompt, context: ({ interpolate, ...entry }) => systemPrompt.context(entry) }
}

test('instruction text with variable groups arrives verbatim', async (t) => {
  const { tree, open, textFor } = makeDelivery(t, { files: FILES })
  const text = textFor(await open(importedSession(1, tree.project)), variables)
  for (const line of HOSTILE) assert.ok(text.includes(`\n${line}\n`), line)
  assert.ok(!text.includes('EXPANDED'))
})

test('each group alone neither throws nor expands', async (t) => {
  for (const line of HOSTILE) {
    const { tree, open, textFor } = makeDelivery(t, { files: { 'work/app/.claude/rules/ci.md': line } })
    assert.ok(textFor(await open(importedSession(1, tree.project)), variables).includes(line), line)
  }
})

test('control: without the switch the same text stops the assembly', async (t) => {
  const { tree, open, textFor } = makeDelivery(t, { files: FILES, systemPrompt: withoutSwitch() })
  const agent = await open(importedSession(1, tree.project))
  assert.throws(() => textFor(agent, variables), /prompt variable/)
})
