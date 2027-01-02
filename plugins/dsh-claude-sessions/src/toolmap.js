/**
 * Show the tool calls of a Claude Code transcript as DSH history (tool-mapping).
 *
 * `mapCall` turns one recorded call into either a DSH call whose arguments fit
 * the DSH schema, or a text note that keeps the evidence without offering a
 * tool. The model imitates the calls it sees, so a call is shown only when the
 * tool exists here and the arguments are valid.
 *
 * The module is pure and total: it executes nothing, reads nothing, never throws
 * and gives the same output for the same input. All transcript text in a note is
 * fenced and capped, and a tool name is shown only after the charset check (T-20).
 */

import { fence, foldCompatibility } from './fence.js'
import { ARTIFACTS_PLUGIN, DSH_SCHEMAS, FAMILY_REASONS, LIST_TEXT, NOTE_TEXT, STATUS_WORDS, findRow } from './toolmap-table.js'

const SAFE_NAME = /^[A-Za-z0-9_.:-]{1,64}$/
const TEAMMATE_NAME = /^[a-z][a-z0-9-]{0,31}$/
const NUMERIC = /^-?\d+(\.\d+)?$/
const DESCRIPTION_CHARS = 40

/** A list longer than this is not rebuilt: the call becomes a note. */
export const MAX_LIST_ITEMS = 200
/** At most this many dropped key names are recorded per call. */
export const MAX_DROPPED_KEYS = 64

const DEFAULTS = Object.freeze({ argBytes: 4096, noteInputBytes: 500, noteResultBytes: 2000, noticeMaxLines: 40 })

const encoder = new TextEncoder()
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isName = (value) => typeof value === 'string' && TEAMMATE_NAME.test(value) && value !== 'lead'

/** A limit from the config; a missing or malformed one takes the default. */
function limitOf(config, key) {
  const value = isRecord(config) ? config[key] : undefined
  return Number.isSafeInteger(value) && value >= 0 ? value : DEFAULTS[key]
}

/** Cut to `maxBytes` UTF-8 bytes on a code-point boundary and count the rest. */
function cutUtf8(text, maxBytes) {
  const { read, written } = encoder.encodeInto(text, new Uint8Array(Math.min(maxBytes, 3 * text.length)))
  if (read === text.length) return { head: text, cut: 0 }
  return { head: text.slice(0, read), cut: encoder.encode(text).length - written }
}

/** Fence transcript text after a byte cap. The text is normalized before the
 * cut because the fence normalizes too and some characters grow when it does. */
function quote(kind, text, maxBytes) {
  const { head, cut } = cutUtf8(foldCompatibility(text), maxBytes)
  return fence(kind, cut === 0 ? head : `${head}\n[${cut} bytes cut]`)
}

/** JSON text of a recorded input; very deep nesting can exhaust the stack. */
function jsonText(value) {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return '(input too deeply nested)'
  }
}

/**
 * The name as shown to the model or the user: itself when it is safe, else
 * `unknown tool #n`.
 * @param {string} name - raw tool name.
 * @param {number} n - 1-based position among the names that cannot be shown.
 */
export function displayName(name, n) {
  if (typeof name === 'string' && SAFE_NAME.test(name)) return name
  return `unknown tool #${Number.isSafeInteger(n) && n > 0 ? n : 1}`
}

/** Table lookup only: what happens to calls of this tool. */
export function classify(name) {
  const { disposition, dsh, family, hint } = findRow(typeof name === 'string' ? name : '').row
  return { disposition, dsh, family, hint }
}

/** The DSH tool behind a Claude tool name, or null. Display data: it grants nothing. */
export function dshToolFor(claudeTool) {
  return typeof claudeTool === 'string' ? findRow(claudeTool).row.dsh : null
}

/** The hint of a row, unless it names a DSH tool that the agent cannot see. */
function usableHint(row, available) {
  return available instanceof Set && !row.hintTools.every((tool) => available.has(tool)) ? null : row.hint
}

/**
 * The family whose reason is shown for a tool: another one while the plugin Artifacts is
 * there. Without a list of tools nothing is said about that plugin.
 * @param {string} name - a tool name of the transcript.
 * @param {Set<string>|null} available - of `availableTools`.
 */
export function reasonFamily(name, available) {
  const { row } = findRow(typeof name === 'string' ? name : '')
  return available instanceof Set && available.has(ARTIFACTS_PLUGIN) ? row.pluginFamily ?? row.family : row.family
}

/** Convert the harmless type drifts of 3.3 rule 1. */
function coerce(value, spec) {
  if (typeof value === 'string') {
    if (spec.type === 'number' && NUMERIC.test(value.trim())) return Number(value)
    if (spec.type === 'boolean' && (value === 'true' || value === 'false')) return value === 'true'
    if (spec.type === 'array') return [value]
  }
  return value
}

/** True when `value` fits the compact schema `spec`; undeclared keys do not fit. */
function fits(value, spec) {
  switch (spec.type) {
    case 'array': return Array.isArray(value) && value.length <= MAX_LIST_ITEMS && value.every((item) => fits(item, spec.items))
    case 'object': return isRecord(value)
      && spec.required.every((key) => Object.hasOwn(value, key))
      && Object.keys(value).every((key) => Object.hasOwn(spec.properties, key) && fits(value[key], spec.properties[key]))
    case 'number': return Number.isFinite(value)
    case 'string': return typeof value === 'string' && (spec.enum === undefined || spec.enum.includes(value))
    default: return typeof value === spec.type
  }
}

/** Reads one input object and remembers which keys were used. */
class InputReader {
  constructor(input) {
    this.input = input
    this.used = new Set()
    this.coerced = new Set()
    this.dropped = new Set()
  }

  /** The value of the first alias key that is present; `""` counts as present. */
  take(keys, accept = (value) => value !== undefined) {
    const key = keys.find((k) => Object.hasOwn(this.input, k) && accept(this.input[k]))
    if (key === undefined) return undefined
    this.used.add(key)
    return this.input[key]
  }

  /** Coerce a value for the DSH parameter `to`. An optional one that does not
   * fit is left out and recorded, which keeps the rest of the call valid. */
  fit(to, value, spec, required) {
    if (value === undefined) return undefined
    const result = coerce(value, spec)
    if (result !== value) this.coerced.add(to)
    if (required || fits(result, spec)) return result
    this.drop(to)
    return undefined
  }

  /** Record a dropped key by name. Key names are transcript data too. */
  drop(key) {
    if (this.dropped.size < MAX_DROPPED_KEYS) this.dropped.add(SAFE_NAME.test(key) ? key : '(unsafe key)')
  }

  dropUnused() {
    for (const key of Object.keys(this.input)) if (!this.used.has(key)) this.drop(key)
  }

  /** Fold the record of a nested object into this one. */
  absorb(nested) {
    nested.dropUnused()
    for (const key of nested.dropped) this.drop(key)
    for (const key of nested.coerced) this.coerced.add(key)
  }
}

/** Set `args[to]` unless the value is absent. */
function assign(args, to, value) {
  if (value !== undefined) args[to] = value
}

/** Arguments from the alias lists of a row, or null when a needed one is absent. */
function aliasArguments(row, reader) {
  const schema = DSH_SCHEMAS[row.dsh]
  const args = {}
  for (const { to, from, orElse, needed } of row.args) {
    const value = reader.take(from) ?? orElse
    const required = needed === true || schema.required.includes(to)
    assign(args, to, reader.fit(to, value, schema.properties[to], required))
    if (needed && args[to] === undefined) return null
  }
  return args
}

function subagentArguments(row, reader) {
  const args = aliasArguments(row, reader)
  if (args.description === undefined && typeof args.prompt === 'string') {
    args.description = [...args.prompt.slice(0, 2 * DESCRIPTION_CHARS)].slice(0, DESCRIPTION_CHARS).join('')
  }
  if (args.name !== undefined && !isName(args.name)) {
    delete args.name
    reader.drop('name')
  }
  return args
}

/** Rebuild each item of a list with `build`, or null when one is unusable. */
function rebuildList(list, reader, build) {
  if (!Array.isArray(list) || list.length > MAX_LIST_ITEMS) return null
  const items = []
  for (const [index, item] of list.entries()) {
    if (!isRecord(item)) return null
    const nested = new InputReader(item)
    items.push(build(nested, index))
    reader.absorb(nested)
  }
  return items
}

function todoArguments(row, reader) {
  const todos = rebuildList(reader.take([row.list]), reader, (item) => {
    const word = item.take(['status'])
    const status = STATUS_WORDS.get(word)
    if (status === undefined) item.coerced.add('status-unknown')
    else if (status !== word) item.coerced.add('status')
    return { content: item.take(row.itemText), status: status ?? 'pending' }
  })
  return todos === null ? null : { todos }
}

/** The ids of a question list. Each is unique, because an answer refers to its
 * question by id: a recorded id is kept the first time, and `q<n>` with the next
 * free number stands for a missing or repeated one. */
class QuestionIds {
  constructor(questions) {
    this.recorded = new Set(Array.isArray(questions) ? questions.slice(0, MAX_LIST_ITEMS).map((item) => item?.id) : [])
    this.used = new Set()
  }

  next(own, index) {
    let id = own
    for (let n = index + 1; id === undefined || this.used.has(id); n++) id = this.recorded.has(`q${n}`) ? undefined : `q${n}`
    this.used.add(id)
    return id
  }
}

function questionArguments(row, reader) {
  const spec = DSH_SCHEMAS[row.dsh].properties.questions.items.properties
  const recorded = reader.take(['questions'])
  const ids = new QuestionIds(recorded)
  const questions = rebuildList(recorded, reader, (item, index) => {
    const own = item.take(['id'], (value) => typeof value === 'string' && value !== '')
    const id = ids.next(own, index)
    if (own !== undefined && id !== own) item.coerced.add('id')
    const question = { id, question: item.take(['question']) }
    assign(question, 'header', item.fit('header', item.take(['header']), spec.header, false))
    assign(question, 'options', optionList(item))
    assign(question, 'multi_select', item.fit('multi_select', item.take(['multiSelect', 'multi_select']), spec.multi_select, false))
    return question
  })
  return questions === null ? null : { questions }
}

/** The options of one question. A malformed list stays malformed on purpose:
 * the schema check then turns the whole call into a note. */
function optionList(item) {
  const options = coerce(item.take(['options']), { type: 'array' })
  if (!Array.isArray(options)) return options
  const records = options.map((option) => (typeof option === 'string' ? { label: option } : option))
  return rebuildList(records, item, (option) => {
    const result = { label: option.take(['label']) }
    assign(result, 'description', option.fit('description', option.take(['description']), { type: 'string' }, false))
    return result
  })
}

function messageArguments(teammate, reader) {
  reader.take(['to', 'recipient'])
  const message = reader.take(['message', 'content', 'text'], (value) => typeof value === 'string' && value !== '')
  return { agent: teammate, message }
}

/** The restored teammate a message was sent to, or null. Only a linked id that
 * was confirmed at import counts; a short name never does. */
function teammateOf(input, linked) {
  const to = new InputReader(input).take(['to', 'recipient'])
  if (typeof to !== 'string' || !to.startsWith('local_') || !(linked instanceof Map)) return null
  const name = linked.get(to)
  return isName(name) ? name : null
}

const BUILDERS = Object.freeze({ subagent: subagentArguments, todos: todoArguments, questions: questionArguments })

/** Cap every string of the finished arguments (3.3 rule 3). */
function capStrings(value, maxBytes) {
  if (typeof value === 'string') {
    const { head, cut } = cutUtf8(value, maxBytes)
    return cut === 0 ? value : `${head}…[truncated ${cut} bytes]`
  }
  if (Array.isArray(value)) return value.map((item) => capStrings(item, maxBytes))
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, capStrings(item, maxBytes)]))
  return value
}

const firstText = (input, keys) => {
  const key = isRecord(input) ? keys.find((k) => Object.hasOwn(input, k) && typeof input[k] === 'string' && input[k] !== '') : undefined
  return key === undefined ? null : input[key]
}

/** Notes whose text is a message of the earlier session, not its raw input. */
const MESSAGE_NOTES = Object.freeze({
  'end-of-turn': (input, say) => NOTE_TEXT.wrapUp(say(firstText(input, ['recap'])), askOf(input, say)),
  'subagent-report': (input, say) => NOTE_TEXT.handback(say(firstText(input, ['report', 'result', 'text', 'message']))),
  chapter: (input, say) => NOTE_TEXT.chapter(say(firstText(input, ['title']))),
})

function askOf(input, say) {
  const ask = isRecord(input) && Object.hasOwn(input, 'ask') ? input.ask : null
  if (ask === null || ask === undefined || ask === '') return null
  return say(typeof ask === 'string' ? ask : jsonText(ask))
}

const note = (disposition, family, text, hint = null) => ({ kind: 'note', disposition, family, text, hint })

/** The note for a tool that the table does not map. */
function rowNote(call, row) {
  const { input, config } = call
  const hint = usableHint(row, call.available)
  const message = MESSAGE_NOTES[row.family]
  if (message !== undefined) {
    const say = (text) => (text === null ? inputQuote(call) : quote('tool-input', text, limitOf(config, 'noteResultBytes')))
    return note(row.disposition, row.family, message(input, say), hint)
  }
  const text = row.disposition === 'note' && hint !== null
    ? NOTE_TEXT.alternative(call.shown, row.family, hint.replace(/\.$/, ''), inputQuote(call))
    : NOTE_TEXT.missing(call.shown, row.family, inputQuote(call))
  return note(row.disposition, row.family, text, hint)
}

function inputQuote({ input, config }) {
  return quote('tool-input', jsonText(input), limitOf(config, 'noteInputBytes'))
}

/**
 * Decide how one recorded tool call is shown in the DSH history.
 *
 * @param {{name: string, input: object}} use - the `ToolUse` block.
 * @param {{tsMs?: number|null, config?: object, linked?: Map<string, string>|null,
 *   available?: Set<string>|null, unknownIndex?: number}} ctx - `linked` maps the
 *   linked-session ids confirmed at import to teammate names; `available` holds
 *   the DSH tools of `NAMED_TOOLS` the agent can see (null: trust the table),
 *   and `ARTIFACTS_PLUGIN` while that plugin is there;
 *   `unknownIndex` is the `n` of `displayName` for a name that cannot be shown.
 * @returns {object} a `CallMapping` (tool-mapping 2).
 */
export function mapCall(use, ctx) {
  const { config, linked = null, available = null, unknownIndex } = ctx ?? {}
  const name = typeof use?.name === 'string' ? use.name : ''
  const { row, drift } = findRow(name)
  const call = { shown: displayName(name, unknownIndex), input: use?.input, config, available }
  if (row.disposition !== 'map') return rowNote(call, row)

  const input = isRecord(call.input) ? call.input : null
  const teammate = row.build === 'message' ? teammateOf(input ?? {}, linked) : null
  if (row.build === 'message' && teammate === null) {
    return note('note', row.family, NOTE_TEXT.noTeammate(call.shown, row.family, inputQuote(call)), 'no restored teammate for that id')
  }
  if (available instanceof Set && !available.has(row.dsh)) {
    return note('note', 'tool-disabled', NOTE_TEXT.disabled(call.shown, 'tool-disabled', row.dsh, inputQuote(call)))
  }
  if (row.list === 'items' && input !== null && input.items === undefined) {
    return note('note', row.family, NOTE_TEXT.planPointer(call.shown, row.family))
  }

  const reader = new InputReader(input ?? {})
  const build = teammate === null ? BUILDERS[row.build] ?? aliasArguments : () => messageArguments(teammate, reader)
  const args = input === null ? null : build(row, reader)
  if (args === null || !fits(args, { type: 'object', ...DSH_SCHEMAS[row.dsh] })) {
    return note('note', 'unmappable-arguments', NOTE_TEXT.unmappable(row.dsh, inputQuote(call)))
  }
  reader.dropUnused()
  return {
    kind: 'call',
    dsh: row.dsh,
    arguments: capStrings(args, limitOf(config, 'argBytes')),
    dropped: [...reader.dropped],
    coerced: [...reader.coerced],
    drift,
    resultShape: row.note === null ? 'same' : 'differs',
  }
}

const NO_OUTPUT = '(no output)'

/** The text of a result that has no tool to belong to. */
function resultText(blocks) {
  const parts = blocks.map((block) => (block.type === 'image' ? '[image omitted]' : block.text))
  return parts.join('\n') || NO_OUTPUT
}

/**
 * Decide how the result of a mapped call is shown (tool-mapping 3.7, 4).
 *
 * The result of a DSH call keeps its recorded blocks, which the normalizer has
 * already capped. The result of a note becomes one fenced text; it is empty when
 * the result was only an acknowledgement, and the caller then places nothing.
 *
 * @param {object} mapping - what `mapCall` returned for the call.
 * @param {{type: string, text?: string}[]} blocks - `Text` and `Image` blocks.
 * @param {boolean} isError - the recorded error flag.
 * @param {object} [config] - `ToolMapConfig`.
 * @returns {object} a `ResultMapping` (tool-mapping 2).
 */
export function mapResult(mapping, blocks, isError, config) {
  const usable = (Array.isArray(blocks) ? blocks : [])
    .filter((block) => block?.type === 'image' || (block?.type === 'text' && typeof block.text === 'string'))
  if (mapping?.kind === 'call') {
    return { kind: 'result', blocks: usable.length > 0 ? usable : [{ type: 'text', text: NO_OUTPUT }], isError: isError === true }
  }
  if (Object.hasOwn(MESSAGE_NOTES, mapping?.family ?? '')) return { kind: 'note-result', text: '' }
  return { kind: 'note-result', text: NOTE_TEXT.result(quote('tool-result', resultText(usable), limitOf(config, 'noteResultBytes'))) }
}

/** The usable entries of `ToolStat[]` with their row and shown name, in order. */
function readStats(stats) {
  let unsafe = 0
  return (Array.isArray(stats) ? stats : []).filter((stat) => typeof stat?.name === 'string').map(({ name, calls }) => {
    if (!SAFE_NAME.test(name)) unsafe++
    return { name, shown: displayName(name, unsafe), calls: Number.isSafeInteger(calls) && calls > 0 ? calls : 0, row: findRow(name).row }
  })
}

/** Most used first, then by name in code-unit order (never by locale). */
const byUse = (a, b) => b.calls - a.calls || (a.shown < b.shown ? -1 : a.shown > b.shown ? 1 : 0)

/** A header and at most `room` lines, with the count of the lines left out. */
function section(header, lines, room) {
  if (lines.length === 0) return []
  const rest = lines.length - room
  return [header, ...lines.slice(0, room), ...(rest > 0 ? [LIST_TEXT.more(rest)] : [])]
}

/**
 * The model-facing lists of tools that are missing or differ here (6). Only
 * checked tool names come from the transcript; all other text is fixed.
 *
 * @param {{name: string, calls: number}[]} stats - `ToolStat[]` of the model.
 * @param {{available?: Set<string>|null, maxLines?: number}} [opts] - `maxLines`
 *   bounds the tool lines of both lists together (default 40).
 * @returns {string} the lists, or an empty string when there is nothing to say.
 */
export function unavailable(stats, opts) {
  const { available = null, maxLines } = opts ?? {}
  const room = limitOf({ noticeMaxLines: maxLines }, 'noticeMaxLines')
  const missing = []
  const renamed = []
  for (const { name, shown, calls, row } of readStats(stats).sort(byUse)) {
    const mapped = row.disposition === 'map'
    if (mapped && available instanceof Set && !available.has(row.dsh)) {
      missing.push(LIST_TEXT.missing(shown, calls, LIST_TEXT.disabled(row.dsh), null))
    } else if (mapped) {
      renamed.push(LIST_TEXT.renamed(shown, row.dsh, row.detail))
    } else {
      missing.push(LIST_TEXT.missing(shown, calls, FAMILY_REASONS[reasonFamily(name, available)], usableHint(row, available)))
    }
  }
  return [
    ...section(LIST_TEXT.missingHeader, missing, room),
    ...section(LIST_TEXT.renamedHeader, renamed, Math.max(0, room - missing.length)),
  ].join('\n')
}

/**
 * One line per mapped tool in the history whose result has another shape here.
 * A tool that is not available gets no line: `unavailable` already lists it.
 * @param {{name: string, calls: number}[]} stats - `ToolStat[]` of the model.
 * @param {{available?: Set<string>|null}} [opts]
 * @returns {string[]} distinct lines in first-seen order.
 */
export function toolNotes(stats, opts) {
  const { available = null } = opts ?? {}
  const visible = ({ row }) => typeof row.note === 'string' && !(available instanceof Set && !available.has(row.dsh))
  return [...new Set(readStats(stats).filter(visible).map(({ row }) => row.note))]
}
