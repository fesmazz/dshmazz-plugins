#!/usr/bin/env node
/**
 * Size and speed with real-sized pages, for docs/artifacts/acceptance.md. It prints a table
 * and judges nothing: times belong to one machine, so no test has a limit on them.
 * Everything happens in a folder below `os.tmpdir()`, which goes at the end.
 *
 * Usage: node scripts/measure.js
 */

import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { readConfig, storeLimits } from '../src/config.js'
import { createDocumentOf } from '../src/document.js'
import { createStore } from '../src/store.js'

const MIB = 1024 * 1024
const WORKSPACE = '/work/one'
const ROUNDS = 7
const home = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'dsh-artifacts-measure-'))
const documentOf = createDocumentOf()
const rows = []
const sizeText = (bytes) => (bytes < MIB ? `${(bytes / 1024).toFixed(0)} KiB` : `${(bytes / MIB).toFixed(1)} MiB`)

/** A store of its own for each case, so that none slows another down. */
function openStore(name, settings = {}) {
  const dataRoot = join(home, name)
  fs.mkdirSync(dataRoot, { mode: 0o700 })
  return { dataRoot, store: createStore({ dataRoot, limits: storeLimits(readConfig(settings).config) }) }
}

/** The middle time of some rounds, and the longest time that all other work had to wait. */
async function measure(what, call, rounds = ROUNDS) {
  const times = []
  const delay = monitorEventLoopDelay({ resolution: 1 })
  delay.enable()
  let result
  for (let n = 0; n < rounds; n++) {
    const from = performance.now()
    result = await call(n)
    times.push(performance.now() - from)
    if (result?.ok === false) throw new Error(`${what}: ${result.code}`)
    await new Promise((resolve) => { setImmediate(resolve) })
  }
  delay.disable()
  times.sort((a, b) => a - b)
  rows.push([what, `${times[Math.floor(rounds / 2)].toFixed(1)} ms`, `${times.at(-1).toFixed(1)} ms`, `${(delay.max / 1e6).toFixed(0)} ms`])
  return result
}
const note = (what, value) => rows.push([what, value, '', ''])

/** Ordinary lines of a page, with numbers that differ. */
function pageOf(bytes) {
  const lines = []
  for (let size = 0, n = 0; size < bytes; n++) {
    const line = `<tr><td class="name">Row ${n}</td><td>${(n * 7919) % 100003}</td><td>"quoted" &amp; more</td></tr>\n`
    lines.push(line)
    size += line.length
  }
  return lines.join('').slice(0, bytes)
}
const inputOf = (html, more = {}) => ({ title: 'A page', html, workspace: WORKSPACE, sessionId: 'session-1', ...more })

async function largePage() {
  const { store } = openStore('large')
  const html = pageOf(5 * MIB)
  const made = await measure('5 MiB page: create', (n) => store.create(inputOf(html, { title: `Page ${n}` })))
  const version = await measure('5 MiB page: read', () => store.read({ id: made.id, version: 1 }))
  const text = await measure('5 MiB page: build the document', () => documentOf({ ...version, images: [] }))
  note('5 MiB page: size of the document', sizeText(Buffer.byteLength(text)))
}

async function fullList() {
  const { dataRoot, store } = openStore('full')
  const first = await store.create(inputOf(pageOf(20_000)))
  for (let version = 1; version < 10; version++) await store.update({ id: first.id, baseVersion: version, html: pageOf(20_000 + version) })
  const root = join(dataRoot, 'dsh-artifacts')
  const meta = JSON.parse(fs.readFileSync(join(root, first.id, 'meta.json'), 'utf8'))
  const letters = 'abcdefghijklmnopqrstuvwxyz234567'
  for (let n = 1; n < 1000; n++) {
    const id = Array.from({ length: 16 }, (_, place) => letters[Math.floor(n / 32 ** place) % 32]).join('')
    fs.cpSync(join(root, first.id), join(root, id), { recursive: true })
    fs.writeFileSync(join(root, id, 'meta.json'), JSON.stringify({ ...meta, id, title: `Page ${n}` }), { mode: 0o600 })
  }
  const listed = await measure('1,000 artifacts with 10 versions: list', () => store.list({}))
  note('1,000 artifacts with 10 versions: rows', String(listed.items?.length ?? listed.rows?.length))
  await measure('1,000 artifacts with 10 versions: update of one', (n) => store.update({ id: first.id, baseVersion: 10 + n, html: pageOf(30_000 + n) }))
}

async function manyVersions() {
  const { dataRoot, store } = openStore('versions', { 'artifacts.maxVersions': 200 })
  const { id } = await store.create(inputOf(pageOf(20_000)))
  await measure('200 versions: each update', (n) => store.update({ id, baseVersion: n + 1, html: pageOf(20_001 + n) }), 199)
  await measure('200 versions: list', () => store.list({}))
  await measure('200 versions: read the first', () => store.read({ id, version: 1 }))
  note('200 versions: meta.json', sizeText(fs.statSync(join(dataRoot, 'dsh-artifacts', id, 'meta.json')).size))
}

async function chartAndImages() {
  const { store } = openStore('images')
  const images = Array.from({ length: 20 }, (_, n) => ({ name: `image-${n}`, type: 'png', data: Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), randomBytes(200 * 1024)]) }))
  const html = `<canvas id="c"></canvas><script>new Chart(document.getElementById('c'), {})</script>\n${images.map(({ name }) => `<img src="asset:${name}" alt="">`).join('\n')}\n${pageOf(50_000)}`
  const made = await measure('Chart and 20 images of 200 KiB: create', (n) => store.create(inputOf(html, { title: `Page ${n}`, assets: images, libraries: [{ name: 'chart', version: '4.6.4' }] })))
  const version = await measure('Chart and 20 images: read with the images', () => store.read({ id: made.id, version: 1, withImages: true }))
  const text = await measure('Chart and 20 images: build the document', () => documentOf(version))
  note('Chart and 20 images: stored', sizeText(made.bytes))
  note('Chart and 20 images: size of the document', sizeText(Buffer.byteLength(text)))
}

try {
  await largePage()
  await fullList()
  await manyVersions()
  await chartAndImages()
  console.log(`Node ${process.version}, ${process.platform}, ${cpus()[0]?.model}\n`)
  console.log('| Case | Middle | Longest | Others waited at most |\n|---|---|---|---|')
  for (const row of rows) console.log(`| ${row.join(' | ')} |`)
} finally {
  fs.rmSync(home, { recursive: true, force: true })
}
