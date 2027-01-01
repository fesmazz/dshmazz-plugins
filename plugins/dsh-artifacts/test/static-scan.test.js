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
  for (const text of [
    "import fs from 'node:fs'", "import { readFile } from 'fs/promises'", 'import "node:fs"', "export { rm } from 'node:fs'",
    "const fs = await import('node:fs')", "const fs = require('fs')", "import {\n  rm,\n} from 'node:fs/promises'",
  ]) {
    assert.ok(isRefused(text), text)
    assert.ok(isRefused(text, 'src/store.js'), text)
    assert.ok(!isRefused(text, 'src/store-fs.js'), text)
  }
  assert.ok(!isRefused("import fs from 'node:fs'\nfs.readFileSync(x)", 'src/shelf.js'))
  assert.ok(isRefused("import fs from 'node:fs'\nfs.writeFileSync(x, y)", 'src/shelf.js'))
})

test('a listener or a network module is refused outside its files', () => {
  for (const text of ["import http from 'node:http'", "import net from 'net'", 'server.listen(0)', 'createServer(handler)']) {
    assert.ok(isRefused(text), text)
    assert.ok(!isRefused(text, 'src/proxy.js'), text)
    assert.ok(!isRefused(text, 'src/preview-server.js'), text)
  }
})

test('programs, workers, packages and hidden loading are refused everywhere', () => {
  for (const text of [
    "import { spawn } from 'node:child_process'", "import { Worker } from 'node:worker_threads'", "import vm from 'vm'",
    "import x from '@deepseek-ai/dsh-tools'", "import x from 'left-pad'", "import x from '/tmp/x.js'",
    'await import(name)', 'await import(`node:fs`)', "await import('node:' + 'fs')", "process.getBuiltinModule('fs')", 'eval(text)', 'new Function(text)',
  ]) for (const file of ['src/store-fs.js', 'src/launcher.js', 'src/proxy.js', 'index.js', 'client.js']) assert.ok(isRefused(text, file), `${file}: ${text}`)
  assert.ok(!isRefused("const react = require('react')", 'client.js'))
  assert.ok(isRefused("const react = require('react')", 'index.js'))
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
