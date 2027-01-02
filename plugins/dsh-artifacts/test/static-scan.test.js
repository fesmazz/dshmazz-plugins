import assert from 'node:assert/strict'
import { dirname, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { brokenLinks, hygieneProblems, runChecks, unknownMarkers } from '../scripts/check.js'
import { codeFiles, scanCode, scanPackage } from '../scripts/static-scan.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const isRefused = (text, file = 'src/tool.js') => scanCode(text, file).length > 0

test('the code that ships passes the scan', () => {
  assert.deepEqual(scanPackage(ROOT), [])
  assert.ok(codeFiles(ROOT).includes('src/store-fs.js'))
})

test('the file system is refused outside its files', () => {
  for (const text of ["import fs from 'node:fs'", "import { readFile } from 'fs'", 'import "node:fs"', "export { rm } from 'node:fs'", "const fs = require('fs')", "import {\n  rm,\n} from 'node:fs'", "import fs from /* x */ 'node:fs'"]) {
    assert.ok(isRefused(text), text)
    assert.ok(isRefused(text, 'src/store.js'), text)
    assert.ok(!isRefused(text, 'src/store-fs.js'), text)
  }
})

test('a file that only reads takes only functions that read', () => {
  for (const text of ["import { readFileSync } from 'node:fs'", "import {\n  readFileSync,\n  readdirSync,\n} from 'node:fs'"]) assert.ok(!isRefused(text, 'src/shelf.js'), text)
  for (const text of [
    "import fs from 'node:fs'", "import * as files from 'node:fs'", "import fs, { readFileSync } from 'node:fs'", "import { writeFileSync } from 'node:fs'", "import { readFileSync, promises } from 'node:fs'",
    "import { writeFileSync as readFileSync } from 'node:fs'", "import 'node:fs'", "const fs = require('node:fs')", "export { rmSync } from 'node:fs'",
  ]) assert.ok(isRefused(text, 'src/shelf.js'), text)
})

test('a node module that the list of the file does not name is refused', () => {
  for (const [file, module] of [
    ['src/tool.js', 'sqlite'], ['src/proxy.js', 'dns'], ['src/preview-server.js', 'dns/promises'], ['src/guard.js', 'fs'], ['src/tool.js', 'child_process'], ['src/tool.js', 'v8'], ['src/tool.js', 'dns'], ['src/tool.js', 'crypto'], ['src/store-fs.js', 'sqlite'], ['src/store-fs.js', 'fs/promises'],
    ['src/store.js', 'timers/promises'], ['src/proxy.js', 'https'], ['index.js', 'path'], ['client.js', 'path'], ['src/store-fs.js', 'f\\u0073'],
  ]) assert.ok(isRefused(`import x from 'node:${module}'`, file), `${file} ${module}`)
  for (const [file, module] of [['src/store-fs.js', 'timers/promises'], ['src/store.js', 'os'], ['src/proxy.js', 'net'], ['src/proxy.js', 'dns/promises']]) assert.ok(!isRefused(`import x from 'node:${module}'`, file), `${file} ${module}`)
})

test('a renamed import from a file or network module is refused', () => {
  for (const [file, text] of [
    ['src/store-fs.js', "import { rm as clean } from 'node:fs'"], ['src/store-fs.js', "import * as tools from 'node:fs'"], ['src/store-fs.js', "import { default as tools } from 'node:fs'"],
    ['src/store-fs.js', "export { rm as clean } from 'node:fs'"], ['src/proxy.js', "import { createServer as start } from 'node:http'"],
  ]) assert.ok(isRefused(text, file), text)
  assert.ok(!isRefused("import { setTimeout as sleep } from 'node:timers/promises'", 'src/store-fs.js'))
  assert.ok(!isRefused("import { rm as clean } from './model.js'"))
})

test('a listener or a network module is refused outside its files', () => {
  for (const text of ["import http from 'node:http'", 'server.listen(0)', 'createServer(handler)']) {
    assert.ok(isRefused(text), text)
    assert.ok(!isRefused(text, 'src/proxy.js'), text)
    assert.ok(!isRefused(text, 'src/preview-server.js'), text)
  }
})

test('a network global is refused outside the browser file', () => {
  for (const text of [
    "await fetch('https://x')", 'const get = fetch', 'run(fetch)', 'globalThis.fetch(x)', 'globalThis?.fetch(x)', "globalThis['fet' + 'ch'](x)", "new WebSocket('wss://x')", "new EventSource('https://x')", '/* x */ fetch(x)', 'new XMLHttpRequest()',
  ]) {
    for (const file of ['src/tool.js', 'src/proxy.js', 'index.js']) assert.ok(isRefused(text, file), `${file}: ${text}`)
    assert.ok(isRefused(text, 'client.js') || text.includes('['), text)
  }
  for (const text of ['ctx.connection.fetch.register(route)', 'const route = { path, fetch: answer }', '// fetch the page\n', '/**\n * fetch of a route\n */', "const name = 'fetch'", 'prefetch(x)']) assert.ok(!isRefused(text), text)
})

const ADDRESS = 'function addressOf(route, query = {}) {\n  const url = new URL(`api/dsh-artifacts/${route}`, document.baseURI)\n  return url.href\n}\n'

test('SA-5: the browser file has one way to the network, and it leads to the routes of this plugin', () => {
  assert.ok(!isRefused(`${ADDRESS}await fetch(addressOf(route), {})`, 'client.js'))
  for (const text of [
    `${ADDRESS}fetch(addressOf('a')); fetch(addressOf('b'))`, `${ADDRESS}fetch('https://x')`, `${ADDRESS}fetch(title)`, `${ADDRESS}fetch(addressOf)`, `${ADDRESS}window.fetch(addressOf(x))`, `${ADDRESS}new WebSocket(addressOf(x))`, 'fetch(addressOf(x))',
    `${ADDRESS.replace('document.baseURI', 'title')}fetch(addressOf(x))`, `${ADDRESS.replace('api/dsh-artifacts/', '')}fetch(addressOf(x))`, `${ADDRESS}${ADDRESS}fetch(addressOf(x))`,
  ]) assert.ok(isRefused(text, 'client.js'), text)
})

test('SA-5: an address that is asked or opened without a network global is refused', () => {
  for (const text of ["new Image().src = '//x'", 'const image = new Image', 'location.href = title', 'location = title', 'window.location=x', 'document.location.href=x', 'location.assign(x)', 'location.replace(x)', 'window.open(x)']) {
    for (const file of ['client.js', 'src/page.js']) assert.ok(isRefused(text, file), `${file}: ${text}`)
  }
  for (const text of ['location.href === x', 'const { href } = location', '// new Image', 'allocation = 1', 'new ImageData(1, 1)']) assert.ok(!isRefused(text, 'client.js'), text)
})

test('SA-5: a frame needs the sandbox allow-scripts and nothing more', () => {
  const element = (attributes) => `h('iframe', { src, ${attributes} title: t('x'), style: S.frame })`
  assert.ok(!isRefused(element("sandbox: 'allow-scripts',"), 'client.js'))
  for (const attributes of ['', "sandbox: 'allow-scripts allow-popups',", "sandbox: '',", 'sandbox,', 'sandbox: rights,', "sandbox: 'allow-scripts' + more,", "sandbox: 'allow-scripts', sandbox: x,", "sandbox: 'allow-scripts', ...more,"]) assert.ok(isRefused(element(attributes), 'client.js'), attributes)
  for (const text of ["h('iframe')", "h('iframe', props)", "document.createElement('iframe')", 'h(`iframe`, { src })']) assert.ok(isRefused(text, 'client.js'), text)
  const tag = (attributes) => `const page = \`<iframe ${attributes} title="Page" srcdoc="\${text}"></iframe>\``
  for (const file of ['client.js', 'src/page.js']) {
    assert.ok(!isRefused(tag('sandbox="allow-scripts"'), 'src/page.js'))
    for (const attributes of ['', 'sandbox', 'sandbox=""', 'sandbox="allow-scripts allow-popups"', 'sandbox="${rights}"', 'data-sandbox="allow-scripts"', 'sandbox="allow-forms" sandbox="allow-scripts"']) assert.ok(isRefused(tag(attributes), file), `${file}: ${attributes}`)
  }
})

test('raw HTML and script addresses are refused in the browser file', () => {
  for (const text of ['<div dangerouslySetInnerHTML={x} />', 'node.innerHTML = title', 'node.outerHTML = x', "node.insertAdjacentHTML('beforeend', x)", 'document.write(x)', 'document.writeln(x)', 'range.createContextualFragment(x)', 'new DOMParser()', "h('iframe', { srcDoc: x })", "const href = 'javascript:x'"]) assert.ok(isRefused(text, 'client.js'), text)
  for (const text of ["h('p', null, title)", 'node.textContent = title', "h('iframe', { src, sandbox: 'allow-scripts' })", '// no innerHTML here']) assert.ok(!isRefused(text, 'client.js'), text)
})

test('a page with the origin of DSH and a route without a login are refused everywhere', () => {
  for (const file of ['client.js', 'src/page.js', 'src/routes.js', 'index.js']) {
    assert.ok(isRefused("const sandbox = 'allow-scripts allow-same-origin'", file), file)
    assert.ok(isRefused('ctx.webServer.register(route)', file), file)
  }
})

test('only the launcher starts a program, and only without a shell', () => {
  const file = 'src/launcher.js'
  assert.ok(!isRefused("import { execFile } from 'node:child_process'", file))
  for (const text of ["import { exec } from 'node:child_process'", "import { execFile, spawn } from 'node:child_process'", "import { execFile as run } from 'node:child_process'", "import { exec as execFile } from 'node:child_process'", "import * as programs from 'node:child_process'", "import programs from 'node:child_process'", "import 'node:child_process'", "const { exec } = require('node:child_process')", "export { execFile } from 'node:child_process'"]) assert.ok(isRefused(text, file), text)
  for (const other of ['index.js', 'src/guard.js', 'src/proxy.js', 'client.js']) assert.ok(isRefused("import { execFile } from 'node:child_process'", other), other)
})

test('index.js reads the port of DSH in one place, and nothing else of its web server', () => {
  const own = "make({ ownPort: () => ctx.get('webServer')?.port, x })"
  assert.ok(!isRefused(own, 'index.js'))
  for (const [text, file] of [[own, 'src/routes.js'], [`${own}\n${own}`, 'index.js'], [own.replace('?.port', '?.port.register(x)'), 'index.js'], [own.replace('?.port', '?.ports'), 'index.js'], [own.replace('?.port', '?.register(x)'), 'index.js'], ["ctx.get('webServer')", 'index.js']]) assert.ok(isRefused(text, file), `${file}: ${text}`)
})

test('programs, workers, packages and loading at run time are refused everywhere', () => {
  for (const text of [
    "import { spawn } from 'node:child_process'", "import { Worker } from 'node:worker_threads'", "import vm from 'vm'",
    "import x from '@deepseek-ai/dsh-tools'", "import x from 'left-pad'", "import x from '/tmp/x.js'", "import x from '../../x.js'", "import x from './../../../x.js'",
    "await import('./model.js')", "await import('node:fs')", 'await import(name)', 'await import /* x */ (name)', 'await import(`node:fs`)', "await import('node:' + 'fs')", 'require(name)', 'const load = require',
    "process.getBuiltinModule('fs')", "process.binding('fs')", "process.dlopen(m, 'x')", "process['dlopen'](m, 'x')", 'const { dlopen } = process', 'eval(text)', 'new Function(text)',
  ]) for (const file of ['src/store-fs.js', 'src/launcher.js', 'src/proxy.js', 'index.js', 'client.js']) assert.ok(isRefused(text, file), `${file}: ${text}`)
  assert.ok(!isRefused("const react = require('react')", 'client.js'))
  assert.ok(isRefused("const react = require('react')", 'index.js'))
  // The parameter by which DSH gives `require` is no use of it.
  const wrapper = (body) => `load({\n  factory(require) {\n    ${body}\n  },\n})`
  assert.ok(!isRefused(wrapper("const react = require('react')"), 'client.js'))
  for (const body of ['const load = require', 'run(require)', 'factory(require)', "require('fs')"]) assert.ok(isRefused(wrapper(body), 'client.js'), body)
  assert.ok(isRefused(wrapper(''), 'src/tool.js'))
  assert.ok(!isRefused("import x from '../index.js'"))
})

test('a problem names its file and line', () => {
  assert.deepEqual(scanCode("// one\nimport fs from 'node:fs'\n", 'src/page.js'), ['src/page.js:2: uses the file system'])
})

test('documents, hygiene and code pass the whole check', () => {
  assert.deepEqual(runChecks().problems, [])
  assert.deepEqual(brokenLinks(resolve(ROOT, 'CHANGELOG.md')), [])
})

test('the check finds an id that the plan does not list', () => {
  const plan = '## 13. `Verify` list\n\n| V1 | a |\n\n## 14. Next\n| V9 | b |\n'
  assert.deepEqual(unknownMarkers('see V1, V9 and PV-1, TV2', plan), ['V9'])
})

test('the check finds private shapes', () => {
  const samples = [['a path', '/home/' + 'someone/x'], ['a mail', 'someone' + '@example.test'], ['a token', 'ghp' + '_abcdefghijklmnop'], ['a uuid', ['00000000', '0000', '4000', '8000', '000000000000'].join('-')]]
  for (const [what, text] of samples) assert.equal(hygieneProblems(text).length, 1, what)
  assert.deepEqual(hygieneProblems('plain words\nsecret name', ['secret name']), ['line 2: word of the private list'])
})
