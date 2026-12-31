/**
 * Claude settings as restrict-only plain data (C3;
 * instructions-and-settings.md section 5).
 *
 * Only `permissions.deny` and `permissions.ask` are kept, compiled to rules. An
 * `allow` rule, a permission mode, hooks, `env` and every other key are dropped
 * while parsing and reported by a name of a closed list or as `other`, so no
 * settings file can widen what DSH allows (TB4).
 *
 * `matchRule` is pure and conservative: when it cannot decide, the rule matches,
 * because a restriction that applies too often is safe and one that is missed is
 * not. Each decision has one work budget, so no rule and no call can hold the
 * Host; when it is spent, the rule matches. No `RegExp` is built from settings
 * text. The policy listener (C8) owns the enforcement.
 */

import { posix } from 'node:path'
import { normalizeSkillName } from './agents-skills.js'
import { registerCodes } from './codes.js'
import { isErr, ok } from './result.js'
import { dshToolFor } from './toolmap.js'

registerCodes('settings', {
  'settings-invalid': 'warning',
  'settings-refused': 'warning',
  'rules-limit': 'warning',
  'rule-invalid': 'warning',
  'rule-unmapped-tool': 'warning',
})

const MAX_SETTINGS_BYTES = 256 * 1024
const MAX_RULES = 1000
const MAX_RULE_CHARS = 512

const SOURCES = [
  { source: 'user', area: 'user', segments: ['settings.json'] },
  { source: 'project', area: 'project', segments: ['.claude', 'settings.json'] },
  { source: 'local', area: 'project', segments: ['.claude', 'settings.local.json'] },
]

/** The setting names that may be shown; every other key is counted as `other`. */
const PERMISSION_KEYS = new Set(['allow', 'defaultMode', 'additionalDirectories', 'disableBypassPermissionsMode'])
const TOP_LEVEL_KEYS = new Set([
  'hooks', 'disableAllHooks', 'env', 'apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'statusLine',
  'mcpServers', 'enableAllProjectMcpServers', 'enabledMcpjsonServers', 'enabledPlugins', 'extraKnownMarketplaces',
  'model', 'outputStyle', 'sandbox', 'cleanupPeriodDays', 'forceLoginMethod',
])
/** Keys reported with the number of their entries and a reason of their own. */
const COUNTED_REASONS = { allow: 'allow-never-widens', hooks: 'hooks-not-executed', env: 'env-not-applied' }

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

/** Fixed pattern. `[^]`, because a specifier may hold any character but NUL. */
const RULE_RE = /^([A-Za-z][A-Za-z0-9_]*)(?:\(([^]*)\))?$/

/** One Claude rule gives a rule for each DSH tool of the same kind. */
const TOOL_GROUPS = { edit: ['edit', 'write'], subagent: ['subagent', 'subagent_fork'] }

/**
 * Compile one rule string.
 * @param {unknown} raw - an entry of `permissions.deny` or `permissions.ask`.
 * @param {'user'|'project'|'local'} source
 * @returns {{rules: {tool: string, claudeTool: string, specifier: string|null, source: string, raw: string}[]}
 *   | {reject: string}} one rule for each DSH tool, because an edit rule also covers `write`.
 */
export function compileRule(raw, source) {
  if (typeof raw !== 'string' || raw.includes('\0')) return { reject: 'rule-invalid' }
  const match = RULE_RE.exec(raw.trim())
  if (match === null) return { reject: 'rule-invalid' }
  const claudeTool = match[1]
  const tool = dshToolFor(claudeTool)
  if (tool === null) return { reject: 'rule-unmapped-tool' }
  const text = (match[2] ?? '').trim()
  // `Tool()` and `Tool(*)` restrict every call, like the bare name.
  const specifier = text === '' || text === '*' || text === ':*' ? null : text
  return { rules: (TOOL_GROUPS[tool] ?? [tool]).map((name) => ({ tool: name, claudeTool, specifier, source, raw })) }
}

/** Compile a `deny` or `ask` list within the limits. */
function compileList(list, source, count) {
  if (list === undefined) return []
  if (!Array.isArray(list)) {
    count('rule-invalid')
    return []
  }
  if (list.length > MAX_RULES) count('rules-limit', list.length - MAX_RULES)
  const rules = []
  for (const raw of list.slice(0, MAX_RULES)) {
    const compiled = typeof raw === 'string' && raw.length > MAX_RULE_CHARS ? { reject: 'rules-limit' } : compileRule(raw, source)
    if (compiled.reject !== undefined) count(compiled.reject)
    else rules.push(...compiled.rules)
  }
  return rules
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/** Number of entries of a dropped value; its keys and values are never kept. */
function entryCount(value) {
  if (Array.isArray(value)) return value.length
  return isRecord(value) ? Object.keys(value).length : 0
}

/** The report of the dropped keys of one file. */
function reportIgnored(settings, permissions, source) {
  const known = []
  let unknown = 0
  const visit = (record, names, kept) => {
    for (const key of Object.keys(record)) {
      if (kept.includes(key)) continue
      if (!names.has(key)) unknown++
      else if (Object.hasOwn(COUNTED_REASONS, key)) known.push({ source, key, reason: COUNTED_REASONS[key], count: entryCount(record[key]) })
      else known.push({ source, key, reason: 'not-applied' })
    }
  }
  visit(permissions, PERMISSION_KEYS, ['deny', 'ask'])
  visit(settings, TOP_LEVEL_KEYS, ['permissions'])
  if (unknown > 0) known.push({ source, key: 'other', reason: 'unknown-key', count: unknown })
  return known
}

function parseObject(text) {
  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, ''))
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

/**
 * Project one settings file on its restrictions.
 * @param {string} text - the file content.
 * @param {'user'|'project'|'local'} source
 * @returns {{deny: object[], ask: object[], allowIgnored: number,
 *   ignored: {source: string, key: string, reason: string, count?: number}[], warnings: {code: string, count: number}[]}}
 */
export function parseSettings(text, source) {
  const counts = new Map()
  const count = (code, by = 1) => counts.set(code, (counts.get(code) ?? 0) + by)
  const settings = parseObject(text)
  const listed = settings !== null && Object.hasOwn(settings, 'permissions') ? settings.permissions : {}
  if (settings === null || !isRecord(listed)) count('settings-invalid')
  const permissions = isRecord(listed) ? listed : {}
  const own = (key) => (Object.hasOwn(permissions, key) ? permissions[key] : undefined)
  return {
    deny: compileList(own('deny'), source, count),
    ask: compileList(own('ask'), source, count),
    allowIgnored: entryCount(own('allow')),
    ignored: settings === null ? [] : reportIgnored(settings, permissions, source),
    warnings: [...counts].map(([code, total]) => ({ code, count: total })),
  }
}

/**
 * Read the three settings files of a project. A file that is missing adds
 * nothing. One that exists but is refused or does not parse gives
 * `settings-refused:<source>`, because its deny rules are lost and the user has
 * to see whose; the rules of the others still apply.
 *
 * @param {object} gate - the gate of `createGate`.
 * @returns {Promise<{ok: true, value: {
 *   permissions: {deny: object[], ask: object[], allowIgnored: number},
 *   ignored: {source: string, key: string, reason: string, count?: number}[],
 *   warnings: {code: string, count: number}[]}}>}
 */
export async function loadSettings(gate) {
  const permissions = { deny: [], ask: [], allowIgnored: 0 }
  const ignored = []
  const warnings = []
  for (const { source, area, segments } of SOURCES) {
    const file = await gate.readNamed(area, segments, { maxBytes: MAX_SETTINGS_BYTES })
    if (isErr(file)) {
      if (file.code !== 'not-found') warnings.push({ code: `settings-refused:${source}`, count: 1 })
      continue
    }
    const parsed = parseSettings(file.value.text, source)
    permissions.deny.push(...parsed.deny)
    permissions.ask.push(...parsed.ask)
    permissions.allowIgnored += parsed.allowIgnored
    ignored.push(...parsed.ignored)
    warnings.push(...file.value.warnings.map((code) => ({ code, count: 1 })))
    for (const { code, count } of parsed.warnings) {
      warnings.push({ code: code === 'settings-invalid' ? `settings-refused:${source}` : code, count })
    }
  }
  return ok({ permissions, ignored, warnings })
}

// ---------------------------------------------------------------------------
// Matching: the work budget
// ---------------------------------------------------------------------------

/**
 * Work for one decision, in units of about one character comparison. Ordinary
 * rule sets use a small part of it; hostile ones end in a match.
 */
const WORK_BUDGET = 32 * 1024 * 1024

const createMeter = () => ({ left: WORK_BUDGET })

/** Take `units` from the budget; false when it is spent. */
function spend(meter, units) {
  meter.left -= units
  return meter.left >= 0
}

/** What was computed from the text of a call, because a call is matched against every rule. */
const callCache = new WeakMap()

function cached(call, text, compute) {
  let entry = callCache.get(call)
  if (entry === undefined || entry.text !== text) {
    entry = { text, value: compute(text) }
    callCache.set(call, entry)
  }
  return entry.value
}

// ---------------------------------------------------------------------------
// Matching: shell syntax
// ---------------------------------------------------------------------------

/** Units for one character of shell text that is read here. */
const LEX_UNITS = 6
/** Characters without a meaning of their own, taken in one step. */
const PLAIN_RE = /[^\s'"\\`$;&|<>()#]+/y
const PLAIN_IN_DOUBLE_RE = /[^"\\`$]+/y
const REDIRECT_RE = /(?:<<<|<<-?|<>|>>|[<>])[&|]?/y
/** A file descriptor written directly before a redirection. */
const DESCRIPTOR_RE = /^(?:\d+|\{\w+\})$/

/** The text a sticky pattern finds at `at`, or ''. */
function takeAt(pattern, text, at) {
  pattern.lastIndex = at
  return pattern.exec(text)?.[0] ?? ''
}

/** Index after the closing quote of the string that starts at `from`; the end of the text without one. */
function endOfSingle(text, from, escapes) {
  for (let i = from; i < text.length; i++) {
    if (escapes && text[i] === '\\') i++
    else if (text[i] === "'") return i + 1
  }
  return text.length + 1
}

/** Index of the line after a here-document that starts at `from`, or `from` when it never ends. */
function endOfHeredoc(text, from, { delimiter, stripTabs }) {
  for (let start = from; start < text.length;) {
    const newline = text.indexOf('\n', start)
    const end = newline === -1 ? text.length : newline
    const line = text.slice(start, end)
    if ((stripTabs ? line.replace(/^\t+/, '') : line) === delimiter) return Math.min(end + 1, text.length)
    start = end + 1
  }
  return from
}

/**
 * Collects the simple commands of a shell text. A frame is one level of
 * `$(...)`, `(...)` or backticks; the word around a nested command goes on
 * after it, as in the shell.
 */
class CommandReader {
  commands = []
  heredocs = []
  stack = []
  frame = CommandReader.newFrame(null)

  static newFrame(end) {
    return { end, words: [], word: null, inDouble: false, skipNext: false, heredoc: null }
  }

  append(text) {
    this.frame.word = (this.frame.word ?? '') + text
  }

  endWord() {
    const { frame } = this
    if (frame.word === null) return
    if (frame.heredoc !== null) this.heredocs.push({ delimiter: frame.word, ...frame.heredoc })
    else if (!frame.skipNext) frame.words.push(frame.word)
    Object.assign(frame, { word: null, skipNext: false, heredoc: null })
  }

  endCommand() {
    this.endWord()
    if (this.frame.words.length > 0) this.commands.push(this.frame.words)
    Object.assign(this.frame, { words: [], skipNext: false, heredoc: null })
  }

  enter(end) {
    this.stack.push(this.frame)
    this.frame = CommandReader.newFrame(end)
  }

  /** Close the nearest level that ends with `end`; without one it only ends the command. */
  leave(end) {
    if (end === '`') while (this.frame.end !== end && this.stack.length > 0) this.pop()
    if (this.frame.end === end) this.pop()
    else this.endCommand()
  }

  pop() {
    this.endCommand()
    this.frame = this.stack.pop()
  }

  finish() {
    while (this.stack.length > 0) this.pop()
    this.endCommand()
    return this.commands
  }
}

/** One step inside double quotes; returns the next index. */
function readDouble(reader, text, i) {
  const character = text[i]
  if (character === '"') {
    reader.frame.inDouble = false
    return i + 1
  }
  if (character === '\\' && i + 1 < text.length) {
    reader.append('"\\$`'.includes(text[i + 1]) ? text[i + 1] : text.slice(i, i + 2))
    return i + 2
  }
  if (character === '$' && text[i + 1] === '(') return readNested(reader, i, ')', 2)
  if (character === '`') return readBacktick(reader, i)
  const plain = takeAt(PLAIN_IN_DOUBLE_RE, text, i) || character
  reader.append(plain)
  return i + plain.length
}

/** Enter a nested command that is part of the current word. */
function readNested(reader, i, end, length) {
  reader.append('$()')
  reader.enter(end)
  return i + length
}

function readBacktick(reader, i) {
  const isOpen = [reader.frame, ...reader.stack.slice(-1)].some((frame) => frame.end === '`')
  if (!isOpen) return readNested(reader, i, '`', 1)
  reader.leave('`')
  return i + 1
}

/** One redirection operator: neither it nor the word after it belongs to the command. */
function readRedirect(reader, text, i) {
  const { frame } = reader
  if ('<>'.includes(text[i]) && text[i + 1] === '(') return readNested(reader, i, ')', 2)
  if (frame.word !== null && DESCRIPTOR_RE.test(frame.word)) frame.word = null
  reader.endWord()
  const operator = takeAt(REDIRECT_RE, text, i)
  if (operator === '<<' || operator === '<<-') frame.heredoc = { stripTabs: operator === '<<-' }
  else frame.skipNext = true
  return i + operator.length
}

/** One step outside double quotes; returns the next index. */
function readPlain(reader, text, i, meter) {
  const character = text[i]
  const next = text[i + 1]
  switch (character) {
    case '\n':
      reader.endCommand()
      i++
      for (const heredoc of reader.heredocs.splice(0)) {
        const end = endOfHeredoc(text, i, heredoc)
        spend(meter, end === i ? text.length - i : 0)
        i = end
      }
      return i
    case '\\':
      reader.append(next ?? '')
      return i + 2
    case "'": {
      const end = endOfSingle(text, i + 1, false)
      reader.append(text.slice(i + 1, end - 1))
      return end
    }
    case '"':
      reader.append('')
      reader.frame.inDouble = true
      return i + 1
    case '$':
      if (next === '(') return readNested(reader, i, ')', 2)
      if (next === "'") {
        const end = endOfSingle(text, i + 2, true)
        reader.append(text.slice(i + 2, end - 1))
        return end
      }
      if (next !== '"') reader.append('$')
      return i + 1
    case '`': return readBacktick(reader, i)
    case '(':
      reader.endCommand()
      reader.enter(')')
      return i + 1
    case ')':
      reader.leave(')')
      return i + 1
    case '&':
      if (next === '>') reader.endWord()
      else reader.endCommand()
      return i + 1
    case ';': case '|':
      reader.endCommand()
      return i + 1
    case '<': case '>': return readRedirect(reader, text, i)
    case '#': {
      if (reader.frame.word !== null) break
      const newline = text.indexOf('\n', i)
      return newline === -1 ? text.length : newline
    }
    default:
  }
  const plain = takeAt(PLAIN_RE, text, i)
  if (plain === '' && character !== '#') {
    reader.endWord()
    return i + 1
  }
  reader.append(plain || character)
  return i + (plain.length || 1)
}

/**
 * The simple commands of a shell text as lists of words: quotes and escapes
 * resolved, redirections, comments and here-documents left out. It expands
 * nothing and accepts any text.
 */
function readCommands(text, meter) {
  if (!spend(meter, text.length * LEX_UNITS)) return []
  const reader = new CommandReader()
  for (let i = 0; i < text.length && meter.left >= 0;) {
    i = reader.frame.inDouble ? readDouble(reader, text, i) : readPlain(reader, text, i, meter)
  }
  return reader.finish()
}

// ---------------------------------------------------------------------------
// Matching: shell commands
// ---------------------------------------------------------------------------

/** Command separators, and the brackets and backticks around a nested command. */
const SEPARATOR_RE = /\$\(|[;|&\n`(){}]/
/** Commands that run the command after them, and shell keywords that stand before one. */
const LEADING_WORDS = new Set([
  'sudo', 'env', 'time', 'timeout', 'nohup', 'nice', 'stdbuf', 'setsid', 'xargs', 'command', 'builtin', 'exec',
  'if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', '}',
])
const ASSIGNMENT_RE = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh'])
/** An option group of a shell that holds `c`: a later argument is a script. */
const SCRIPT_OPTION_RE = /^-[A-Za-z]*c[A-Za-z]*$/
/** More leading words, or scripts inside scripts, are not followed; the command then matches every rule. */
const MAX_LEADING_WORDS = 256
const MAX_SCRIPT_DEPTH = 16
/** Units for the bookkeeping of one command or one text. */
const TEXT_UNITS = 32
/** Above this size an inner `*` is not searched; its fixed start decides. */
const MAX_GLOB_CHARS = 16 * 1024

const collapse = (text) => text.trim().replace(/\s+/g, ' ')
/** One form for a name that can be written composed or decomposed. */
const normalizeText = (text) => text.normalize('NFC')

/**
 * Add a command, and what is left of it after each word that may stand before
 * the real command; false when there are too many. Once a wrapper has options,
 * every later word may be the command, because an option value looks the same.
 */
function addCommand(command, split, depth) {
  const words = command.map(collapse)
  const text = words.join(' ')
  let offset = 0
  let wrapped = false
  let inOptions = false
  let isDuration = false
  for (let at = 0; at <= MAX_LEADING_WORDS; at++) {
    if (at >= words.length) return true
    if (!spend(split.meter, TEXT_UNITS + text.length - offset)) return false
    const word = words[at]
    split.texts.add(text.slice(offset))
    if (depth !== null && !addScripts(command, at, split, depth)) return false
    offset += word.length + 1
    if (LEADING_WORDS.has(word) || ASSIGNMENT_RE.test(word)) {
      wrapped = true
      isDuration = word === 'timeout'
      continue
    }
    inOptions ||= wrapped && word.startsWith('-')
    if (!inOptions && !isDuration) return true
    isDuration = false
  }
  return false
}

/** Add the commands of the script that the command at `at` hands to a shell. */
function addScripts(command, at, split, depth) {
  if (command[at] === 'eval') return addScript(command.slice(at + 1).join(' '), split, depth + 1)
  if (!SHELLS.has(command[at])) return true
  if (!spend(split.meter, (command.length - at) * TEXT_UNITS)) return false
  let isScript = false
  for (const word of command.slice(at + 1)) {
    if (SCRIPT_OPTION_RE.test(word)) isScript = true
    else if (isScript && !addScript(word, split, depth + 1)) return false
  }
  return true
}

/**
 * Add the commands of a script. Each line is also read alone, so that a quote
 * that stays open where this reader and the shell differ hides no later line.
 */
function addScript(script, split, depth) {
  if (depth > MAX_SCRIPT_DEPTH) return false
  const lines = script.includes('\n') ? script.split('\n') : []
  return [script, ...lines].every((text) => readCommands(text, split.meter).every((command) => addCommand(command, split, depth)))
}

/**
 * The texts of a command that a rule is compared with: its simple commands as
 * the shell reads them, and as a second net the whole command and its segments
 * cut at every separator, also inside quotes, as written and without quotes.
 */
function splitCommand(command, meter) {
  const incomplete = { texts: new Set(), sorted: [], complete: false, size: 0 }
  if (!spend(meter, command.length)) return incomplete
  const joined = normalizeText(command).replace(/\\\r?\n/g, '')
  const split = { texts: new Set(), meter }
  if (!addScript(joined, split, 0)) return incomplete
  for (const view of new Set([joined, joined.replace(/['"\\]/g, '')])) {
    if (!spend(meter, view.length * LEX_UNITS)) return incomplete
    for (const segment of [view, ...view.split(SEPARATOR_RE)]) {
      const text = collapse(segment)
      if (text !== '' && !addCommand(text.split(' '), split, null)) return incomplete
    }
  }
  if (meter.left < 0) return incomplete
  const sorted = [...split.texts].sort()
  return { texts: split.texts, sorted, complete: true, size: sorted.reduce((sum, text) => sum + text.length, 0) }
}

/** True when one of the sorted texts starts with `prefix`: a binary search. */
function someStartsWith(sorted, prefix) {
  let low = 0
  let high = sorted.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (sorted[middle] < prefix) low = middle + 1
    else high = middle
  }
  return low < sorted.length && sorted[low].startsWith(prefix)
}

/** Match a text against literal pieces that stand for `piece*piece*piece`. */
function matchesPieces(text, pieces, meter) {
  const last = pieces[pieces.length - 1]
  if (!spend(meter, TEXT_UNITS) || !text.startsWith(pieces[0])) return false
  let from = pieces[0].length
  for (const piece of pieces.slice(1, -1)) {
    const at = text.indexOf(piece, from)
    const searched = (at === -1 ? text.length : at) - from
    // A search can compare most of the piece at every place.
    if (!spend(meter, 4 + searched * Math.ceil(piece.length / 4)) || at === -1) return false
    from = at + piece.length
  }
  return text.length - last.length >= from && text.endsWith(last)
}

function matchesCommand(specifier, call, ctx, meter) {
  const { command } = call.arguments
  if (typeof command !== 'string') return true
  const { texts, sorted, complete, size } = cached(call, command, (text) => splitCommand(text, meter))
  if (!complete || !spend(meter, TEXT_UNITS + specifier.length)) return true
  const pattern = normalizeText(collapse(specifier)).replace(/ ?:\*$/, ' *')
  if (!pattern.includes('*')) return texts.has(pattern)
  const pieces = pattern.split('*')
  if (pieces.length === 2 && pieces[1] === '') {
    // `prefix *` ends at a word boundary, `prefix*` anywhere.
    return someStartsWith(sorted, pieces[0]) || texts.has(pieces[0].trimEnd())
  }
  if (size > MAX_GLOB_CHARS) return someStartsWith(sorted, pieces[0].trimEnd())
  // A final ` *` also stands for no argument at all.
  const bare = pattern.endsWith(' *') ? pattern.slice(0, -2).split('*') : null
  return sorted.some((text) => matchesPieces(text, pieces, meter) || (bare !== null && matchesPieces(text, bare, meter)))
}

// ---------------------------------------------------------------------------
// Matching: paths
// ---------------------------------------------------------------------------

const FOLDS_CASE = process.platform === 'darwin' || process.platform === 'win32'
const fold = (text) => (FOLDS_CASE ? normalizeText(text).toLowerCase() : normalizeText(text))
/** No real path is longer; one that is counts as unresolved. */
const MAX_PATH_CHARS = 8192
/** Units for one comparison of a pattern segment with a name, and of two characters. */
const SEGMENT_UNITS = 16
const CHARACTER_UNITS = 4

/** The absolute patterns of a path specifier, or null when its base is unknown. */
function absolutePatterns(specifier, { cwd, projectRoot, home }) {
  if (specifier.startsWith('//')) return [specifier.slice(1)]
  const [base, rest] = specifier === '~' || specifier.startsWith('~/') ? [home, specifier.slice(1)]
    : specifier.startsWith('/') ? [projectRoot, specifier]
      : [cwd, `/${specifier}`]
  if (typeof base !== 'string' || !base.startsWith('/')) return null
  // As in a gitignore file, a bare name is meant at any depth.
  const bareName = specifier !== '~' && specifier.split('/').findLastIndex((part) => part !== '') <= 0
  return bareName ? [`${base}${rest}`, `${base}/**${rest}`] : [`${base}${rest}`]
}

/** One name of a pattern: a literal, and the globs to try when it holds a wildcard. */
function compileName(glob) {
  if (!/[*?[]/.test(glob)) return { literal: glob, globs: [] }
  // A character class counts as any character, which can only match more.
  // Up to the last `]` only, where each `[` finds its end, so that the replacement stays linear.
  const end = glob.lastIndexOf(']') + 1
  const forms = new Set([glob, glob.slice(0, end).replace(/\[[^\]]+\]/g, '?') + glob.slice(end)])
  return { literal: glob, globs: [...forms].map((form) => [...form.replace(/\*+/g, '*')]) }
}

const ANY_DEPTH = compileName('**')

/** Split a pattern in names, with dot segments resolved and `**` runs joined. */
function patternSegments(pattern) {
  const segments = []
  for (const segment of pattern.split('/')) {
    const last = segments[segments.length - 1]
    if (segment === '' || segment === '.' || (segment === '**' && last === '**')) continue
    if (segment !== '..') segments.push(segment)
    else if (last !== '**') segments.pop()
  }
  // `dir/**` also stands for the directory itself.
  if (segments[segments.length - 1] === '**') segments.pop()
  return segments.map((segment) => (segment === '**' ? ANY_DEPTH : compileName(segment)))
}

/** Match one name against a pattern with `*` and `?`, without backtracking further than the last `*`. */
function matchesWildcards(pattern, text, meter) {
  let p = 0
  let t = 0
  let star = -1
  let resume = 0
  while (t < text.length) {
    if (!spend(meter, CHARACTER_UNITS)) return true
    if (pattern[p] === '*') {
      star = p++
      resume = t
    } else if (p < pattern.length && (pattern[p] === '?' || pattern[p] === text[t])) {
      p++
      t++
    } else if (star !== -1) {
      p = star + 1
      t = ++resume
    } else return false
  }
  while (p < pattern.length && pattern[p] === '*') p++
  return p === pattern.length
}

function matchesName({ literal, globs }, { name, characters }, meter) {
  return literal === name || globs.some((glob) => matchesWildcards(glob, characters, meter))
}

/** True when the pattern names the path or a directory above it. */
function matchesSegments(pattern, path, meter) {
  let p = 0
  let t = 0
  let star = -1
  let resume = 0
  while (p < pattern.length) {
    if (!spend(meter, SEGMENT_UNITS)) return true
    if (pattern[p] === ANY_DEPTH) {
      star = p++
      resume = t
    } else if (t < path.length && matchesName(pattern[p], path[t], meter)) {
      p++
      t++
    } else if (star !== -1 && resume < path.length) {
      p = star + 1
      t = ++resume
    } else return false
  }
  return true
}

const PATCH_PATH_RE = /^\s*\*\*\* (?:Add File|Update File|Delete File|Move to):(.*)$/
const PATCH_FRAME_RE = /^\*\*\* (?:Begin Patch|End Patch|End of File)\s*$/

/** The paths of an `apply_patch` input as written, or null when they are not all readable. */
function patchPaths(input) {
  if (typeof input !== 'string') return null
  const paths = []
  for (const line of input.split(/\r\n|[\n\r]/)) {
    const path = PATCH_PATH_RE.exec(line)?.[1].trim()
    if (path === undefined ? line.startsWith('***') && !PATCH_FRAME_RE.test(line) : path === '') return null
    if (path !== undefined) paths.push(path)
  }
  return paths.length > 0 ? paths : null
}

const PATH_KEYS = ['file_path', 'path']
const hasPath = (call) => PATH_KEYS.some((key) => call.arguments[key] !== undefined && call.arguments[key] !== '')

/**
 * The paths a call names, as written: what the caller of `matchRule` resolves
 * into `resolvedPaths`.
 * @param {{name: string, arguments: object}} call
 * @returns {string[]|null} null when the call names paths that cannot be read.
 */
export function pathArguments(call) {
  const args = isRecord(call.arguments) ? call.arguments : {}
  if (call.name === 'apply_patch') return patchPaths(args.input)
  const values = PATH_KEYS.map((key) => args[key]).filter((value) => value !== undefined && value !== '')
  return values.every((value) => typeof value === 'string') ? values : null
}

/** The absolute paths to compare; `null` for one that is not resolved. */
function pathsOf(call, { cwd }) {
  const resolved = Array.isArray(call.resolvedPaths) ? call.resolvedPaths : []
  if (call.name === 'apply_patch') {
    const named = cached(call, call.arguments.input, patchPaths)
    if (named === null || typeof cwd !== 'string') return [null]
    return [...named.map((path) => (path.startsWith('~') ? null : posix.resolve(cwd, path))), ...resolved]
  }
  if (resolved.length > 0) return resolved
  return hasPath(call) || call.name === 'str_replace_editor' ? [null] : []
}

function matchesPath(specifier, call, ctx, meter) {
  if (call.name === 'apply_patch' && !spend(meter, String(call.arguments.input).length / 16)) return true
  const paths = pathsOf(call, ctx)
  if (paths.length === 0) return false
  if (!spend(meter, specifier.length * SEGMENT_UNITS)) return true
  const patterns = absolutePatterns(specifier, ctx)?.map((pattern) => patternSegments(fold(pattern)))
  if (patterns === undefined) return true
  return paths.some((path) => {
    if (typeof path !== 'string' || !path.startsWith('/') || path.length > MAX_PATH_CHARS) return true
    if (!spend(meter, path.length * CHARACTER_UNITS)) return true
    const segments = fold(path).split('/').filter(Boolean).map((name) => ({ name, characters: [...name] }))
    return patterns.some((pattern) => matchesSegments(pattern, segments, meter))
  })
}

// ---------------------------------------------------------------------------
// Matching: hosts and names
// ---------------------------------------------------------------------------

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/\.$/, '')
  } catch {
    return null
  }
}

function matchesHost(specifier, call, ctx, meter) {
  const { url } = call.arguments
  if (!spend(meter, (specifier.length + String(url).length) * LEX_UNITS)) return true
  const domain = /^domain:(?:\*\.)?([^*]+)$/.exec(specifier.replace(/\s+/g, ''))
  const host = hostOf(url)
  // A specifier of another form, or a URL that does not parse, cannot be excluded.
  if (domain === null || host === null) return true
  const wanted = hostOf(`http://${domain[1]}`) ?? domain[1].toLowerCase()
  return host === wanted || host.endsWith(`.${wanted}`)
}

function matchesArgument(keys, normalize = (text) => normalizeText(text.trim()).toLowerCase()) {
  return (specifier, call, ctx, meter) => {
    const wanted = normalize(specifier.replace(/(?::| )\*$/, ''))
    return keys.some((key) => {
      const value = call.arguments[key]
      if (typeof value !== 'string') return false
      return !spend(meter, TEXT_UNITS + specifier.length + value.length * 2) || normalize(value) === wanted
    })
  }
}

const MATCHERS = new Map([
  ['bash', matchesCommand],
  ...['read', 'edit', 'write', 'glob', 'grep'].map((tool) => [tool, matchesPath]),
  ['web_fetch', matchesHost],
  ...['subagent', 'subagent_fork'].map((tool) => [tool, matchesArgument(['name', 'description'])]),
  // A skill is exposed under its normalized name, so the rule is read the same way.
  ['skill', matchesArgument(['name'], (text) => normalizeSkillName(text.trim()))],
])

/** Other DSH tools that can do the work a rule is about. */
const ALSO_COVERED = new Map([
  ['bash', ['terminal_send']],
  ['read', ['read_image']],
  ...['edit', 'write'].map((tool) => [tool, ['apply_patch', 'str_replace_editor']]),
  ...['subagent', 'subagent_fork'].map((tool) => [tool, ['workflow']]),
])
/** Tools whose arguments do not show what will run: text sent in pieces, and a script that starts agents. */
const OPAQUE_TOOLS = new Set(['terminal_send', 'workflow'])

/** True when the rule is about the called tool; a read rule also covers a search in a given path. */
function isAboutTool(rule, call) {
  if (rule.tool === call.name || ALSO_COVERED.get(rule.tool)?.includes(call.name)) return true
  return rule.tool === 'read' && (call.name === 'grep' || call.name === 'glob') && hasPath(call)
}

function applies(rule, call, ctx, meter) {
  const safeCall = isRecord(call.arguments) ? call : { ...call, arguments: {} }
  if (!isAboutTool(rule, safeCall)) return false
  // A longer specifier never comes from `compileRule`.
  if (rule.specifier === null || rule.specifier.length > MAX_RULE_CHARS || OPAQUE_TOOLS.has(call.name)) return true
  // A specifier of a tool without specifiers here is taken as the bare name.
  const matched = MATCHERS.get(rule.tool)?.(rule.specifier, safeCall, ctx, meter) ?? true
  return matched || meter.left < 0
}

/**
 * True when a `deny` or `ask` rule applies to a call. Pure; it never throws and
 * matches when it cannot decide or when the work budget is spent.
 *
 * @param {{tool: string, specifier: string|null}} rule - from `compileRule`.
 * @param {{name: string, arguments: object, resolvedPaths?: (string|null)[]}} call - the DSH
 *   call; for each path of `pathArguments`, `resolvedPaths` holds the lexical
 *   absolute path and the real path, `null` for one that could not be resolved.
 *   One path that matches is enough.
 * @param {{cwd: string, projectRoot: string, home: string}} ctx - the bases of path rules, real paths.
 */
export function matchRule(rule, call, ctx) {
  return applies(rule, call, ctx, createMeter())
}

/**
 * The first rule that applies, `deny` before `ask`, or null when DSH decides.
 * One work budget covers all rules.
 * @returns {{decision: 'deny'|'ask', number: number, rule: object} | null}
 *   `number` is the 1-based position in the list, the only part a message may show.
 */
export function matchPermissions({ deny, ask }, call, ctx) {
  const meter = createMeter()
  for (const [decision, rules] of [['deny', deny], ['ask', ask]]) {
    const index = rules.findIndex((rule) => applies(rule, call, ctx, meter))
    if (index !== -1) return { decision, number: index + 1, rule: rules[index] }
  }
  return null
}
