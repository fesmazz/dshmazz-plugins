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

import { normalizeSkillName } from './agents-skills.js'
import { registerCodes } from './codes.js'
import { isErr, ok } from './result.js'
import { hasLongMarkRun } from './text.js'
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
const WORK_BUDGET = 16 * 1024 * 1024

/** A new budget; a caller that asks for several packs of rules passes the same one to each. */
export const createMeter = () => ({ left: WORK_BUDGET })

/** Take `units` from the budget; false when it is spent. */
function spend(meter, units) {
  meter.left -= units
  return meter.left >= 0
}

/** Give up on a text that cannot be compared, so that the rule matches. */
function giveUp(meter) {
  meter.left = -1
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
/** Characters without a meaning of their own, taken in one step. A blank is a space or a tab, as in the shell, not `\s`. */
const PLAIN_RE = /[^ \t\n'"\\`$;&|<>()[#]+/y
const REDIRECT_RE = /[<>]&-|(?:<<<|<>|>>|[<>])[&|]?/y
/** A file descriptor written directly before a redirection. */
const DESCRIPTOR_RE = /^(?:\d+|\{\w+\})$/

/** The text a sticky pattern finds at `at`, or ''. */
function takeAt(pattern, text, at) {
  pattern.lastIndex = at
  return pattern.exec(text)?.[0] ?? ''
}

/**
 * Splits shell text in simple commands, on purpose no more: at any construct
 * beyond them `isSimple` becomes false, and `mentions` decides as well.
 */
class CommandReader {
  commands = []
  isSimple = true
  words = []
  word = null
  isQuoted = false
  skipNext = false

  constructor(text) { this.text = text }

  append(text, isQuoted = false) {
    this.word = (this.word ?? '') + text
    this.isQuoted ||= isQuoted
  }

  endWord() {
    if (this.word === null) return
    if (!this.skipNext) this.words.push(this.word)
    Object.assign(this, { word: null, isQuoted: false, skipNext: false })
  }

  endCommand() {
    this.endWord()
    if (this.words.length > 0) this.commands.push(this.words)
    Object.assign(this, { words: [], skipNext: false })
  }

  /** Read the quoted text that starts at `from`; returns the index after its closing quote. */
  quoted(from, quote, hasEscapes) {
    const { text } = this
    let end = from
    while (end < text.length && text[end] !== quote) {
      if (quote === '"' && isExpansion(text, end)) this.isSimple = false
      if (hasEscapes && text[end] === '\\') this.checkJoin(end++)
      end++
    }
    if (end >= text.length) this.isSimple = false
    const content = text.slice(from, end)
    this.append(quote === '"' ? content.replace(/\\(?:\n|(["\\$`]))/g, '$1') : content, true)
    return end + 1
  }

  /** A joined line may split an operator, which is not followed; after a blank it cannot. */
  checkJoin(at) {
    if (this.text[at + 1] === '\n' && at > 0 && !' \t'.includes(this.text[at - 1])) this.isSimple = false
  }

  /** One redirection operator: neither it nor the word after it belongs to the command. */
  redirect(at) {
    if (this.word !== null && !this.isQuoted && DESCRIPTOR_RE.test(this.word)) this.word = null
    this.endWord()
    const operator = takeAt(REDIRECT_RE, this.text, at)
    if (operator === '<' && this.text[at + 1] === '<') this.isSimple = false // a here-document
    this.skipNext = !operator.endsWith('-') // `>&-` has no target
    return at + operator.length
  }

  /** `$` and what belongs to it; the name of a variable is plain text. */
  dollar(at) {
    const next = this.text[at + 1]
    if (next === "'") return this.quoted(at + 2, next, true)
    if (next === '"') return at + 1
    if (isExpansion(this.text, at)) this.isSimple = false
    // `$$` is one parameter, so its second `$` does not start `$'...'`.
    const token = next === '$' ? '$$' : '$'
    this.append(token)
    return at + token.length
  }

  /** One step; returns the next index. */
  step(at) {
    const { text } = this
    const character = text[at]
    const next = text[at + 1]
    switch (character) {
      case ' ': case '\t':
        this.endWord()
        return at + 1
      case '`': case '(': case ')': case '\n': case ';': case '|':
        if ('`()'.includes(character)) this.isSimple = false
        this.endCommand()
        return at + 1
      case '&':
        if (next === '>') this.endWord()
        else this.endCommand()
        return at + 1
      case '\\':
        this.checkJoin(at)
        if (next !== '\n') this.append(next ?? '', true)
        return at + 2
      case "'": case '"': return this.quoted(at + 1, character, character === '"')
      case '$': return this.dollar(at)
      case '<': case '>': return this.redirect(at)
      case '#': {
        if (this.word !== null) break
        const newline = text.indexOf('\n', at)
        return newline === -1 ? text.length : newline
      }
      case '[':
        // `name[a b]=c` is one word.
        if (this.word !== null) this.isSimple = false
        break
      default:
    }
    const plain = takeAt(PLAIN_RE, text, at) || character
    this.append(plain)
    return at + plain.length
  }
}

/** True for the start of an expansion that can hold a command or its own syntax. */
const isExpansion = (text, at) => text[at] === '`' || (text[at] === '$' && /[({[]/.test(text[at + 1]))

function readCommands(text, meter) {
  const reader = new CommandReader(text)
  for (let at = 0; at < text.length;) {
    const next = reader.step(at)
    if (!spend(meter, (next - at) * LEX_UNITS)) break
    at = next
  }
  reader.endCommand()
  return reader
}

/** Backslashes with the code they escape, the `$` of `$'...'`, quotes, and runs of white space. */
const NOISE_RE = /\\+(\r?\n|[0-7]{1,3}|x[\dA-Fa-f]{1,2}|u[\dA-Fa-f]{1,4}|U[\dA-Fa-f]{1,8}|c[^\\]|[^])?|\$(?=\\*['"])|['"]+|\s+/g
const WORD_CHARACTER_RE = /[\p{L}\p{N}\p{M}_]/u
/** A redirection with a target, which can be long; not a here-document. */
const REDIRECT_SIGN_RE = />|<<<|(?<!<)<(?!<)/g
/** `<name@host>` at the end of a line, as in a commit trailer: the shell refuses `>` before a newline, so these signs redirect nothing. */
const ADDRESS_RE = /<([^\s<>'"\\$`&|;()]{1,254})>(?=[ \t]*\n)/g
/** Longest distance between two words of a rule, unless a redirection starts within it. */
const MAX_WORD_GAP = 256

/**
 * A text without quotes and backslashes. `edges[i]` is 1 where an escape stood:
 * it can mean a separator (`$'a\nb'`), so a word may start or end there.
 * Decomposed, because composing could merge a sign of the shell with a mark.
 */
function bareText(raw) {
  const source = raw.normalize('NFD')
  const edges = new Uint8Array(source.length + 1)
  let text = ''
  let from = 0
  NOISE_RE.lastIndex = 0
  for (let found = NOISE_RE.exec(source); found !== null; found = NOISE_RE.exec(source)) {
    const [token, escaped = ''] = found
    text += source.slice(from, found.index)
    from = found.index + token.length
    if (token[0] !== '\\') {
      if (token.trim() === '') text += ' '
      continue
    }
    edges[text.length] = 1
    // The `$` of `$'...'` can be escaped as well.
    if (escaped !== '$' || !/['"\\]/.test(source[from])) text += escaped.replace(/\r?\n|['"]/g, '')
    edges[text.length] = 1
  }
  return { text: text + source.slice(from), edges }
}

/** The option of `env` that takes a command in the same word: `-S'rm x'`. */
const ATTACHED_COMMAND_RE = /-[A-Za-z0-9]{0,16}?S/g

/** The bare text of a command, with the places of its redirections in order. */
function bareCommand(command) {
  const bare = bareText(command.replace(ADDRESS_RE, ' $1 '))
  ATTACHED_COMMAND_RE.lastIndex = 0
  while (ATTACHED_COMMAND_RE.test(bare.text)) bare.edges[ATTACHED_COMMAND_RE.lastIndex] = 1
  const redirects = []
  REDIRECT_SIGN_RE.lastIndex = 0
  while (REDIRECT_SIGN_RE.test(bare.text)) redirects.push(REDIRECT_SIGN_RE.lastIndex - 1)
  return { ...bare, redirects, known: new Map() }
}

/** The first of the ascending `ends` with a redirection close after it, or Infinity. */
function firstBeforeRedirect(ends, redirects) {
  let next = 0
  for (const end of ends) {
    while (redirects[next] < end) next++
    if (next === redirects.length) break
    if (redirects[next] - end < MAX_WORD_GAP) return end
  }
  return Infinity
}

/** The ends of the places where `word` stands alone in a bare text; kept, because many rules start with the same word. */
function wordEnds(bare, word, isOpen, meter) {
  const key = isOpen ? `${word} *` : word
  const known = bare.known.get(key)
  if (known !== undefined) {
    spend(meter, TEXT_UNITS + known.length)
    return known
  }
  const ends = findWord(bare, word, isOpen, meter)
  if (meter.left >= 0) bare.known.set(key, ends)
  return ends
}

function findWord({ text, edges }, word, isOpen, meter) {
  const ends = []
  const startsInWord = WORD_CHARACTER_RE.test(word[0])
  const endsInWord = !isOpen && WORD_CHARACTER_RE.test(word[word.length - 1])
  for (let from = 0; from < text.length;) {
    const at = text.indexOf(word, from)
    const searched = (at === -1 ? text.length : at + 1) - from
    spend(meter, TEXT_UNITS / 2 + (searched / 4) * Math.ceil(word.length / 8))
    if (at === -1 || meter.left < 0) return ends
    const end = at + word.length
    const isStart = !startsInWord || at === 0 || edges[at] === 1 || !WORD_CHARACTER_RE.test(text[at - 1])
    const isEnd = !endsInWord || end === text.length || edges[end] === 1 || !WORD_CHARACTER_RE.test(text[end])
    if (isStart && isEnd) ends.push(end)
    from = at + 1
  }
  return ends
}

/**
 * True when the leading words of a pattern stand in a bare text in their order
 * and close together, or when it has none. No syntax is read, so this can only
 * match too often, except for a word that the shell itself puts together.
 */
function mentions(bare, pattern, meter) {
  const [literal] = pattern.split('*')
  const words = bareText(literal).text.split(' ').filter((word) => word !== '')
  const isOpen = literal !== pattern && !literal.endsWith(' ')
  let ends = [0]
  let unlimitedFrom = 0
  for (const [index, word] of words.entries()) {
    const found = []
    let before = 0
    for (const end of wordEnds(bare, word, isOpen && index === words.length - 1, meter)) {
      const start = end - word.length
      while (ends[before] <= start) before++
      if (before > 0 && (unlimitedFrom <= start || start - ends[before - 1] <= MAX_WORD_GAP)) found.push(end)
    }
    if (meter.left < 0) return true
    if (found.length === 0) return false
    ends = found
    unlimitedFrom = firstBeforeRedirect(ends, bare.redirects)
  }
  return true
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
/** Commands and keywords whose words are not a simple command. */
const OPAQUE_WORDS = new Set(['eval', 'trap', 'coproc', 'function', 'for', 'select', 'case', '[['])
const ASSIGNMENT_RE = /^[A-Za-z_]\w*\+?=/
const SHELL_RE = /(?:^|\/)(?:sh|bash|dash|zsh|ksh)$/
/** An option group of a shell that holds `c`: a later argument is a script. */
const SCRIPT_OPTION_RE = /^-[A-Za-z]*c[A-Za-z]*$/
/** The option of `env` whose value, in the same word or the next, is split in more words. */
const SPLIT_OPTION_RE = /^-(?:-s[a-z-]*=?|[A-Za-z0-9]*?S)/
/** A variable in a word; it may be empty. */
const VARIABLE_RE = /\$(?:[A-Za-z_]\w*|[^])?/g
/** With more leading words, or more words after the option of a wrapper, a command is not followed. */
const MAX_WRAPPED_WORDS = 256
/** Units for the bookkeeping of one command or one text. */
const TEXT_UNITS = 32
/** Above this size an inner `*` is not searched; its fixed start decides. */
const MAX_GLOB_CHARS = 16 * 1024

const collapse = (text) => text.trim().replace(/\s+/g, ' ')
const normalizeText = (text) => text.normalize('NFC')

const removeQuotes = (text) => text.replace(/['"\\]/g, '')
const baseName = (word) => word.slice(word.lastIndexOf('/') + 1)

/** True when a command hands a script to a program: `-c`, for a shell also inside an option group or a variable. */
function hasScript(command) {
  if (command.includes('-c')) return true
  return command.some((word) => SHELL_RE.test(word)) && command.some((word) => word.includes('$') || SCRIPT_OPTION_RE.test(word))
}

/**
 * The command that runs when its variables are empty, with its brace lists
 * written out, or null when it holds neither. A quoted one counts as well: the
 * extra text can only match more.
 */
function withoutExpansions(command) {
  if (!command.some((word) => word.includes('$') || (word.includes('{') && word.includes(',')))) return null
  return command.flatMap((word) => {
    const rest = word.replace(VARIABLE_RE, '')
    const isList = rest.includes('{') && rest.includes(',') && !ASSIGNMENT_RE.test(word)
    return (isList ? rest.split(/[\s{},]+/) : [rest]).filter((part) => part !== '')
  })
}

/** Add the texts of a command to compare rules with; false when these do not show all that it runs. */
function addCommand(command, texts, meter) {
  let isComplete = true
  for (const words of [command, withoutExpansions(command)]) {
    if (words !== null && (!followCommand(words, texts, meter) || hasScript(words))) isComplete = false
  }
  return isComplete
}

/**
 * Add a command, and what is left of it after each word that may stand before
 * the real one; false when it is not followed to its end. After the option of a
 * wrapper every later word may be the command: an option value looks the same.
 */
function followCommand(command, texts, meter) {
  // Quotes can stand between the marks of the raw text, so the words are checked as well.
  if (command.some(hasLongMarkRun)) giveUp(meter)
  if (meter.left < 0) return false
  // Composed only here: before the text is split it could change a sign of the shell.
  const words = command.map((word) => normalizeText(collapse(word)))
  const text = words.join(' ')
  let offset = 0
  let wrapped = false
  let inOptions = false
  let isDuration = false
  for (let at = 0; at < words.length; at++) {
    const word = words[at]
    if (wrapped && SPLIT_OPTION_RE.test(word)) {
      const value = removeQuotes(word.replace(SPLIT_OPTION_RE, '').replace(/\\_/g, ' '))
      const split = [...value.split(' '), ...command.slice(at + 1)].filter((part) => part !== '')
      if (spend(meter, (text.length - offset) * LEX_UNITS)) followCommand(split, texts, meter)
      return false
    }
    if (at > MAX_WRAPPED_WORDS || (inOptions && words.length > MAX_WRAPPED_WORDS)) return false
    if (!spend(meter, TEXT_UNITS + text.length - offset)) return false
    texts.add(text.slice(offset))
    if (OPAQUE_WORDS.has(word)) return false
    offset += word.length + 1
    // `env` takes any name.
    const name = baseName(word)
    // What a variable before the name stands for is unknown, so `$X/env` is not followed.
    if ((LEADING_WORDS.has(name) && !word.includes('$')) || ASSIGNMENT_RE.test(command[at]) || (wrapped && word.includes('='))) {
      wrapped = true
      isDuration = name === 'timeout'
      continue
    }
    // An expansion can be empty: `$X rm` runs `rm`.
    if (word.includes('$')) return false
    inOptions ||= wrapped && word.startsWith('-')
    if (!inOptions && !isDuration) return true
    isDuration = false
  }
  return true
}

/**
 * What a rule is compared with: the commands as the shell reads them, and as a
 * second net the raw segments or, when a command is not simple, the `bare` text
 * for `mentions`. Null when the budget is spent.
 */
function splitCommand(command, meter) {
  if (hasLongMarkRun(command)) giveUp(meter)
  if (meter.left < 0) return null
  const texts = new Set()
  const reader = readCommands(command, meter)
  let { isSimple } = reader
  for (const words of reader.commands) {
    if (meter.left < 0) break
    if (!addCommand(words, texts, meter)) isSimple = false
  }
  if (isSimple) addSegments(command, texts, meter)
  else spend(meter, command.length * LEX_UNITS)
  if (meter.left < 0) return null
  const sorted = [...texts].sort()
  return { texts, sorted, size: sorted.reduce((sum, text) => sum + text.length, 0), bare: isSimple ? null : bareCommand(command) }
}

/** Add the whole command and its parts cut at every separator, also inside quotes, as written and without quotes. */
function addSegments(command, texts, meter) {
  const joined = command.replace(/\\\r?\n/g, '')
  for (const view of new Set([joined, removeQuotes(joined)])) {
    if (!spend(meter, view.length * LEX_UNITS)) return
    for (const segment of [view, ...view.split(SEPARATOR_RE)]) {
      const text = collapse(segment)
      if (text !== '' && meter.left >= 0) addCommand(text.split(' '), texts, meter)
    }
  }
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

/** The forms of a Bash specifier to compare: as written, and when it holds quotes also as the shell reads it and without them. */
function commandPatterns(specifier, meter) {
  const written = collapse(specifier)
  const forms = [written]
  const plain = removeQuotes(written)
  if (plain !== written && spend(meter, written.length * LEX_UNITS)) {
    const { commands } = readCommands(written, meter)
    if (commands.length === 1) forms.push(commands[0].map(collapse).join(' '))
    forms.push(collapse(plain))
  }
  return new Set(forms.filter((form) => form !== '').map((form) => normalizeText(form).replace(/ ?:\*$/, ' *')))
}

function matchesCommand(specifier, call, ctx, meter) {
  const { command } = call.arguments
  if (typeof command !== 'string') return true
  const split = cached(call, command, (text) => splitCommand(text, meter))
  if (split === null || !spend(meter, TEXT_UNITS + specifier.length)) return true
  return [...commandPatterns(specifier, meter)].some((pattern) => matchesPattern(pattern, split, meter))
}

function matchesPattern(pattern, { texts, sorted, size, bare }, meter) {
  if (bare !== null && mentions(bare, pattern, meter)) return true
  if (!pattern.includes('*')) return texts.has(pattern)
  const pieces = pattern.split('*')
  if (pieces.length === 2 && pieces[1] === '') {
    // `prefix *` ends at a word boundary, `prefix*` anywhere.
    return someStartsWith(sorted, pieces[0]) || texts.has(pieces[0].trimEnd())
  }
  if (size > MAX_GLOB_CHARS) return someStartsWith(sorted, pieces[0].trimEnd())
  // A final ` *` also stands for no argument at all.
  const unstarred = pattern.endsWith(' *') ? pattern.slice(0, -2).split('*') : null
  return sorted.some((text) => matchesPieces(text, pieces, meter) || (unstarred !== null && matchesPieces(text, unstarred, meter)))
}

// ---------------------------------------------------------------------------
// Matching: paths
// ---------------------------------------------------------------------------

const FOLDS_CASE = process.platform === 'darwin' || process.platform === 'win32'
const fold = (text) => (FOLDS_CASE ? normalizeText(text).toLowerCase() : normalizeText(text))
/** No real path is longer; one that is counts as unresolved. */
const MAX_PATH_CHARS = 8192
/** Paths of one call that are looked at; a call with more counts as unresolved. */
export const MAX_PATHS = 256
const MAX_PATCH_PATH_CHARS = 256 * 1024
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

const PATCH_HEADERS = ['*** Add File: ', '*** Update File: ', '*** Delete File: ', '*** Move to: ']
const PATCH_FRAMES = ['*** Begin Patch', '*** End Patch', '*** End of File']
/** What the patch parser of DSH trims: unlike `trim` with U+0085 and without the byte order mark. */
const WHITE_SPACE_RE = /\p{White_Space}/u

function trimWhiteSpace(text) {
  let start = 0
  let end = text.length
  while (start < end && WHITE_SPACE_RE.test(text[start])) start++
  while (end > start && WHITE_SPACE_RE.test(text[end - 1])) end--
  return text.slice(start, end)
}

/**
 * The paths of an `apply_patch` input as the patch parser of DSH reads them, or null
 * when they are not all readable or are too many to look at.
 */
function patchPaths(input) {
  if (typeof input !== 'string') return null
  const paths = []
  let size = 0
  for (const line of input.split(/\r?\n/)) {
    const text = trimWhiteSpace(line)
    const header = PATCH_HEADERS.find((start) => text.startsWith(start))
    if (header === undefined) {
      if (line.startsWith('***') && !PATCH_FRAMES.includes(text)) return null
      continue
    }
    const path = text.slice(header.length)
    size += path.length
    if (paths.push(path) > MAX_PATHS || size > MAX_PATCH_PATH_CHARS) return null
  }
  return paths.length > 0 ? paths : null
}

/** Arguments of a call to the paths of its patch: every source of rules, and the guard, ask again. */
const patchNames = new WeakMap()

function patchPathsOf(args) {
  const { input } = args
  let entry = patchNames.get(args)
  if (entry === undefined || entry.input !== input) patchNames.set(args, entry = { input, paths: patchPaths(input) })
  return entry.paths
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
  if (call.name === 'apply_patch') return patchPathsOf(args)
  const values = PATH_KEYS.map((key) => args[key]).filter((value) => value !== undefined && value !== '')
  return values.every((value) => typeof value === 'string') ? values : null
}

/**
 * The absolute path without dot segments, or null when it is not known. The result is
 * that of `posix.resolve`, which needs more than linear time on a path full of `..`.
 */
export function absolutePath(path, base) {
  if (path.length > MAX_PATH_CHARS || path.includes('\0') || path.startsWith('~')) return null
  if (!path.startsWith('/') && !(typeof base === 'string' && base.startsWith('/'))) return null
  const names = []
  for (const name of (path.startsWith('/') ? path : `${base}/${path}`).split('/')) {
    if (name === '..') names.pop()
    else if (name !== '' && name !== '.') names.push(name)
  }
  return `/${names.join('/')}`
}

/** The absolute paths of a patch, read once per call and directory because every rule asks again. */
const patchCache = new WeakMap()

function absolutePatchPaths(call, cwd) {
  const { input } = call.arguments
  let entry = patchCache.get(call)
  if (entry === undefined || entry.input !== input || entry.cwd !== cwd) {
    const named = patchPathsOf(call.arguments)
    entry = { input, cwd, paths: named === null ? [null] : named.map((path) => absolutePath(path, cwd)) }
    patchCache.set(call, entry)
  }
  return entry.paths
}

/** The absolute paths to compare; `null` for one that is not resolved. */
function pathsOf(call, { cwd }) {
  const resolved = Array.isArray(call.resolvedPaths) ? call.resolvedPaths : []
  if (call.name === 'apply_patch') return [...absolutePatchPaths(call, cwd), ...resolved]
  if (resolved.length > 0) return resolved
  return hasPath(call) || call.name === 'str_replace_editor' ? [null] : []
}

function matchesPath(specifier, call, ctx, meter) {
  if (call.name === 'apply_patch' && typeof call.arguments.input === 'string' && !spend(meter, call.arguments.input.length / 16)) return true
  const paths = pathsOf(call, ctx)
  if (paths.length === 0) return false
  const bases = (ctx.cwd?.length ?? 0) + (ctx.projectRoot?.length ?? 0)
  if (!spend(meter, (specifier.length + bases) * SEGMENT_UNITS)) return true
  const patterns = absolutePatterns(specifier, ctx)?.map((pattern) => patternSegments(fold(pattern)))
  if (patterns === undefined) return true
  return paths.some((path) => {
    if (typeof path !== 'string' || !path.startsWith('/') || path.length > MAX_PATH_CHARS) return true
    if (!spend(meter, path.length * CHARACTER_UNITS) || hasLongMarkRun(path)) return true
    const segments = fold(path).split('/').filter(Boolean).map((name) => ({ name, characters: [...name] }))
    return patterns.some((pattern) => matchesSegments(pattern, segments, meter))
  })
}

// ---------------------------------------------------------------------------
// Matching: hosts and names
// ---------------------------------------------------------------------------

/** A host name has at most 253 characters; the rest leaves room for a user name and a port. */
const MAX_AUTHORITY_CHARS = 1024
// `http:host` has no slashes and still names a host.
const AUTHORITY_RE = /^[^:/\\?#]*:?[/\\\s]*([^/\\?#]*)/
/** Arguments of a call to its URL and host: parsing costs more than comparing, and every rule asks again. */
const hostCache = new WeakMap()

/** The host of a URL, or null when it has none or is not worth parsing: `URL` needs more than linear time on a long host. */
function hostOf(text) {
  if (AUTHORITY_RE.exec(text)[1].length > MAX_AUTHORITY_CHARS) return null
  try {
    return new URL(text).hostname.replace(/\.$/, '')
  } catch {
    return null
  }
}

function hostOfCall(args) {
  const { url } = args
  let entry = hostCache.get(args)
  if (entry?.url !== url) hostCache.set(args, entry = { url, host: hostOf(url) })
  return entry.host
}

function matchesHost(specifier, call, ctx, meter) {
  const { url } = call.arguments
  if (typeof url !== 'string') return true
  const read = hostCache.get(call.arguments)?.url === url ? 0 : url.length
  if (!spend(meter, TEXT_UNITS + (specifier.length + read) * LEX_UNITS)) return true
  const domain = /^domain:(?:\*\.)?([^*]+)$/.exec(specifier.replace(/\s+/g, ''))
  const host = hostOfCall(call.arguments)
  // A specifier of another form, or a URL that does not parse, cannot be excluded.
  if (domain === null || host === null) return true
  const wanted = hostOf(`http://${domain[1]}`) ?? domain[1].toLowerCase()
  return host === wanted || host.endsWith(`.${wanted}`)
}

/** What normalizing one character costs at worst, as in Cyrillic or Hangul text. */
const NORMALIZE_UNITS = 8

function matchesArgument(keys, normalize = (text) => normalizeText(text.trim()).toLowerCase()) {
  return (specifier, call, ctx, meter) => {
    const wanted = normalize(specifier.replace(/(?::| )\*$/, ''))
    return keys.some((key) => {
      const value = call.arguments[key]
      if (typeof value !== 'string') return false
      if (!spend(meter, TEXT_UNITS + specifier.length + value.length * NORMALIZE_UNITS) || hasLongMarkRun(value)) return true
      return normalize(value) === wanted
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
/**
 * `run_code` runs a script, which can do the work of these tools. Only a rule without a
 * specifier covers it: what the script will do is not known, and a rule on one command
 * or folder would forbid every script.
 */
const COVERED_BY_SCRIPT = new Set(['bash', 'read', 'edit', 'write', 'subagent', 'subagent_fork'])
/** Tools whose arguments do not show what will run: text sent in pieces, and a script that starts agents. */
const OPAQUE_TOOLS = new Set(['terminal_send', 'workflow'])

/** True when the rule is about the called tool; a read rule also covers a search in a given path. */
function isAboutTool(rule, call) {
  if (rule.tool === call.name || ALSO_COVERED.get(rule.tool)?.includes(call.name)) return true
  if (call.name === 'run_code') return rule.specifier === null && COVERED_BY_SCRIPT.has(rule.tool)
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
export function matchPermissions({ deny, ask }, call, ctx, meter = createMeter()) {
  for (const [decision, rules] of [['deny', deny], ['ask', ask]]) {
    const index = rules.findIndex((rule) => applies(rule, call, ctx, meter))
    if (index !== -1) return { decision, number: index + 1, rule: rules[index] }
  }
  return null
}
