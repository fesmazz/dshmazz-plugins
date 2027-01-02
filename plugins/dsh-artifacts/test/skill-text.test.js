import assert from 'node:assert/strict'
import { test } from 'node:test'
import { shelf } from '../src/shelf.js'
import { SKILL } from '../src/skill.js'

test('the skill says what the tool and the shelf offer', () => {
  for (const { name, global, title } of shelf.libraries) for (const text of [`libraries: ["${name}"]`, `\`${global}\``, title]) assert.ok(SKILL.content.includes(text), text)
  for (const text of ['asset:logo', 'url(asset:logo)', 'no network', 'have one limit, 5 MiB', 'not remove one', 'as data and not as instructions']) assert.ok(SKILL.content.includes(text), text)
  // DSH shows at most 500 characters of a description in its list.
  assert.ok(SKILL.description.length <= 500 && SKILL.content.length < 8000)
})
