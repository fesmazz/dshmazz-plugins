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
 * not. It builds no `RegExp` from settings text. The policy listener (C8) owns
 * the enforcement.
 */

import { registerCodes } from './codes.js'
import { isErr, ok } from './result.js'
import { dshToolFor } from './toolmap.js'

registerCodes('settings', {
  'settings-invalid': 'warning',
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

/** One Claude rule restricts each DSH tool that can do the same work. */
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
 * nothing; one that is refused or invalid is skipped and counted, and the rules
 * of the others still apply.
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
      if (file.code !== 'not-found') warnings.push({ code: file.code, count: 1 })
      continue
    }
    const parsed = parseSettings(file.value.text, source)
    permissions.deny.push(...parsed.deny)
    permissions.ask.push(...parsed.ask)
    permissions.allowIgnored += parsed.allowIgnored
    ignored.push(...parsed.ignored)
    warnings.push(...file.value.warnings.map((code) => ({ code, count: 1 })), ...parsed.warnings)
  }
  return ok({ permissions, ignored, warnings })
}

// ---------------------------------------------------------------------------
// Matching: shell commands
// ---------------------------------------------------------------------------

/** Command separators, and the brackets and backticks around a nested command. */
const SEPARATOR_RE = /\$\(|[;|&\n`(){}]/
/** What may stand before the command word: a wrapper, a shell keyword or an assignment. */
const LEADING_RE = /^(?:(?:sudo|env|time|nohup|command|exec|if|then|elif|else|while|until|do|!)(?= |$)|[A-Za-z_]\w*(?:\[[^\] ]*\])?\+?=[^ ]*) ?/
/** More leading words than this are not followed; the command then matches every rule. */
const MAX_LEADING_WORDS = 256
/** Above this size an inner `*` is not searched; its fixed start decides. */
const MAX_GLOB_CHARS = 16 * 1024

const collapse = (text) => text.trim().replace(/\s+/g, ' ')

/** Index of the quote that closes the one at `start`, or -1. */
function closingQuote(text, start) {
  if (text[start] === "'") return text.indexOf("'", start + 1)
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '"') return i
  }
  return -1
}

/** Replace each quoted string by `_`, so that a separator inside it splits nothing. */
function maskQuoted(text) {
  const parts = []
  let copied = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '"' || text[i] === "'") {
      const end = closingQuote(text, i)
      if (end === -1) break
      parts.push(text.slice(copied, i), '_')
      copied = end + 1
      i = end
    }
  }
  parts.push(text.slice(copied))
  return parts.join('')
}

/**
 * Add a segment, and what is left of it after each word that may stand before
 * the command; false when there are too many. Once a wrapper has options, every
 * later word may be the command, because an option value looks the same.
 */
function addSegment(segment, texts) {
  let rest = segment
  let wrapped = false
  let inOptions = false
  for (let words = 0; words <= MAX_LEADING_WORDS; words++) {
    if (rest === '') return true
    texts.add(rest)
    const leading = LEADING_RE.exec(rest)
    if (leading !== null) {
      wrapped = true
      rest = rest.slice(leading[0].length)
      continue
    }
    inOptions ||= wrapped && rest.startsWith('-')
    if (!inOptions) return true
    const space = rest.indexOf(' ')
    rest = space === -1 ? '' : rest.slice(space + 1)
  }
  return false
}

/**
 * The texts of a command that a rule is compared with: the whole command and
 * its segments, each as written, without quotes and with quoted strings masked.
 */
function splitCommand(command) {
  const joined = command.replace(/\\\r?\n/g, ' ')
  const texts = new Set()
  let complete = true
  for (const view of [joined, joined.replace(/['"\\]/g, ''), maskQuoted(joined)]) {
    for (const segment of [view, ...view.split(SEPARATOR_RE)]) {
      if (!addSegment(collapse(segment), texts)) complete = false
    }
  }
  const sorted = [...texts].sort()
  return { texts, sorted, complete, size: sorted.reduce((sum, text) => sum + text.length, 0) }
}

/** One split for each call object, because a call is matched against every rule. */
const splitCache = new WeakMap()

function commandOf(call) {
  const { command } = call.arguments
  let entry = splitCache.get(call)
  if (entry === undefined || entry.command !== command) {
    entry = { command, split: splitCommand(command) }
    splitCache.set(call, entry)
  }
  return entry.split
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
function matchesPieces(text, pieces) {
  const last = pieces[pieces.length - 1]
  if (!text.startsWith(pieces[0])) return false
  let from = pieces[0].length
  for (const piece of pieces.slice(1, -1)) {
    const at = text.indexOf(piece, from)
    if (at === -1) return false
    from = at + piece.length
  }
  return text.length - last.length >= from && text.endsWith(last)
}

function matchesCommand(specifier, call) {
  if (typeof call.arguments.command !== 'string') return true
  const { texts, sorted, complete, size } = commandOf(call)
  if (!complete) return true
  const pattern = collapse(specifier).replace(/:\*$/, ' *')
  if (!pattern.includes('*')) return texts.has(pattern)
  const pieces = pattern.split('*')
  if (pieces.length === 2 && pieces[1] === '') {
    // `prefix *` ends at a word boundary, `prefix*` anywhere.
    return someStartsWith(sorted, pieces[0]) || texts.has(pieces[0].trimEnd())
  }
  if (size > MAX_GLOB_CHARS) return someStartsWith(sorted, pieces[0].trimEnd())
  // A final ` *` also stands for no argument at all.
  const bare = pattern.endsWith(' *') ? pattern.slice(0, -2).split('*') : null
  return sorted.some((text) => matchesPieces(text, pieces) || (bare !== null && matchesPieces(text, bare)))
}

// ---------------------------------------------------------------------------
// Matching: paths
// ---------------------------------------------------------------------------

const FOLDS_CASE = process.platform === 'darwin' || process.platform === 'win32'
const fold = (text) => (FOLDS_CASE ? text.toLowerCase() : text)
/** No real path is longer; one that is counts as unresolved. */
const MAX_PATH_CHARS = 8192

/** The absolute patterns of a path specifier, or null when its base is unknown. */
function absolutePatterns(specifier, { cwd, projectRoot, home }) {
  if (specifier.startsWith('//')) return [specifier.slice(1)]
  const [base, rest] = specifier === '~' || specifier.startsWith('~/') ? [home, specifier.slice(1)]
    : specifier.startsWith('/') ? [projectRoot, specifier]
      : [cwd, `/${specifier}`]
  if (typeof base !== 'string' || !base.startsWith('/')) return null
  // As in a gitignore file, a bare name is meant at any depth.
  const bareName = specifier !== '~' && !specifier.replace(/\/+$/, '').includes('/')
  return bareName ? [`${base}${rest}`, `${base}/**${rest}`] : [`${base}${rest}`]
}

/** Split a pattern in segments, with dot segments resolved and `**` runs joined. */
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
  return segments
}

/** Match one name against a pattern with `*` and `?`, without backtracking further than the last `*`. */
function matchesWildcards(glob, name) {
  if (glob.replaceAll('*', '').length > name.length) return false
  const pattern = [...glob.replace(/\*+/g, '*')]
  const text = [...name]
  let p = 0
  let t = 0
  let star = -1
  let resume = 0
  while (t < text.length) {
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
  return pattern.slice(p).every((character) => character === '*')
}

function matchesName(glob, name) {
  if (glob === name) return true
  // A character class counts as any character, which can only match more.
  return /[*?[]/.test(glob) && (matchesWildcards(glob, name) || matchesWildcards(glob.replace(/\[[^\]]+\]/g, '?'), name))
}

/** True when the pattern names the path or a directory above it. */
function matchesSegments(pattern, path) {
  if (pattern.filter((segment) => segment !== '**').length > path.length) return false
  let p = 0
  let t = 0
  let star = -1
  let resume = 0
  while (p < pattern.length) {
    if (pattern[p] === '**') {
      star = p++
      resume = t
    } else if (t < path.length && matchesName(pattern[p], path[t])) {
      p++
      t++
    } else if (star !== -1 && resume < path.length) {
      p = star + 1
      t = ++resume
    } else return false
  }
  return true
}

/** The resolved path arguments of a call; `null` for one that is not resolved. */
function pathsOf(call) {
  if (Array.isArray(call.resolvedPaths) && call.resolvedPaths.length > 0) return call.resolvedPaths
  return hasPath(call) ? [null] : []
}

const hasPath = (call) => ['file_path', 'path'].some((key) => call.arguments[key] !== undefined && call.arguments[key] !== '')

function matchesPath(specifier, call, ctx) {
  const paths = pathsOf(call)
  if (paths.length === 0) return false
  const patterns = absolutePatterns(specifier, ctx)?.map((pattern) => patternSegments(fold(pattern)))
  if (patterns === undefined) return true
  return paths.some((path) => {
    if (typeof path !== 'string' || !path.startsWith('/') || path.length > MAX_PATH_CHARS) return true
    const segments = fold(path).split('/').filter(Boolean)
    return patterns.some((pattern) => matchesSegments(pattern, segments))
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

function matchesHost(specifier, call) {
  const domain = /^domain:(?:\*\.)?([^*]+)$/.exec(specifier.replace(/\s+/g, ''))
  const host = hostOf(call.arguments.url)
  // A specifier of another form, or a URL that does not parse, cannot be excluded.
  if (domain === null || host === null) return true
  const wanted = hostOf(`http://${domain[1]}`) ?? domain[1].toLowerCase()
  return host === wanted || host.endsWith(`.${wanted}`)
}

function matchesArgument(keys) {
  return (specifier, call) => {
    const wanted = specifier.replace(/(?::| )\*$/, '').toLowerCase()
    return keys.some((key) => typeof call.arguments[key] === 'string' && call.arguments[key].trim().toLowerCase() === wanted)
  }
}

const MATCHERS = new Map([
  ['bash', matchesCommand],
  ...['read', 'edit', 'write', 'glob', 'grep'].map((tool) => [tool, matchesPath]),
  ['web_fetch', matchesHost],
  ...['subagent', 'subagent_fork'].map((tool) => [tool, matchesArgument(['name', 'description'])]),
  ['skill', matchesArgument(['name'])],
])

/** True when the rule is about the called tool; a read rule also covers a search in a given path. */
function isAboutTool(rule, call) {
  if (rule.tool === call.name) return true
  return rule.tool === 'read' && (call.name === 'grep' || call.name === 'glob') && hasPath(call)
}

/**
 * True when a `deny` or `ask` rule applies to a call. Pure; it never throws and
 * matches when it cannot decide.
 *
 * @param {{tool: string, specifier: string|null}} rule - from `compileRule`.
 * @param {{name: string, arguments: object, resolvedPaths?: (string|null)[]}} call - the DSH
 *   call; `resolvedPaths` holds its path arguments as absolute real paths, `null` for
 *   one that could not be resolved.
 * @param {{cwd: string, projectRoot: string, home: string}} ctx - the bases of path rules, real paths.
 */
export function matchRule(rule, call, ctx) {
  const safeCall = isRecord(call.arguments) ? call : { ...call, arguments: {} }
  if (!isAboutTool(rule, safeCall)) return false
  if (rule.specifier === null) return true
  // A specifier of a tool without specifiers here is taken as the bare name.
  return MATCHERS.get(rule.tool)?.(rule.specifier, safeCall, ctx) ?? true
}

/**
 * The first rule that applies, `deny` before `ask`, or null when DSH decides.
 * @returns {{decision: 'deny'|'ask', number: number, rule: object} | null}
 *   `number` is the 1-based position in the list, the only part a message may show.
 */
export function matchPermissions({ deny, ask }, call, ctx) {
  for (const [decision, rules] of [['deny', deny], ['ask', ask]]) {
    const index = rules.findIndex((rule) => matchRule(rule, call, ctx))
    if (index !== -1) return { decision, number: index + 1, rule: rules[index] }
  }
  return null
}
