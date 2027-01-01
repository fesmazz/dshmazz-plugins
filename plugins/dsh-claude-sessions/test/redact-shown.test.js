import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fence, foldCompatibility, stripHidden } from '../src/fence.js'
import { sanitizeInput } from '../src/normalize.js'
import { redactShown } from '../src/redact.js'
import { family } from './helpers/service.js'
import { localOf, makeRestore } from './helpers/restore.js'
import { startWork } from './helpers/work-time.js'

// T-14, context-reconstruction 5a: a secret that a hidden character or a look-alike
// splits is masked before the fence, or a reader, puts it together again.

// Built at run time, so that no token-shaped literal is in the repository (AC-34).
const ZERO_WIDTH = '\u200B'
const TOKEN = 'gh' + 'p_' + 'A1b2'.repeat(9)
const AWS = 'AK' + 'IA' + 'ABCDEFGHIJKLMNOP'
const splitAt = (text, at, mark = ZERO_WIDTH) => text.slice(0, at) + mark + text.slice(at)
const fullwidth = (text) => text.replace(/[!-~]/g, (sign) => String.fromCharCode(sign.charCodeAt(0) + 0xFEE0))
const VARIANTS = {
  open: TOKEN,
  'split in the prefix': splitAt(TOKEN, 2),
  'split in the body': splitAt(TOKEN, 20),
  'split by a soft hyphen': splitAt(TOKEN, 2, '\u00AD'),
  'split by an escape': splitAt(TOKEN, 2, '\u001B'),
  'one fullwidth letter': fullwidth(TOKEN[0]) + TOKEN.slice(1),
  'all fullwidth': fullwidth(TOKEN),
  'split key id': splitAt(AWS, 4),
  'split keyword': `pass${ZERO_WIDTH}word\uFF1Ahunter2hunter2`,
}
const SECRETS = [TOKEN, AWS, 'hunter2']
const read = (text) => stripHidden(foldCompatibility(text))
/** Fails when a secret stands in the text or comes out when it is folded. */
function assertMasked(text, label) {
  for (const secret of SECRETS) assert.ok(!text.includes(secret) && !read(text).includes(secret), label)
}

test('every variant is masked and counted once, and the fence puts none together', () => {
  for (const [name, secret] of Object.entries(VARIANTS)) {
    const { text, counts } = redactShown(`before ${secret} after`, 'mask')
    assertMasked(text, name)
    assertMasked(fence('other', text), name)
    assert.match(text, /before .*\[redacted:[a-z-]+\] after/, name)
    assert.deepEqual([...counts.values()], [1], name)
  }
})

test('warn changes nothing and counts the same', () => {
  for (const [name, secret] of Object.entries(VARIANTS)) {
    const text = `before ${secret} after`
    const warned = redactShown(text, 'warn')
    assert.equal(warned.text, text, name)
    assert.deepEqual(warned.counts, redactShown(text, 'mask').counts, name)
  }
})

test('a text keeps its own form when masking it as it stands is enough', () => {
  const plain = `\uFF21 caf\u00E9 \uFB01${ZERO_WIDTH} \u{1F469}\u200D\u{1F4BB}\uFF1A `
  assert.equal(redactShown(plain, 'mask').text, plain)
  assert.equal(redactShown(`${plain}${TOKEN}`, 'mask').text, `${plain}[redacted:github-token]`)
  // One that is open does not hide another that is split.
  const { text, counts } = redactShown(`${TOKEN} ${splitAt(TOKEN, 2)}`, 'mask')
  assert.deepEqual([text, counts.get('github-token')], ['[redacted:github-token] [redacted:github-token]', 2])
})

test('a hidden character in a key does not hide the secret under it', () => {
  assert.equal(redactShown('x', 'mask', { keyName: `pass${ZERO_WIDTH}word` }).text, '[redacted:key-name]')
})

test('the shown form of a long text is searched in linear time', () => {
  const done = startWork()
  for (const text of [`gh${ZERO_WIDTH}`.repeat(1 << 19), '\uFDFA'.repeat(1 << 18), `${splitAt(AWS, 2)} `.repeat(1 << 15)]) redactShown(text, 'mask')
  done()
})

test('a secret in a key of a tool input is masked, and no two keys become one', () => {
  const other = `${TOKEN}x`
  const masked = '[redacted:github-token]'
  const warnings = new Map()
  const input = { a: 1, [TOKEN]: 'first', [splitAt(TOKEN, 2)]: 'second', [`${masked}#2`]: 'its own', nested: [{ [other]: 'third' }] }
  const clean = sanitizeInput(input, warnings, 'mask')
  assert.deepEqual(clean, { a: 1, [masked]: 'first', [`${masked}#3`]: 'second', [`${masked}#2`]: 'its own', nested: [{ [masked]: 'third' }] })
  assert.equal(warnings.get('secret-masked:github-token'), 3)
  const found = new Map()
  assert.deepEqual(sanitizeInput(input, found, 'warn'), input)
  assert.equal(found.get('secret-found:github-token'), 3)
})

test('many keys with a secret cost linear time', () => {
  const input = Object.fromEntries(Array.from({ length: 9000 }, (_, i) => [`${TOKEN}${String(i).padStart(5, '0')}`, i]))
  const done = startWork()
  const clean = sanitizeInput(input, new Map(), 'mask')
  done()
  assert.equal(Object.keys(clean).length, 9000)
})

test('no page, search hit, tool note, peer message, title or event of the seed holds a split secret', async (t) => {
  const secrets = Object.values(VARIANTS)
  const fill = ({ root, children: [one] }) => {
    for (const secret of secrets) {
      one.prompt(`needle ${secret}`)
      root.prompt(`prompt ${secret}`)
      root.call('WeirdTool', { a: secret, [secret]: 'v' }, secret)
      root.call('Bash', { command: `echo ${secret}` }, secret)
      root.call('SendMessage', { to: localOf(1), message: secret })
      root.peer(`<cross-session-message from="${localOf(1)}" from-name="${secret}">${secret}</cross-session-message>`)
    }
    // A notice at the very end is no part of the conversation.
    root.prompt('end')
    one.lineType('custom-title', { customTitle: `title ${splitAt(TOKEN, 2)}` })
    root.lineType('custom-title', { customTitle: `title ${fullwidth(TOKEN)}` })
  }
  const transcripts = (at) => {
    const made = family(at.project, 1)
    fill(made)
    return made.all
  }
  const setup = await makeRestore(t, { children: [1], transcripts, config: { 'links.readsPerTurn': 100 } })
  const call = (name, args) => setup.call(name, args, { agent: setup.root })

  const page = await call('links_read', { linkedId: localOf(1) })
  assert.equal(page.messages.length, 2 + secrets.length)
  const search = await call('links_read', { query: 'needle' })
  assert.equal(search.hits.length, secrets.length)
  for (const { text } of [...page.messages.slice(2), ...search.hits]) assert.match(text, /needle .*\[redacted:/)
  for (const answer of [page, search, await call('links', {}), await call('list', {}), setup.imported.shown, setup.imported]) {
    assertMasked(`${answer.text}${JSON.stringify(answer.value)}`, answer.text.slice(0, 80))
  }

  const texts = setup.stored.events.map(({ data }) => JSON.stringify(data))
  texts.forEach((text) => assertMasked(text, text.slice(0, 200)))
  for (const kind of ['tool-input', 'tool-result', 'peer-message']) {
    assert.ok(texts.filter((text) => text.includes(`kind=\\"${kind}\\"`) && text.includes('[redacted:')).length >= secrets.length, kind)
  }
  // The prompt, the name and the value of the key, the command, two results, the message and
  // the notice of each.
  const masked = setup.imported.shown.masked.total
  assert.ok(masked >= 8 * secrets.length, `only ${masked} are counted`)
})
