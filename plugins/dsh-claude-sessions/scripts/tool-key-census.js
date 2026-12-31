#!/usr/bin/env node
/**
 * Key census of a Claude Code store (tool-mapping 8.2).
 *
 * Prints, for each tool name, the input key names and the result part types with
 * their counts. It never prints a value, an id or a path. An input key can itself
 * be an id or a value (a map keyed by message id, address or person), so a key is
 * shown only when it is built from words like a parameter name; any other key
 * prints as a fixed placeholder. A single plain word cannot be told from a name,
 * so read the output before you share it. The tools of MCP servers are counted
 * together, except those of the public table in `src/toolmap-table.js`, whose
 * alias lists the output is compared with.
 *
 * Usage:  node scripts/tool-key-census.js <store-dir>
 *
 * It reads only through the read-only seam, one bounded chunk at a time, and is
 * run by the owner of the store on their own machine.
 */

import { resolve } from 'node:path'
import { createSeam } from '../src/store-fs.js'
import { normalizeConfig } from '../src/config.js'
import { listRows } from '../src/toolmap-table.js'

const CHUNK_BYTES = 1024 * 1024
const MAX_TOOLS = 1000
const MAX_KEYS = 200
/** Calls of one transcript that wait for their result; later ones count as `<no call>`. */
export const MAX_OPEN_CALLS = 100000
const SAFE_NAME = /^[A-Za-z0-9_.:-]{1,128}$/
const TABLE_TOOLS = new Set(listRows().map(({ name }) => name))
const MCP_NAME = /^mcp__/i

/** Prefixes of ids and secrets whose tail may have no digit. */
const ID_PREFIX = /^(?:(?:srv)?toolu_|[spr]k[-_]|gh[a-z]_|github_pat_|glpat-|xox[a-z]-|eyJ|local_[0-9a-f]{6,}$)/
const WORD = /^(?:[A-Za-z]{1,16}\d?|base(?:32|64)|sha(?:256|512)|utf16)$/
const MAX_NAME_CHARS = 40
const MAX_WORDS = 6
const LINE_CAP_BYTES = normalizeConfig({}).config['limits.lineCapBytes']

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** True for a name made of words, like `file_path`, `multiSelect` or `-i`. */
function isParameterName(name) {
  if (name.length > MAX_NAME_CHARS || ID_PREFIX.test(name)) return false
  const words = name.split(/[_-]+|(?<=[a-z])(?=[A-Z])/).filter((word) => word !== '')
  // Many tiny camel-case pieces are a random string, not words.
  const random = words.length > 2 && words.join('').length < 2.5 * words.length
  return words.length > 0 && words.length <= MAX_WORDS && !random && words.every((word) => WORD.test(word))
}

/** A key or type name that is safe to print, else a fixed placeholder. */
export function publicName(name) {
  if (typeof name !== 'string' || !SAFE_NAME.test(name)) return '<unsafe name>'
  return isParameterName(name) ? name : '<id>'
}

/** A tool name that is safe to print. The name of an MCP server can tell who a
 * client or an employer is, so only the names of our own table are shown. */
export function publicToolName(name) {
  if (TABLE_TOOLS.has(name)) return name
  return typeof name === 'string' && MCP_NAME.test(name) ? 'mcp__<server>__<tool>' : publicName(name)
}

/** Count `name` in a map of bounded size. */
function count(map, name, cap) {
  const key = map.has(name) || map.size < cap ? name : '<other>'
  map.set(key, (map.get(key) ?? 0) + 1)
}

function toolEntry(tools, name) {
  const key = tools.has(name) || tools.size < MAX_TOOLS ? name : '<other>'
  if (!tools.has(key)) tools.set(key, { calls: 0, inputs: new Map(), results: new Map() })
  return tools.get(key)
}

function countCall(tools, openCalls, block) {
  const name = publicToolName(block.name)
  const entry = toolEntry(tools, name)
  entry.calls++
  const keys = isRecord(block.input) ? Object.keys(block.input).map(publicName) : ['<not an object>']
  for (const key of keys) count(entry.inputs, key, MAX_KEYS)
  if (typeof block.id === 'string' && openCalls.size < MAX_OPEN_CALLS) openCalls.set(block.id, name)
}

function countResult(tools, openCalls, block) {
  const entry = toolEntry(tools, openCalls.get(block.tool_use_id) ?? '<no call>')
  openCalls.delete(block.tool_use_id)
  const parts = Array.isArray(block.content) ? block.content : [block.content]
  for (const part of parts) count(entry.results, isRecord(part) ? publicName(part.type) : part === undefined || part === null ? '<none>' : typeof part, MAX_KEYS)
}

/** Count the tool blocks of one transcript line; returns false for a bad line. */
function countLine(tools, openCalls, line) {
  let parsed
  try {
    parsed = JSON.parse(line)
  } catch {
    return false
  }
  const content = parsed?.message?.content
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type === 'tool_use') countCall(tools, openCalls, block)
    else if (block?.type === 'tool_result') countResult(tools, openCalls, block)
  }
  return true
}

/** Stream the complete lines of an open file; a line over the cap is skipped. */
async function eachLine(seam, fd, size, onLine, onSkip) {
  const buffer = Buffer.alloc(CHUNK_BYTES)
  let pending = []
  let pendingBytes = 0
  const add = (piece) => {
    pendingBytes += piece.length
    if (pendingBytes <= LINE_CAP_BYTES) pending.push(Buffer.from(piece))
    else pending = []
  }
  for (let position = 0; position < size;) {
    const read = await seam.read(fd, buffer, 0, Math.min(CHUNK_BYTES, size - position), position)
    if (!read.ok || read.value.bytesRead === 0) return
    const chunk = buffer.subarray(0, read.value.bytesRead)
    position += chunk.length
    let start = 0
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      add(chunk.subarray(start, end))
      if (pendingBytes > LINE_CAP_BYTES) onSkip()
      else if (pendingBytes > 0) onLine(Buffer.concat(pending).toString('utf8'))
      pending = []
      pendingBytes = 0
      start = end + 1
    }
    add(chunk.subarray(start))
  }
}

/**
 * Read every transcript of a store and count tool keys.
 * @param {string} storeDir - the store root, with one folder per project.
 * @returns {Promise<{files: number, skippedFiles: number, skippedLines: number, tools: Map<string, object>}>}
 */
export async function census(storeDir) {
  const store = resolve(storeDir)
  // The user folder root is required by the seam and never read here.
  const seam = createSeam({ store, userClaude: store })
  const report = { files: 0, skippedFiles: 0, skippedLines: 0, tools: new Map() }
  const folders = await seam.readdir('store', [])
  if (!folders.ok) throw new Error(`census: cannot read the store (${folders.code})`)
  const skipLine = () => { report.skippedLines++ }
  for (const folder of folders.value) {
    const names = await seam.readdir('store', [folder])
    for (const name of names.ok ? names.value.filter((entry) => entry.endsWith('.jsonl')) : []) {
      const opened = await seam.open('store', [folder, name])
      if (!opened.ok) {
        report.skippedFiles++
        continue
      }
      report.files++
      const openCalls = new Map()
      try {
        await eachLine(seam, opened.value.fd, opened.value.stat.size, (line) => { if (!countLine(report.tools, openCalls, line)) skipLine() }, skipLine)
      } finally {
        await seam.close(opened.value.fd)
      }
    }
  }
  return report
}

const byName = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)
const formatCounts = (map) => [...map].sort(byName).map(([name, n]) => `${name} ${n}`).join(', ') || '(none)'

/** The report as text: names and counts only. */
export function formatCensus({ files, skippedFiles, skippedLines, tools }) {
  const lines = [`transcripts ${files}, skipped files ${skippedFiles}, skipped lines ${skippedLines}`]
  for (const [name, { calls, inputs, results }] of [...tools].sort(byName)) {
    lines.push(`${name}: calls ${calls}`, `  input keys: ${formatCounts(inputs)}`, `  result parts: ${formatCounts(results)}`)
  }
  return lines.join('\n')
}

if (process.argv[1]?.endsWith('tool-key-census.js')) {
  if (process.argv.length !== 3) {
    console.error('Usage: node scripts/tool-key-census.js <store-dir>')
    process.exitCode = 2
  } else {
    try {
      console.log(formatCensus(await census(process.argv[2])))
    } catch (error) {
      // The message is fixed text with a code; it never holds the path.
      console.error(error.message)
      process.exitCode = 1
    }
  }
}
