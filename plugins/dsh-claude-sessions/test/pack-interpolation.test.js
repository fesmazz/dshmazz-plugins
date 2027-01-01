import { test } from 'node:test'
import assert from 'node:assert/strict'
import { instructionText, escapeInterpolation } from '../src/notice-template.js'
import { createSystemPrompt, interpolatePrompt } from './fakes/dsh.js'
import { importedSession, makeDelivery } from './helpers/delivery.js'

// instructions-and-settings, criterion 12a: every part of the pack reaches the
// prompt literally, and the escape works on a DSH without the switch.

const GROUPS = 'a {{x}} b {{ a }} c ${{ secrets.A }} d {{provider}} e'
const FILES = {
  'work/CLAUDE.md': `ancestor ${GROUPS}`,
  'work/app/CLAUDE.md': '@docs/part.md',
  'work/app/docs/part.md': `import ${GROUPS}`,
  'work/app/.claude/rules/r.md': `rule ${GROUPS}`,
  'owner/.claude/CLAUDE.md': `user ${GROUPS}\nunterminated {{`,
}
const variables = { provider: 'EXPANDED' }

function promptWithoutSwitch() {
  const systemPrompt = createSystemPrompt()
  return { ...systemPrompt, context: ({ interpolate, ...entry }) => systemPrompt.context(entry) }
}

test('user, ancestor, imported and rule text is literal', async (t) => {
  const { tree, open, textFor } = makeDelivery(t, { files: FILES })
  const text = textFor(await open(importedSession(1, tree.project)), variables)
  for (const kind of ['user', 'ancestor', 'import', 'rule']) assert.ok(text.includes(`${kind} ${GROUPS}`), kind)
  assert.match(text, /^unterminated \{\{$/m)
})

test('control: without the switch and without the escape the assembly throws', async (t) => {
  const { tree, open, textFor } = makeDelivery(t, { files: FILES, systemPrompt: promptWithoutSwitch() })
  const agent = await open(importedSession(1, tree.project))
  assert.throws(() => textFor(agent, variables), /prompt variable/)
})

test('the escape keeps the text readable on a DSH without the switch', async (t) => {
  const { tree, open, textFor } = makeDelivery(t, { files: FILES, systemPrompt: promptWithoutSwitch(), services: { hasInterpolationSwitch: false } })
  const text = textFor(await open(importedSession(1, tree.project)), variables)
  assert.ok(text.includes('rule a { {x}} b { { a }} c ${ { secrets.A }} d { {provider}} e'))
  assert.ok(!text.includes('EXPANDED'))
})

test('no text can form a group after the escape', () => {
  for (const text of ['{{x}}', '{{{x}}}', '{{{{x}}}}', '{ {x}}', '\uff5b\uff5bx\uff5d\uff5d', '{{', '']) {
    const pack = { ignored: [], sections: [{ kind: 'rule', origin: 'rule file {{x}}', relPath: '{{y}}', text }] }
    const escaped = escapeInterpolation(instructionText(pack))
    assert.equal(interpolatePrompt(escaped, {}, 'context', 't'), escaped, text)
  }
})
