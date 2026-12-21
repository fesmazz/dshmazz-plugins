#!/usr/bin/env node
/**
 * Synthetic frozen-model builder (session-import.md 10, plan section 4
 * "Frozen models"). This is the source of `test/fixtures/models/*.json`; the
 * files are committed and changed only by a contract PR. Deterministic and
 * neutral: every id is an invented label, never a uuid, `local_` id, token or
 * personal path, so the committed fixtures stay hygiene-clean.
 *
 * Usage:  node test/fixtures/make-model.js --update
 * API:    makeModel(name) -> a fresh NormalizedSession (schemaVersion 1.1)
 *
 * Nothing here runs `claude`, reads credentials or touches a real transcript.
 * This file has no top-level side effects: `node --test` loads it, so the CLI
 * runs only when `--update` is present.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const MODEL_DIR = join(dirname(fileURLToPath(import.meta.url)), 'models')

// ---- neutral content ----
const textBlock = (text) => ({ type: 'text', text })
const imageBlock = (mediaType = 'image/png') => ({ type: 'image', mediaType, bytesBase64: null, omitted: true })
const reasoningBlock = (text) => ({ type: 'reasoning', text })
const toolUseBlock = (callId, name, input = {}) => ({ type: 'tool_use', callId, name, input })

let ts = 0
const time = () => { ts += 1; return 1700000000000 + ts }

// ---- entry builders ----
const summaryEntry = (id, text) => ({ kind: 'summary', id, tsMs: time(), text })
const userEntry = (id, blocks) => ({ kind: 'user', id, tsMs: time(), authority: 'user', blocks })
const assistantEntry = (id, model, blocks) => ({ kind: 'assistant', id, tsMs: time(), model, blocks })
const resultEntry = (id, callId, blocks, extra = {}) => ({
  kind: 'tool_result', id, tsMs: time(), callId, isError: false, synthetic: false, blocks, truncated: null, sidecar: null, ...extra,
})
const noticeEntry = (id, noticeKind, text) => ({ kind: 'notice', id, tsMs: time(), authority: 'none', noticeKind, text })

function truncation(entriesDropped = 0, bytesCut = 0, reasons = []) {
  return { entriesDropped, bytesCut, reasons }
}

/** Shared source/identity/context scaffolding around the per-kind entries. */
function modelOf(name, { mode, entries, tools = [], links = [], interruptedTail = false, summaryEntryId = null }) {
  ts = 0
  return {
    schemaVersion: '1.1',
    source: {
      transcriptId: `transcript-${name}`,
      storeKey: 'frozen-store',
      byteLength: 4096,
      mtimeMs: 1700000000000,
      stable: true,
      linesRead: 8,
      linesSkipped: {},
      clientVersions: ['2.1.353'],
    },
    identity: {
      title: `frozen ${name}`,
      titleSource: 'custom-title',
      agentName: 'demo-agent',
      mode: 'normal',
      cwdRecorded: `/Users/example/work/demo-${name}`,
      cwdRelocated: null,
      models: ['synthetic-model'],
      firstAtMs: 1700000000000,
      lastAtMs: 1700000001000,
    },
    context: {
      mode,
      ...(summaryEntryId === null ? {} : { summaryEntryId }),
      ...(mode === 'compacted' ? { compaction: { trigger: 'auto', preTokens: 5000, postTokens: 2000 } } : {}),
      spliceBasis: 'inferred',
      preservedCount: mode === 'compacted' ? 1 : 0,
      postCount: 2,
      interruptedTail,
      truncation: truncation(),
    },
    entries,
    tools,
    links,
    diagnostics: { warnings: [] },
  }
}

// ---- the seven frozen kinds ----

function compacted() {
  return modelOf('compacted', {
    mode: 'compacted',
    summaryEntryId: 'entry-summary',
    entries: [
      summaryEntry('entry-summary', 'Earlier work summarized by another system.'),
      userEntry('entry-user-1', [textBlock('Continue the frozen compacted session.')]),
      assistantEntry('entry-assistant-1', 'synthetic-model', [
        textBlock('I read the earlier notes.'),
        toolUseBlock('call-read-1', 'Read', { path: 'notes.txt' }),
      ]),
      resultEntry('entry-result-1', 'call-read-1', [textBlock('the earlier notes')]),
      noticeEntry('entry-notice-1', 'peer-message', 'A teammate sent a note.'),
      userEntry('entry-user-2', [textBlock('Keep going.')]),
    ],
    tools: [{ name: 'Read', calls: 1, mapped: 'unknown' }],
    links: [{ localId: null, claudeId: 'linked-frozen-child', via: 'reminder', asserter: 'parent-reminder', ambiguous: false, nameHint: 'child' }],
  })
}

function whole() {
  return modelOf('whole', {
    mode: 'whole',
    entries: [
      userEntry('entry-user-1', [textBlock('Start a fresh frozen session.')]),
      assistantEntry('entry-assistant-1', 'synthetic-model', [
        textBlock('Starting now.'),
        toolUseBlock('call-edit-1', 'Edit', { path: 'demo.txt', new_text: 'neutral' }),
      ]),
      resultEntry('entry-result-1', 'call-edit-1', [textBlock('edit applied')]),
      userEntry('entry-user-2', [textBlock('Now verify it.')]),
      assistantEntry('entry-assistant-2', 'synthetic-model', [textBlock('Verified.')]),
    ],
    tools: [{ name: 'Edit', calls: 1, mapped: 'unknown' }],
    links: [],
  })
}

function interruptedTail() {
  return modelOf('interrupted-tail', {
    mode: 'whole',
    interruptedTail: true,
    entries: [
      userEntry('entry-user-1', [textBlock('Run the long task.')]),
      assistantEntry('entry-assistant-1', 'synthetic-model', [
        textBlock('Starting the long task.'),
        toolUseBlock('call-bash-1', 'Bash', { command: 'neutral command' }),
      ]),
      resultEntry('entry-result-1', 'call-bash-1', [textBlock('interrupted: outcome unknown')], { synthetic: true, isError: true }),
    ],
    tools: [{ name: 'Bash', calls: 1, mapped: 'unknown' }],
    links: [],
  })
}

function peerMessages() {
  return modelOf('peer-messages', {
    mode: 'whole',
    entries: [
      userEntry('entry-user-1', [textBlock('Begin the review.')]),
      noticeEntry('entry-notice-1', 'peer-message', 'A teammate asked for a review.'),
      assistantEntry('entry-assistant-1', 'synthetic-model', [textBlock('Reviewing.')]),
      noticeEntry('entry-notice-2', 'peer-message', 'A teammate added a note.'),
      userEntry('entry-user-2', [textBlock('Continue.')]),
    ],
    tools: [],
    links: [],
  })
}

function unclassifiedNotices() {
  return modelOf('unclassified-notices', {
    mode: 'whole',
    entries: [
      userEntry('entry-user-1', [textBlock('A real prompt.')]),
      noticeEntry('entry-notice-1', 'user-unclassified', 'An earlier message whose origin was not established.'),
      assistantEntry('entry-assistant-1', 'synthetic-model', [textBlock('Understood.')]),
      noticeEntry('entry-notice-2', 'user-unclassified', 'Another unclassified line.'),
    ],
    tools: [],
    links: [],
  })
}

function images() {
  return modelOf('images', {
    mode: 'whole',
    entries: [
      userEntry('entry-user-1', [textBlock('Inspect this image.'), imageBlock('image/png')]),
      assistantEntry('entry-assistant-1', 'synthetic-model', [
        textBlock('Inspecting the image.'),
        toolUseBlock('call-read-1', 'Read', { path: 'image.png' }),
      ]),
      resultEntry('entry-result-1', 'call-read-1', [textBlock('image contents'), imageBlock('image/png')]),
    ],
    tools: [{ name: 'Read', calls: 1, mapped: 'unknown' }],
    links: [],
  })
}

function unsupportedTools() {
  return modelOf('unsupported-tools', {
    mode: 'whole',
    entries: [
      userEntry('entry-user-1', [textBlock('Use several tools.')]),
      assistantEntry('entry-assistant-1', 'synthetic-model', [
        toolUseBlock('call-known-1', 'Read', { path: 'demo.txt' }),
        toolUseBlock('call-unknown-1', 'ccd_session_view', { id: 'neutral' }),
        toolUseBlock('call-note-1', 'mcp__unknown__tool', { x: 1 }),
      ]),
      resultEntry('entry-result-1', 'call-known-1', [textBlock('file contents')]),
      resultEntry('entry-result-2', 'call-unknown-1', [textBlock('desktop tool result')]),
      resultEntry('entry-result-3', 'call-note-1', [textBlock('unmapped tool result')]),
    ],
    tools: [
      { name: 'Read', calls: 1, mapped: 'unknown' },
      { name: 'ccd_session_view', calls: 1, mapped: 'note' },
      { name: 'mcp__unknown__tool', calls: 1, mapped: 'note' },
    ],
    links: [],
  })
}

export const MODEL_NAMES = ['compacted', 'whole', 'interrupted-tail', 'peer-messages', 'unclassified-notices', 'images', 'unsupported-tools']

const BUILDERS = { compacted, whole, 'interrupted-tail': interruptedTail, 'peer-messages': peerMessages, 'unclassified-notices': unclassifiedNotices, images, 'unsupported-tools': unsupportedTools }

/** Build one fresh frozen model (never mutated by callers). */
export function makeModel(name) {
  const builder = BUILDERS[name]
  if (!builder) throw new Error(`unknown model "${name}"`)
  return builder()
}

/** Rebuild every frozen model and write it to `test/fixtures/models/*.json`. */
export function updateModels(dir = MODEL_DIR) {
  mkdirSync(dir, { recursive: true })
  for (const name of MODEL_NAMES) {
    const text = `${JSON.stringify(makeModel(name), null, 2)}\n`
    writeFileSync(join(dir, `${name}.json`), text, 'utf8')
  }
}

if (process.argv.slice(2).includes('--update')) {
  updateModels()
}
