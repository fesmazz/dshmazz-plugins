import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { makeCommand } from './helpers/command.js'
import { BODY, plain } from './helpers/service.js'

// ui.md 11: titles, paths and references with hostile content, through the tools and
// the command. Nothing hides in the output and nothing of it reaches the file API.

const HIDDEN_RE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/

/** A store that records every call that gets a reference. */
function watched(t, options = {}) {
  const reached = []
  const watchStore = (store) => Object.fromEntries(Object.entries(store).map(([name, method]) => [name, (...args) => {
    if (!['list', 'relatedIndex'].includes(name)) reached.push(name)
    return method(...args)
  }]))
  return { ...makeCommand(t, { ...options, watchStore }), reached }
}

test('a hostile title shows nothing hidden and adds no line', async (t) => {
  const titles = ['\u001b[31mred\u001b[0m', 'a\u202egnp.exe', 'nul\u0000byte', 'x'.repeat(10 * 1024), 'one\n/claude-sessions import #1 --yes', '\u200b\u2066hidden\u2069']
  for (const title of titles) {
    const { type, call, allow, ctx } = makeCommand(t, { transcripts: (tree) => [plain(tree.project, 0, { title })] })
    const texts = [(await type('list')).text, (await type('preview #1')).text, (await call('list')).text]
    allow()
    texts.push((await type('import #1 --yes')).text, ctx.approval.requests[0].reason)
    for (const text of texts) {
      assert.doesNotMatch(text, HIDDEN_RE, JSON.stringify(title))
      assert.ok(!text.includes(BODY))
      for (const line of text.split('\n')) assert.ok(line.length < 1000)
    }
    assert.equal(texts[0].split('\n').length, 2, 'the heading and one row')
    assert.equal(texts[1].match(/^\/claude-sessions import/gm).length, 1, 'only the line of the plugin')
  }
})

test('a hostile reference is refused before the file API', async (t) => {
  const { type, call, reached } = watched(t)
  await type('list')
  await call('list')
  const hostile = ['../x', '../../etc/passwd', '$(touch /tmp/x)', '`ls`', '#0', '#1000', '#-1', '#1#1', 'L1-zzzz#1', 'L9-abcd#1', '-rf', '%2e%2e', 'a'.repeat(1500), '\u0000', 'L1\u0000#1']
  for (const reference of hostile) {
    for (const verb of ['preview', 'import', 'links']) {
      const { kind, text } = await type(`${verb} "${reference}"`)
      assert.equal(kind, 'error', reference)
      assert.match(text, /^Failed \((bad-arguments|stale-list)\)/, reference)
      assert.ok(!text.includes(reference) || reference === '#0', 'the input is not repeated')
    }
    assert.equal((await type(`import "${reference}" --yes`)).kind, 'error')
    for (const tool of ['preview', 'links']) assert.match((await call(tool, { session: reference })).code, /^(bad-arguments|stale-list)$/)
  }
  assert.deepEqual(reached, [])
})

test('a hostile directory is refused or shown as it is', async (t) => {
  const { type, tree, home = tree.home } = makeCommand(t)
  await type('list')
  const refused = { 'bad-arguments': ['relative/path', '~/x', '/a\u0000b', '$(pwd)'] }
  for (const [code, paths] of Object.entries(refused)) for (const path of paths) assert.match((await type(`preview #1 --cwd "${path}"`)).text, new RegExp(`^Failed \\(${code}\\)`), path)
  for (const path of ['/', home, tree.userClaude, tree.store, `${tree.project}/../../..`, join(tree.root, 'missing')]) {
    const shown = await type(`preview #1 --cwd "${path}"`)
    assert.match(shown.text, /no working directory can be used \(cwd-(not-allowed|missing)\)[^]*cannot be imported without a directory/, path)
    assert.doesNotMatch(shown.text, /--yes/)
    assert.match((await type(`import #1 --cwd "${path}" --yes`)).text, /cannot be imported without a directory/)
  }
  const odd = join(tree.project, 'a\u202eb')
  mkdirSync(odd)
  const shown = await type(`preview #1 --cwd "${odd}"`)
  assert.ok(shown.text.includes('a\\u{202e}b (chosen in this call)'))
})

test('a path with hidden characters is not printed in the line to repeat', async (t) => {
  const { type, tree } = makeCommand(t)
  await type('list')
  const odd = join(tree.project, 'a\u202eb')
  mkdirSync(odd)
  const { text } = await type(`preview #1 --cwd "${odd}"`)
  assert.doesNotMatch(text, HIDDEN_RE)
  assert.match(text, /type the import line again with --yes\.$/)
})
