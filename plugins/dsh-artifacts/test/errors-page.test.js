import assert from 'node:assert/strict'
import { test } from 'node:test'
import vm from 'node:vm'
import { MAX_ERROR_LENGTH, PAGE_ERROR_KINDS } from '../src/model.js'
import { buildPage } from '../src/page.js'
import { inScript, MAX_MESSAGES } from '../src/page-scripts.js'

const decode = (text) => text.replaceAll('&quot;', '"').replaceAll('&amp;', '&')
const innerOf = (page) => decode(/ srcdoc="([^"]*)"/.exec(page)[1])
const codesOf = (html) => [...html.matchAll(/<script>([^]*?)<\/script>/g)].map(([, code]) => code)
const PAGE = { title: 'A', html: '<p>x</p>' }
const LIBRARY = { name: 'x', version: '1', code: 'var one = 1\nvar two = 2\r\nvar three = 3\n' }

/** A target of events that keeps its listeners. */
const target = () => {
  const listeners = []
  return { addEventListener: (type, listener) => { listeners.push([type, listener]) }, fire: (type, event) => { for (const [name, listener] of listeners) if (name === type) listener(event) } }
}

/** The inner document: its first script has run, and `run` is the page. */
function openInner(input = PAGE) {
  const inner = innerOf(buildPage(input))
  const sent = []
  const printed = []
  const window = target()
  const document = target()
  window.parent = { postMessage: (data, origin) => { sent.push(structuredClone(data)); assert.equal(origin, '*') } }
  const context = vm.createContext({ window, document, console: { error: (...values) => { printed.push(values) } } })
  const run = (code) => vm.runInContext(code, context)
  run(codesOf(inner)[0])
  /** The line of the document on which line 1 of the artifact stands, as a browser counts. */
  const firstLine = inner.slice(0, inner.length - input.html.length).split(/\r\n|\r|\n/).length
  return { inner, sent, printed, window, document, context, run, firstLine, texts: () => sent.map(({ text }) => text) }
}

test('ER-1: the script is the first thing in the inner document, before libraries and artifact', () => {
  const { inner } = openInner({ ...PAGE, libraries: [LIBRARY] })
  assert.ok(inner.startsWith('<!doctype html><script>(function errorScript('))
  assert.ok(inner.indexOf('errorScript') < inner.indexOf('var one') && inner.indexOf('var one') < inner.indexOf('<p>x</p>'))
  assert.equal(codesOf(inner).length, 2)
})

test('ER-1: errors, rejections, console.error and blocked loads are sent in the fixed shape', () => {
  const { sent, window, document, run, printed } = openInner()
  window.fire('error', { message: 'Uncaught TypeError: x is null', lineno: 0, colno: 0 })
  window.fire('unhandledrejection', { reason: 'no data' })
  run("console.error('wrong', 3, null)")
  document.fire('securitypolicyviolation', { effectiveDirective: 'img-src', blockedURI: 'https://x.example/a.png', lineNumber: 0 })
  assert.deepEqual(sent, [
    { dshArtifactError: 1, kind: 'error', text: 'Uncaught TypeError: x is null' },
    { dshArtifactError: 1, kind: 'rejection', text: 'no data' },
    { dshArtifactError: 1, kind: 'console', text: 'wrong 3 null' },
    { dshArtifactError: 1, kind: 'blocked', text: 'img-src: https://x.example/a.png' },
  ])
  assert.deepEqual(sent.map(({ kind }) => kind).sort(), [...PAGE_ERROR_KINDS].sort())
  assert.equal(printed.length, 1, 'the console still shows it')
})

for (const [what, libraries] of [['without a library', []], ['behind a library', [LIBRARY]]]) {
  test(`the lines are the ones of the source, ${what}`, () => {
    const { sent, window, document, run, firstLine, texts } = openInner({ ...PAGE, libraries })
    window.fire('error', { message: 'Uncaught x', lineno: firstLine + 6, colno: 4 })
    document.fire('securitypolicyviolation', { effectiveDirective: 'img-src', blockedURI: 'https://x', lineNumber: firstLine, columnNumber: 0 })
    run(`{ const error = new Error('bad'); error.stack = 'Error: bad\\n at f (about:srcdoc:${firstLine + 1}:5)'; console.error(error) }`)
    window.fire('error', { message: 'Uncaught y', lineno: firstLine - 1, colno: 4 })
    assert.deepEqual(texts(), ['Uncaught x (line 7, column 4)', 'img-src: https://x (line 1)', 'Error: bad\n at f (line 2:5)', 'Uncaught y (in a library)'])
    assert.equal(sent.length, 4)
  })
}

test('an error is told with its message, also when the browser leaves it out of the stack', () => {
  const { run, texts } = openInner()
  run("{ const error = new RangeError('too far'); error.stack = 'f@about:blank:1:1'; console.error(error); error.stack = undefined; console.error(error) }")
  assert.deepEqual(texts(), ['RangeError: too far\nf@about:blank:1:1', 'RangeError: too far'])
})

test('a value is told in short, and no getter of the page runs', () => {
  const { run, texts } = openInner()
  run("var ran = 0; console.error({ a: 1, b: 'x', c: {}, get d() { ran += 1; return 1 } }, [1, 'y', []], Array(5e6).fill(0), new Uint8Array(3), undefined, Symbol('s'), 4n, () => 1)")
  assert.deepEqual(texts(), ['{a: 1, b: "x", c: Object, d: …} [1, "y", Array] [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, …] Uint8Array undefined Symbol(s) 4 Function'])
  assert.equal(run('ran'), 0)
})

test('a page that replaces console or onerror works as without the script', () => {
  const { run, sent, window, printed } = openInner()
  run("var seen = []; window.onerror = (message) => { seen.push(message); return true }; var native = console.error; console.error = (...values) => { seen.push(...values); native('from the page') }; console.error('a')")
  assert.deepEqual([...run('seen')], ['a'])
  assert.deepEqual(printed, [['from the page']])
  assert.deepEqual(sent.map(({ text }) => text), ['from the page'])
  run('console = { error() {} }; console.error(1)')
  // The listener neither stops the event nor answers for the page.
  window.fire('error', { message: 'later', preventDefault: () => assert.fail('stopped'), stopImmediatePropagation: () => assert.fail('stopped') })
  assert.equal(sent.length, 2)
})

test('nothing is thrown into the page, and a report does not start another one', () => {
  const { run, window, document, printed, sent } = openInner()
  run("console.error(new Proxy({}, { ownKeys() { throw new Error('x') }, getPrototypeOf() { throw new Error('y') } }))")
  run("{ const error = new Error('z'); Object.defineProperty(error, 'stack', { get() { console.error('again'); throw 1 } }); console.error(error) }")
  assert.deepEqual([sent.length, printed.length], [0, 3])
  run("String.prototype.slice = () => { throw new Error('mine') }; console.error('still')")
  window.fire('error', { get message() { throw new Error('x') } })
  window.fire('unhandledrejection', { get reason() { throw new Error('x') } })
  document.fire('securitypolicyviolation', { get blockedURI() { throw new Error('x') } })
  run('delete window.parent; window.parent = null; Reflect = undefined; console.error(2)')
  assert.equal(printed.length, 5)
})

test('a message is cut to its length without half a character, and a page that reports without end is stopped', () => {
  const { run, sent, printed, window } = openInner()
  run(`console.error('x'.repeat(${MAX_ERROR_LENGTH - 1}) + '😀'); console.error('y'.repeat(1e7), 'z'.repeat(1e7))`)
  assert.deepEqual(sent.map(({ text }) => text.length), [MAX_ERROR_LENGTH - 1, MAX_ERROR_LENGTH])
  assert.ok(sent[0].text.isWellFormed())
  window.fire('error', { message: 'm'.repeat(1e7) })
  assert.equal(sent[2].text.length, MAX_ERROR_LENGTH)
  run(`for (let n = 0; n < ${MAX_MESSAGES * 3}; n++) console.error(n)`)
  assert.deepEqual([sent.length, printed.length], [MAX_MESSAGES, 2 + MAX_MESSAGES * 3])
})

test('a note of the host is the first error, whatever stands in it', () => {
  const note = 'The library "x" </script><!-- $& \u2028 cannot be used.'
  const { sent, inner } = openInner({ ...PAGE, notes: [note] })
  assert.deepEqual(sent, [{ dshArtifactError: 1, kind: 'error', text: note }])
  assert.equal(inner.match(/<\/script/g).length, 1)
})

// ---- relay ----

/** The outer document; `send` is a message that reaches it. */
function openOuter({ protocol = 'https:', isFramed = true } = {}) {
  const outside = buildPage(PAGE).replace(/ srcdoc="[^"]*"/, '')
  const relay = codesOf(outside)[1]
  const sent = []
  const inner = {}
  const window = target()
  window.parent = isFramed ? { postMessage: (data, origin) => { sent.push([structuredClone(data), origin]) } } : window
  const frame = { contentWindow: inner }
  vm.runInNewContext(relay, { window, location: { protocol, origin: `${protocol}//dsh.test` }, document: { querySelector: (name) => (name === 'iframe' ? frame : null) } })
  return { outside, relay, sent, inner, frame, send: (data, source = inner) => window.fire('message', { source, data }) }
}
const MESSAGE = { dshArtifactError: 1, kind: 'error', text: 'x' }

test('ER-2: the relay stands before the frame and passes a message of it on, to a page of the same address only', () => {
  const { outside, relay, sent, send } = openOuter()
  assert.ok(outside.indexOf(relay) < outside.indexOf('<iframe'))
  for (const kind of PAGE_ERROR_KINDS) send({ ...MESSAGE, kind })
  send({ ...MESSAGE, text: 'y'.repeat(MAX_ERROR_LENGTH), more: 'left out' })
  assert.deepEqual(sent, [...PAGE_ERROR_KINDS.map((kind) => [{ type: 'dsh-artifacts/error', kind, text: 'x' }, 'https://dsh.test']), [{ type: 'dsh-artifacts/error', kind: 'error', text: 'y'.repeat(MAX_ERROR_LENGTH) }, 'https://dsh.test']])
})

test('ER-2: another source and another shape are dropped', () => {
  const { sent, send, frame } = openOuter()
  for (const source of [{}, null]) send(MESSAGE, source)
  for (const data of [null, undefined, 'x', 5, [], {}, { ...MESSAGE, dshArtifactError: '1' }, { ...MESSAGE, kind: 'policy' }, { ...MESSAGE, kind: ['error'] }, { ...MESSAGE, text: 5 }, { ...MESSAGE, text: 'x'.repeat(MAX_ERROR_LENGTH + 1) }, { kind: 'error', text: 'x' }]) send(data)
  // A frame that is gone has no window, and then no source may fit.
  frame.contentWindow = null
  send(MESSAGE, null)
  assert.deepEqual(sent, [])
})

test('the relay stops after its limit, and does nothing in the top page or in a file', () => {
  const { sent, send } = openOuter()
  for (let n = 0; n < MAX_MESSAGES + 5; n++) send(MESSAGE)
  assert.equal(sent.length, MAX_MESSAGES)
  for (const options of [{ isFramed: false }, { protocol: 'file:' }]) {
    const other = openOuter(options)
    other.send(MESSAGE)
    assert.deepEqual(other.sent, [])
  }
})

test('the scripts use no address and no network, and hold no end of a script', () => {
  const page = buildPage(PAGE)
  for (const code of [...codesOf(innerOf(page)), ...codesOf(page.replace(/ srcdoc="[^"]*"/, ''))]) assert.ok(!/https?:\/\/|fetch|XMLHttp|WebSocket|import|eval|<!--/.test(code))
  assert.equal(inScript('a</script>b</SCRIPT c<!--d</p>'), 'a<\\/script>b<\\/SCRIPT c<\\!--d</p>')
})
