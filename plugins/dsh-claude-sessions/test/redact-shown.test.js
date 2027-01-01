import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cleanWarnings } from '../src/display.js'
import { fence, foldCompatibility, stripHidden } from '../src/fence.js'
import { sanitizeInput } from '../src/normalize.js'
import { redactShown } from '../src/redact.js'
import { family, makeService, plain } from './helpers/service.js'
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

test('ordinary Chinese, Japanese and Korean text about tokens stays as it is', () => {
  const texts = [
    '\u8BF7\u68C0\u67E5 token\uFF1A\u5982\u679C\u8FC7\u671F\u5C31\u5237\u65B0\u4EE4\u724C\uFF0C\u7136\u540E\u518D\u6B21\u53D1\u9001\u8BF7\u6C42\u3002',
    '\u8BBE\u7F6E password\uFF1ArefreshToken\u8FC7\u671F\u540E\u5FC5\u987B\u66F4\u65B0\uFF1B\uFF21\uFF22\uFF23',
    '\u5C06 API_KEY\uFF1DGPT4 \u7684\u5BC6\u94A5\u66FF\u6362\u4E3A\u65B0\u7684\u5BC6\u94A5',
    '\u30C6\u30B9\u30C8\u7528 secret\uFF1A\u671F\u9650\u304C\u5207\u308C\u305F\u3089\u66F4\u65B0\u3057\u3066\u304F\u3060\u3055\u3044\u3002\uFF76\uFF9E',
    '\uD1A0\uD070 token\uFF1A\uB9CC\uB8CC\uB418\uBA74\uB2E4\uC2DC\uBC1C\uAE09\uBC1B\uC73C\uC138\uC694 \uADF8\uB9AC\uACE0 \uC7AC\uC2DC\uB3C4',
  ]
  for (const text of texts) {
    for (const mode of ['mask', 'warn']) assert.deepEqual(redactShown(text, mode), { text, counts: new Map() }, text)
    // Also beside a secret that stands in it openly.
    assert.equal(redactShown(`${text} ${TOKEN}`, 'mask').text, `${text} [redacted:github-token]`)
  }
})

test('a value behind a fullwidth sign is masked without the prose after it', () => {
  const after = '\u7136\u540E\u767B\u5F55'
  const cases = [
    [`password\uFF1Ahunter2hunter2${after}`, `password:[redacted:assignment]${after}`],
    ['password\uFF1Acorrecthorse', 'password:[redacted:assignment]'],
    ['token\uFF1D"abcdefghij" x', 'token="[redacted:assignment]" x'],
    // Nothing is counted or masked twice.
    [`token=abcdefgh1 password\uFF1Ahunter2hunter2`, 'token=[redacted:assignment] password:[redacted:assignment]'],
    [`token=abcdefgh1 ${splitAt(TOKEN, 2)}`, 'token=[redacted:assignment] [redacted:github-token]'],
  ]
  for (const [text, masked] of cases) {
    const { text: shown, counts } = redactShown(text, 'mask')
    assert.deepEqual([shown, [...counts.values()].reduce((a, b) => a + b)], [masked, masked.split('[redacted:').length - 1])
  }
})

test('an open value is masked to its end when hidden or mathematical characters make it long', () => {
  const bold = (text) => [...text].map((sign) => String.fromCodePoint(0x1D41A + sign.charCodeAt(0) - 97)).join('')
  const values = {
    'hidden characters before it': `${ZERO_WIDTH.repeat(250)}hunter2-Secret-Value-99`,
    'hidden characters in it': [...'Tr0ub4dor-and-3-horse-battery-staple'].join(ZERO_WIDTH.repeat(8)),
    'mathematical letters': bold('abc'.repeat(50)),
  }
  for (const [name, value] of Object.entries(values)) {
    for (const [text, masked] of [[`password=${value}`, 'password=[redacted:assignment]'], [`a token="${value}" b`, 'a token="[redacted:assignment]" b']]) {
      assert.deepEqual(redactShown(text, 'mask'), { text: masked, counts: new Map([['assignment', 1]]) }, name)
      assert.deepEqual(redactShown(text, 'warn'), { text, counts: new Map([['assignment', 1]]) }, name)
    }
  }
  // The length of a value is still 256 characters, in ASCII and in Chinese.
  for (const sign of ['a', '\u7136']) assert.equal(redactShown(`token=${sign.repeat(300)}`, 'mask').text, `token=[redacted:assignment]${sign.repeat(44)}`)
})

test('a name of a tool or a model with the shape of a secret is masked in the preview and the Session', async (t) => {
  const key = `${'s'}k-${'A1b2'.repeat(6)}`
  const names = [TOKEN, key, `mcp__${key}__run`, splitAt(TOKEN, 2), `${'x'.repeat(50)}-${TOKEN}`]
  for (const mode of ['mask', 'warn']) {
    const transcripts = ({ project }) => {
      const { all } = family(project, 1)
      for (const one of all) {
        for (const name of names) one.call(name, { a: 1 }, 'r')
        one.add('assistant', { message: { role: 'assistant', id: `msg-${one.uuid}`, model: key, content: [{ type: 'text', text: 'hi' }] } })
        one.add('user', { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'none', content: 'x' }] } })
        one.call('Bash', { command: 'ls' }, 'r')
        one.lines.at(-1).message.content[0].content = [{ type: 'tool_reference', tool_name: TOKEN }, { type: TOKEN }]
        one.prompt('end')
      }
      return all
    }
    const setup = await makeRestore(t, { children: [1], transcripts, config: { 'redact.mode': mode } })
    const restored = await setup.restore()
    assert.equal(restored.children[0].status, 'restored')
    const sessions = [...setup.stored.events, ...[...setup.subagents.records.values()].flatMap(({ events }) => events)]
    for (const text of [JSON.stringify(setup.imported.shown), JSON.stringify(setup.imported), setup.imported.shown.text, JSON.stringify(sessions)]) {
      for (const secret of [TOKEN, key]) assert.ok(!text.includes(secret), `${mode}: ${text.slice(Math.max(0, text.indexOf(secret) - 80), text.indexOf(secret))}`)
    }
    assert.ok(setup.imported.shown.masked.total > 0)
  }
})

test('a tool whose name only contains sk- keeps it', async (t) => {
  const name = 'mcp__task-master-ai__get_tasks_by_status'
  const setup = makeService(t, { transcripts: ({ project }) => [plain(project).call(name, {}, 'r')] })
  const shown = await setup.preview()
  assert.deepEqual([shown.tools.some((tool) => tool.name === name), shown.masked.total], [true, 0])
})

test('a warning names no type that has the shape of a secret', () => {
  const warnings = [TOKEN, 'plain-type', `x-${AWS}`].map((type) => ({ code: `attachment-dropped:${type}`, count: 1 }))
  assert.deepEqual(cleanWarnings(warnings), [{ code: 'attachment-dropped', count: 2 }, { code: 'attachment-dropped:plain-type', count: 1 }])
})

test('a token that starts inside another match is masked to its end', () => {
  const body = 'MIIEowIBAAKCAQEA7Zk2Wv9Xb4Lm6T'
  const key = (type) => `-----BEGIN ${type}${'PRIVATE'} KEY-----\n${body}\n${body}\n-----END ${type}${'PRIVATE'} KEY-----`
  for (const before of ['secret=', 'secret="', 'secret=b"', 'secret=b"""', 'secret=\\n', 'secret=\u200B', 'token=abcdefgh\u200B', 'password:|-', 'SECRET_KEY=r"']) {
    for (const type of ['', 'RSA ']) {
      const { text, counts } = redactShown(`f(${before}${key(type)}") and more`, 'mask')
      assert.deepEqual([text.includes(body), text.includes('KEY-----'), text.endsWith('") and more'), counts.get('private-key')], [false, false, true, 1], JSON.stringify(before + type))
      assert.equal(redactShown(`f(${before}${key(type)}")`, 'warn').counts.get('private-key'), 1)
    }
  }
  // A chain of three, and a token that only the shown form of a URL password has.
  const bearer = `${'Bear'}er ${'d'.repeat(30)}`
  assert.equal(redactShown(`password=abcdefgh${bearer} rest`, 'mask').text, 'password=[redacted:assignment] rest')
  const split = redactShown(`secret:"://u:\u{1D400}Bearer s${'k-'}${'\u212A'.repeat(20)}@ rest`, 'mask').text
  assert.ok(!/K{5}|\u212A{5}/.test(split), split)
  // Two of one class, where the second starts in the last characters of the first.
  const github = `gh${'p_'}${'e'.repeat(36)}`
  const jwt = (part) => `eyJ${part.repeat(12)}.${part.repeat(12)}`
  for (const text of [`${github}${github}`, `${bearer}${bearer}`, `${jwt('a')}.${jwt('b')}.${'c'.repeat(12)}`]) {
    assert.match(redactShown(`${text} rest`, 'mask').text, /^\[redacted:[a-z-]+\] rest$/, text)
  }
  // An assignment inside a value moves nothing: what follows a space stays.
  assert.equal(redactShown('token=abcdefgh_secret=12345678 rest', 'mask').text, 'token=[redacted:assignment] rest')
})

test('a whole key behind a header without its end is masked to its own end', () => {
  const line = (i) => `MIIEowIBAAKCAQEA7Zk2Wv9Xb4Lm6T${String(i).padStart(4, '0')}`
  const key = (type) => [`-----BEGIN ${type}${'PRIVATE'} KEY-----`, ...Array.from({ length: 50 }, (_, i) => line(i)), `-----END ${type}${'PRIVATE'} KEY-----`].join('\n')
  const header = `-----BEGIN RSA ${'PRIVATE'} KEY-----`
  const code = 'const a = compute(b, c)\n'
  for (const first of [`check(token=b"${header}")\n`, `startsWith('${header}')\n`, `SECRET=$(grep -l "${header}" *)\n`, `${key('RSA ').slice(0, 800)}\n`]) {
    for (const lines of [0, 45, 118, 160]) {
      const { text } = redactShown(`${first}${code.repeat(lines)}${key('')}\n${code.repeat(200)}after`, 'mask')
      assert.deepEqual([text.includes('7Zk2Wv9Xb4'), text.endsWith(`${code}after`)], [false, true], `${first} ${lines}`)
    }
  }
})
