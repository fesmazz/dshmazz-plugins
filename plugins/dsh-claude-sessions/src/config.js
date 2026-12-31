/**
 * Configuration normalization for the Claude Sessions plugin (ui.md section 5).
 *
 * The union table in `docs/claude-sessions/specs/ui.md` section 5 is the single
 * source of truth for keys, types and defaults; `CONFIG_KEYS` below is the code
 * half of that golden list and `scripts/check-config-table.js` checks that the
 * two stay equal. `normalizeConfig(raw)` validates one raw plugin row and
 * returns `{ config, warnings }`: unknown keys and removed keys warn, a wrong
 * type or out-of-range value falls back to the default with a warning, the
 * result is deeply frozen and it never throws.
 *
 * The module is pure: it imports no `node:fs`. The `ledger.path` confinement
 * check (threat model AC-07) therefore receives `realpath` (and, for the
 * repository case, `isInRepository`) as injected dependencies; the caller wires
 * them from the read seam. `node:os` is used only for the `<home>` default.
 */

import { homedir } from 'node:os'

const KiB = 1024
const MiB = 1024 * 1024
const GiB = 1024 * 1024 * 1024

/** `import.titlePrefix` cap, in characters. */
const TITLE_PREFIX_MAX = 16
/** `hooks.costJustification.linePrefix` length range. */
const LINE_PREFIX_MAX = 80
/** `hooks.modelPolicy.reviewWords` count range. */
const REVIEW_WORDS_MAX = 16
/** `ui.command` shape. */
const COMMAND_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
/** `hooks.modelPolicy.reviewWords` word shape. */
const REVIEW_WORD_PATTERN = /^[a-z0-9-]{1,32}$/

/**
 * Every key of the union table, in table order. `type` is the canonical tag
 * shared with `scripts/check-config-table.js`; `default` is the JS value
 * (`<home>` stays symbolic for the two home-relative paths).
 *
 * @type {{key: string, type: string, default: unknown, [k: string]: unknown}[]}
 */
const SCHEMA = [
  { key: 'store.dir', type: 'path', default: '<home>/.claude/projects', forbidRootAndHome: true },
  { key: 'reader.readSidecars', type: 'bool', default: false },

  { key: 'limits.lineCapBytes', type: 'int', default: 4 * MiB },
  { key: 'limits.fileCapBytes', type: 'int', default: 1 * GiB },
  { key: 'limits.maxNodes', type: 'int', default: 500000 },
  { key: 'limits.readChunkBytes', type: 'int', default: 1 * MiB },
  { key: 'limits.scanTimeMs', type: 'int', default: 120000 },
  { key: 'limits.probeHeadBytes', type: 'int', default: 64 * KiB },
  { key: 'limits.probeTailBytes', type: 'int', default: 256 * KiB },
  { key: 'limits.maxFolders', type: 'int', default: 500 },
  { key: 'limits.maxCandidates', type: 'int', default: 200 },
  { key: 'limits.maxSidecarBytes', type: 'int', default: 1 * MiB },
  { key: 'limits.maxLinkHints', type: 'int', default: 500 },
  { key: 'limits.maxLinkProbes', type: 'int', default: 500 },
  { key: 'limits.linkProbeTimeMs', type: 'int', default: 30000 },

  { key: 'context.budgetBytes', type: 'int', default: 400 * KiB },
  { key: 'context.summaryMaxBytes', type: 'int', default: 128 * KiB },
  { key: 'context.promptMaxBytes', type: 'int', default: 64 * KiB },
  { key: 'context.assistantTextMaxBytes', type: 'int', default: 32 * KiB },
  { key: 'context.toolInputMaxBytes', type: 'int', default: 8 * KiB },
  { key: 'context.toolResultMaxBytes', type: 'int', default: 8 * KiB },
  { key: 'context.noticeMaxBytes', type: 'int', default: 2 * KiB },
  { key: 'context.maxNotices', type: 'int', default: 20 },
  { key: 'context.maxEntries', type: 'int', default: 4000 },
  { key: 'context.maxSidecarReads', type: 'int', default: 50 },
  { key: 'context.maxImages', type: 'int', default: 20 },
  { key: 'context.imageMaxBytes', type: 'int', default: 1 * MiB },
  { key: 'context.imageTotalBytes', type: 'int', default: 8 * MiB },

  { key: 'redact.mode', type: 'enum', default: 'mask', values: ['mask', 'warn'] },

  { key: 'roots.allowedCwd', type: 'paths', default: [] },
  { key: 'instructions.pathMap', type: 'pathMap', default: [] },
  { key: 'instructions.fallbackCwd', type: 'pathOrNull', default: null },
  { key: 'instructions.userClaudeDir', type: 'path', default: '<home>/.claude', forbidRootAndHome: true },
  { key: 'instructions.loadUserClaudeMd', type: 'bool', default: true },
  { key: 'instructions.loadAncestors', type: 'bool', default: true },
  { key: 'instructions.maxAncestors', type: 'int', default: 8 },
  { key: 'instructions.maxImportDepth', type: 'int', default: 5 },
  { key: 'instructions.maxImports', type: 'int', default: 64 },
  { key: 'instructions.maxFileBytes', type: 'int', default: 256 * KiB },
  { key: 'instructions.packBudgetBytes', type: 'int', default: 192 * KiB },
  { key: 'instructions.maxPackFiles', type: 'int', default: 100 },
  { key: 'instructions.dshNames', type: 'strings', default: ['AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md'] },
  { key: 'instructions.dshMaxBytes', type: 'int', default: 65536 },
  { key: 'skills.expose', type: 'enum', default: 'imported', values: ['imported', 'always', 'off'] },
  { key: 'agents.catalog', type: 'bool', default: true },

  { key: 'import.includeReasoning', type: 'bool', default: false },
  { key: 'import.keepImages', type: 'bool', default: false },
  { key: 'import.noticeKinds', type: 'strings', default: ['peer-message', 'user-unclassified'] },
  { key: 'import.titlePrefix', type: 'string', default: '', maxLength: TITLE_PREFIX_MAX },
  { key: 'import.maxSeedBytes', type: 'int', default: 64 * MiB },
  { key: 'import.maxEvents', type: 'int', default: 50000 },
  { key: 'import.budgetBytes', type: 'int', default: 256 * MiB },
  { key: 'import.seedNoticeMaxBytes', type: 'int', default: 8 * KiB },

  { key: 'ledger.enabled', type: 'bool', default: true },
  { key: 'ledger.path', type: 'pathOrEmpty', default: '' },
  { key: 'ledger.maxEntries', type: 'int', default: 5000 },
  { key: 'ledger.maxBytes', type: 'int', default: 4 * MiB },
  { key: 'ledger.rebuildTimeMs', type: 'int', default: 30000 },

  { key: 'delivery.mode', type: 'enum', default: 'provider', values: ['provider', 'notice-only'] },
  { key: 'delivery.maxBytes', type: 'int', default: 32 * KiB },
  { key: 'delivery.loadTimeoutMs', type: 'int', default: 5000 },
  { key: 'delivery.order', type: 'int', default: 1000 },

  { key: 'policy.enforceProjectRules', type: 'bool', default: true },

  { key: 'toolMap.argBytes', type: 'int', default: 4096 },
  { key: 'toolMap.noteInputBytes', type: 'int', default: 500 },
  { key: 'toolMap.noteResultBytes', type: 'int', default: 2000 },
  { key: 'toolMap.noticeMaxLines', type: 'int', default: 40 },

  { key: 'ui.listLimit', type: 'int', default: 20 },
  { key: 'ui.confirmTtlSeconds', type: 'int', default: 600 },
  { key: 'ui.pickerOptions', type: 'int', default: 8 },
  { key: 'ui.command', type: 'string', default: 'claude-sessions', pattern: COMMAND_PATTERN },

  { key: 'links.maxNodes', type: 'int', default: 50 },
  { key: 'links.maxDepth', type: 'int', default: 3 },
  { key: 'links.maxChildren', type: 'int', default: 8 },
  { key: 'links.readLines', type: 'int', default: 200 },
  { key: 'links.maxTreeBytes', type: 'int', default: 128 * MiB },
  { key: 'links.maxMessagesPerChild', type: 'int', default: 100 },
  { key: 'links.maxMessagesPerTree', type: 'int', default: 300 },
  { key: 'links.readsPerTurn', type: 'int', default: 5 },
  { key: 'links.readBytesPerTree', type: 'int', default: 2 * MiB },
  { key: 'links.searchTimeMs', type: 'int', default: 5000 },

  { key: 'hooks.execute', type: 'enum', default: 'never', values: ['never'] },
  { key: 'hooks.scope', type: 'enum', default: 'continued', values: ['continued', 'all'] },
  { key: 'hooks.stopGate.enabled', type: 'bool', default: false },
  { key: 'hooks.stopGate.maxAddedLines', type: 'int', default: 400 },
  { key: 'hooks.stopGate.tools', type: 'strings', default: ['write', 'edit'] },
  { key: 'hooks.stopGate.steer', type: 'bool', default: true },
  { key: 'hooks.costJustification.enabled', type: 'bool', default: false },
  { key: 'hooks.costJustification.tools', type: 'strings', default: ['subagent', 'subagent_fork'] },
  { key: 'hooks.costJustification.field', type: 'string', default: 'prompt' },
  { key: 'hooks.costJustification.linePrefix', type: 'string', default: 'Cost choice:', minLength: 1, maxLength: LINE_PREFIX_MAX },
  { key: 'hooks.modelPolicy.enabled', type: 'bool', default: false },
  { key: 'hooks.modelPolicy.tools', type: 'strings', default: ['subagent'] },
  { key: 'hooks.modelPolicy.field', type: 'string', default: 'prompt' },
  { key: 'hooks.modelPolicy.lightModels', type: 'strings', default: [] },
  { key: 'hooks.modelPolicy.reviewWords', type: 'strings', default: ['review', 'audit'], wordPattern: REVIEW_WORD_PATTERN, maxWords: REVIEW_WORDS_MAX },
]

/**
 * The golden list: `(key, type, default)` for every union-table key, in table
 * order. Compared by `test/config.test.js` against the fixture generated from
 * the table, so a key added or removed here without a matching table row (or
 * the reverse) fails the gate.
 */
export const CONFIG_KEYS = SCHEMA.map(({ key, type, default: def }) => ({ key, type, default: def }))

/**
 * Keys removed from earlier drafts. A raw config still carrying one gets the
 * "unknown key" warning together with the new name (or the removal note).
 */
const REMOVED_KEYS = new Map([
  ['storeDir', 'store.dir'],
  ['storeRoot', 'store.dir'],
  ['createMissingCwd', null],
  ['pathMap', 'instructions.pathMap'],
  ['import.maxImages', 'context.maxImages'],
  ['import.imageBytes', 'context.imageMaxBytes / context.imageTotalBytes'],
  ['import.noticeMaxBytes', 'import.seedNoticeMaxBytes'],
  ['instructions.skills.expose', 'skills.expose'],
  ['instructions.agents.catalog', 'agents.catalog'],
])

const SCHEMA_BY_KEY = new Map(SCHEMA.map((entry) => [entry.key, entry]))

/** A POSIX absolute path with no NUL. */
function isAbsolutePosix(value) {
  return typeof value === 'string' && value.startsWith('/') && !value.includes('\0')
}

/** Collapse `//`, `/./` and `/../` in an absolute POSIX path (pure, no fs). */
function normalizeAbsolutePosix(value) {
  const out = []
  for (const seg of value.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') { if (out.length) out.pop(); continue }
    out.push(seg)
  }
  return '/' + out.join('/')
}

/** Replace a leading `<home>` with the resolved home directory. */
function resolveHome(value, home) {
  return value.startsWith('<home>') ? home + value.slice('<home>'.length) : value
}

function isPathMapEntry(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && isAbsolutePosix(value.from) && isAbsolutePosix(value.to)
}

/**
 * Validate one value against its schema entry.
 * @returns {{ok: boolean, value?: unknown, warning?: string}}
 */
function validateEntry(entry, value, home) {
  const { key, type, default: def } = entry
  switch (type) {
    case 'int': {
      if (typeof value !== 'number' || Number.isNaN(value) || !Number.isFinite(value)) {
        return { ok: false, warning: `invalid value for "${key}": expected int; using default ${def}` }
      }
      if (!Number.isSafeInteger(value) || value < 0) {
        return { ok: false, warning: `value out of range for "${key}": expected a non-negative safe integer; using default ${def}` }
      }
      return { ok: true, value }
    }
    case 'bool':
      return typeof value === 'boolean'
        ? { ok: true, value }
        : { ok: false, warning: `invalid value for "${key}": expected boolean; using default ${def}` }
    case 'enum':
      return entry.values.includes(value)
        ? { ok: true, value }
        : { ok: false, warning: `invalid value for "${key}": expected one of ${entry.values.join(', ')}; using default ${JSON.stringify(def)}` }
    case 'string': {
      if (typeof value !== 'string') {
        return { ok: false, warning: `invalid value for "${key}": expected string; using default ${JSON.stringify(def)}` }
      }
      if (entry.pattern && !entry.pattern.test(value)) {
        return { ok: false, warning: `invalid value for "${key}": does not match its pattern; using default ${JSON.stringify(def)}` }
      }
      if (entry.maxLength !== undefined && value.length > entry.maxLength) {
        return { ok: false, warning: `invalid value for "${key}": longer than ${entry.maxLength} characters; using default ${JSON.stringify(def)}` }
      }
      if (entry.minLength !== undefined && value.length < entry.minLength) {
        return { ok: false, warning: `invalid value for "${key}": shorter than ${entry.minLength} character; using default ${JSON.stringify(def)}` }
      }
      if (entry.noControl && /[\u0000-\u001f\u007f]/.test(value)) {
        return { ok: false, warning: `invalid value for "${key}": contains control characters; using default ${JSON.stringify(def)}` }
      }
      return { ok: true, value }
    }
    case 'strings': {
      if (!Array.isArray(value) || !value.every((s) => typeof s === 'string')) {
        return { ok: false, warning: `invalid value for "${key}": expected an array of strings; using default ${JSON.stringify(def)}` }
      }
      if (entry.wordPattern && !value.every((s) => entry.wordPattern.test(s))) {
        return { ok: false, warning: `invalid value for "${key}": a word does not match its pattern; using default ${JSON.stringify(def)}` }
      }
      if (entry.maxWords !== undefined && value.length > entry.maxWords) {
        return { ok: false, warning: `invalid value for "${key}": more than ${entry.maxWords} words; using default ${JSON.stringify(def)}` }
      }
      return { ok: true, value: [...value] }
    }
    case 'paths': {
      if (!Array.isArray(value) || !value.every((s) => isAbsolutePosix(s))) {
        return { ok: false, warning: `invalid value for "${key}": expected absolute paths; using default ${JSON.stringify(def)}` }
      }
      return { ok: true, value: [...value] }
    }
    case 'pathMap': {
      if (!Array.isArray(value) || value.length > 16 || !value.every(isPathMapEntry)) {
        return { ok: false, warning: `invalid value for "${key}": expected at most 16 {from, to} entries; using default ${JSON.stringify(def)}` }
      }
      return { ok: true, value: value.map((e) => ({ from: e.from, to: e.to })) }
    }
    case 'path': {
      const raw = typeof value === 'string' ? resolveHome(value, home) : value
      const resolved = typeof raw === 'string' && raw.startsWith('/') ? normalizeAbsolutePosix(raw) : raw
      if (!isAbsolutePosix(resolved)) {
        return { ok: false, warning: `invalid value for "${key}": expected an absolute path; using default ${JSON.stringify(def)}` }
      }
      if (entry.forbidRootAndHome && (resolved === '/' || resolved === home)) {
        return { ok: false, warning: `invalid value for "${key}": "/" and the home directory are not allowed; using default ${JSON.stringify(def)}` }
      }
      return { ok: true, value: resolved }
    }
    case 'pathOrNull':
      if (value === null) return { ok: true, value: null }
      {
        const resolved = typeof value === 'string' ? resolveHome(value, home) : value
        if (!isAbsolutePosix(resolved)) {
          return { ok: false, warning: `invalid value for "${key}": expected an absolute path or null; using default ${JSON.stringify(def)}` }
        }
        return { ok: true, value: resolved }
      }
    case 'pathOrEmpty':
      if (value === '') return { ok: true, value: '' }
      {
        const resolved = typeof value === 'string' ? resolveHome(value, home) : value
        if (!isAbsolutePosix(resolved)) {
          return { ok: false, warning: `invalid value for "${key}": expected an absolute path or an empty string; using default ${JSON.stringify(def)}` }
        }
        return { ok: true, value: resolved }
      }
    default:
      return { ok: false, warning: `unknown type "${type}" for "${key}"` }
  }
}

/**
 * Resolve a configured ledger path directory and report whether it lies inside
 * the store, the user Claude folder or a repository (threat model AC-07).
 * Returns the offending region name, or null when it is outside (or cannot be
 * checked because the directory does not exist yet).
 */
function ledgerConfinement(ledgerPath, storeDir, userClaudeDir, realpath, isInRepository) {
  if (typeof realpath !== 'function') return null
  const dir = ledgerPath.slice(0, ledgerPath.lastIndexOf('/') + 1).replace(/\/$/, '') || '/'
  const resolve = (p) => {
    try { return realpath(p) } catch { return null }
  }
  const ledgerReal = resolve(dir)
  if (ledgerReal == null) return null
  const storeReal = resolve(storeDir)
  if (storeReal != null && (ledgerReal === storeReal || ledgerReal.startsWith(storeReal + '/'))) return 'store'
  const userReal = resolve(userClaudeDir)
  if (userReal != null && (ledgerReal === userReal || ledgerReal.startsWith(userReal + '/'))) return 'user Claude folder'
  if (typeof isInRepository === 'function' && isInRepository(ledgerReal)) return 'repository'
  return null
}

/** Deep-freeze a plain object, including arrays, for the frozen result. */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

/**
 * The default for one key, with `<home>` resolved and array defaults copied so
 * a returned config never shares a reference with the schema.
 */
function cloneDefault(entry, home) {
  const def = typeof entry.default === 'string' && entry.default.startsWith('<home>')
    ? resolveHome(entry.default, home)
    : entry.default
  return Array.isArray(def) ? [...def] : def
}

/**
 * Normalize a raw plugin configuration.
 *
 * @param {unknown} raw - the plugin row's config (dotted leaf keys).
 * @param {{home?: string, realpath?: (p: string) => string, isInRepository?: (dir: string) => boolean}} [deps]
 *   `realpath` and `isInRepository` are injected so the module stays free of
 *   `node:fs`; when omitted, the `ledger.path` confinement check is skipped.
 * @returns {{config: Record<string, unknown>, warnings: string[]}}
 */
export function normalizeConfig(raw, deps = {}) {
  const home = deps.home !== undefined && deps.home !== null ? deps.home : homedir()
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}

  const config = {}
  const warnings = []

  for (const entry of SCHEMA) {
    const value = Object.hasOwn(source, entry.key) ? source[entry.key] : entry.default
    const result = validateEntry(entry, value, home)
    if (result.ok) {
      config[entry.key] = result.value
    } else {
      config[entry.key] = cloneDefault(entry, home)
      warnings.push(result.warning)
    }
  }

  for (const key of Object.keys(source)) {
    if (SCHEMA_BY_KEY.has(key)) continue
    if (REMOVED_KEYS.has(key)) {
      const renamed = REMOVED_KEYS.get(key)
      warnings.push(renamed === null
        ? `unknown key "${key}" (removed; the plugin never creates a directory)`
        : `unknown key "${key}" (renamed to "${renamed}")`)
    } else if (key === 'hooks' || key.startsWith('hooks.')) {
      // `gates.js` refuses the gate, because it was asked for in a form that is not read.
      warnings.push(`unknown key "${key}" (a gate is set by dotted keys such as "hooks.stopGate.enabled"; its tools are blocked until this is corrected)`)
    } else {
      warnings.push(`unknown key "${key}"`)
    }
  }

  // AC-07: a configured ledger path that resolves inside the store or the user
  // Claude folder is rejected and the ledger is turned off for this run.
  if (config['ledger.path'] !== '') {
    const region = ledgerConfinement(config['ledger.path'], config['store.dir'], config['instructions.userClaudeDir'], deps.realpath, deps.isInRepository)
    if (region !== null) {
      warnings.push(`ledger-path-refused: configured ledger.path resolves inside the ${region}; the ledger is off for this run`)
      config['ledger.enabled'] = false
      config['ledger.path'] = ''
    }
  }

  return { config: deepFreeze(config), warnings }
}
