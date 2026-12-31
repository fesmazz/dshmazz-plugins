/**
 * Working-directory mapping and project instructions (C3;
 * instructions-and-settings.md sections 1 to 4).
 *
 * Four parts: `mapCwd` decides the local working directory once, at import;
 * `createGate` is the common reading gate of section 1 on top of the read seam;
 * `loadSections` collects the instruction files that DSH does not render itself
 * and their `@` imports; `loadPack` joins them with the settings rules, agents
 * and skills. Every path and every byte read here is untrusted.
 *
 * The module imports no `node:fs`: stat and realpath go through the seam's
 * `candidate` handle and reads through its rooted `open` (INV-2). It never
 * creates a directory and never puts an absolute path in a message or a label.
 */

import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { cleanLine, loadAgents, loadSkills, parseFrontmatter } from './agents-skills.js'
import { registerCodes } from './codes.js'
import { isCredentialName, isUserClaudeAllowed } from './paths.js'
import { err, isErr, ok } from './result.js'
import { loadSettings } from './settings.js'
import { utf8ByteLength } from './text.js'

registerCodes('instructions', {
  'cwd-unmapped': 'error',
  'cwd-missing': 'error',
  'cwd-not-allowed': 'error',
  'pack-limit': 'error',
  'binary': 'warning',
  'commands-not-supported': 'warning',
  'dsh-budget-dropped': 'warning',
  'import-credential': 'warning',
  'import-cycle': 'warning',
  'import-depth': 'warning',
  'import-duplicate': 'warning',
  'import-escape': 'warning',
  'import-extension': 'warning',
  'import-hidden': 'warning',
  'import-invalid': 'warning',
  'import-limit': 'warning',
  'import-missing': 'warning',
  'pack-budget': 'warning',
  'pack-files': 'warning',
  'section-duplicate': 'warning',
})

const MAX_PATH_MAP = 16
const MAX_ROOT_LEVELS = 40
const MAX_TOKEN_CHARS = 1024
const MAX_LABEL_CHARS = 200
const MAX_REPLACEMENT_RATIO = 0.001
/** Directories never read, wherever they sit in a resolved path. */
const BLOCKED_DIRS = new Set(['.git', '.ssh', '.gnupg', '.aws', '.kube'])
const IMPORT_EXTENSIONS = ['.md', '.markdown', '.txt']
/** The project files Claude Code reads in a directory; only these have import semantics. */
const CLAUDE_NAMES = ['CLAUDE.md', 'CLAUDE.local.md']
const FOLDS_CASE = process.platform === 'darwin' || process.platform === 'win32'

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

const fold = (path) => (FOLDS_CASE ? path.toLowerCase() : path)

/** True when `target` equals `base` or lies under it. Both are normalized absolute paths. */
function isInside(base, target) {
  const root = fold(base)
  const path = fold(target)
  return path === root || path.startsWith(root === '/' ? '/' : `${root}/`)
}

const segmentsOf = (base, target) => relative(base, target).split('/').filter(Boolean)

/** The deepest of `dirs` that contains `path`, or null. */
function deepestRoot(dirs, path) {
  return dirs
    .filter((dir) => isInside(dir, path))
    .reduce((best, dir) => (best === null || dir.length > best.length ? dir : best), null)
}

/** Collapse repeated and trailing slashes; null for a relative path, NUL, `.` or `..`. */
function normalizePosix(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0')) return null
  const segments = path.split('/').filter(Boolean)
  if (segments.includes('.') || segments.includes('..')) return null
  return `/${segments.join('/')}`
}

/**
 * A path made safe to show. File names come from the project, so anything that
 * could look like markup, a line break or a hidden control becomes `_`.
 */
function pathLabel(path) {
  const clean = path.replace(/[^\p{L}\p{N}\p{M} ._@+~/-]/gu, '_')
  return clean.length <= MAX_LABEL_CHARS ? clean : `...${clean.slice(-MAX_LABEL_CHARS)}`
}

/** The last two segments: the only part of a path a message may carry. */
const shortPath = (path) => pathLabel(path.split('/').filter(Boolean).slice(-2).join('/'))

// ---------------------------------------------------------------------------
// Working-directory mapping (section 2)
// ---------------------------------------------------------------------------

/** Map `path` by the longest `from` prefix that ends at a segment boundary, or null. */
function applyPathMap(path, pathMap) {
  let best = null
  for (const entry of pathMap) {
    const from = normalizePosix(entry?.from)
    const to = normalizePosix(entry?.to)
    if (from === null || to === null || !isPrefix(from, path)) continue
    if (best === null || from.length > best.from.length) best = { from, to }
  }
  return best === null ? null : normalizePosix(`${best.to}/${path.slice(best.from.length)}`)
}

/** Case-sensitive on every platform: `from` is a path of the recording machine. */
const isPrefix = (from, path) => path === from || path.startsWith(from === '/' ? '/' : `${from}/`)

/** The candidate directories in the order of section 2. */
function cwdCandidates({ recorded, relocated, pathMap, userChoice, fallbackCwd }) {
  // An explicit choice is final: when it is refused, no other directory replaces it.
  if (userChoice !== undefined && userChoice !== null) {
    return [{ how: 'user', path: normalizePosix(userChoice), from: null }]
  }
  const entries = Array.isArray(pathMap) ? pathMap.slice(0, MAX_PATH_MAP) : []
  const candidates = []
  for (const source of [relocated, recorded]) {
    const from = normalizePosix(source)
    const path = from === null ? null : applyPathMap(from, entries)
    if (path !== null) candidates.push({ how: 'map', path, from })
  }
  const same = normalizePosix(recorded)
  if (same !== null) candidates.push({ how: 'same', path: same, from: same })
  const fallback = normalizePosix(fallbackCwd)
  if (fallback !== null) candidates.push({ how: 'fallback', path: fallback, from: null })
  return candidates
}

/** Real path of `path`, or the path itself when it does not resolve. */
async function realOrSelf(path, seam) {
  const real = await seam.candidate.realpath(path)
  return isErr(real) ? path : real.value
}

/**
 * True for a directory that is never a working directory: the filesystem root,
 * the home directory or a parent of it, and the Claude folders with their content.
 */
function isRefusedCwd(path, { home, claudeDirs }) {
  return path === '/' || isInside(path, home) || claudeDirs.some((dir) => isInside(dir, path))
}

/** Lexical and real form of each path, so a refusal holds before and after `realpath`. */
async function refusedPlaces({ home, userDir, storeRoot }, seam) {
  const homeLexical = normalizePosix(home) ?? '/'
  const claude = [userDir, storeRoot].map(normalizePosix).filter((path) => path !== null)
  return {
    lexical: { home: homeLexical, claudeDirs: claude },
    real: {
      home: await realOrSelf(homeLexical, seam),
      claudeDirs: await Promise.all(claude.map((path) => realOrSelf(path, seam))),
    },
  }
}

/** Real paths of the allowed roots that exist. */
async function realRoots(allowedRoots, seam) {
  const roots = []
  for (const root of Array.isArray(allowedRoots) ? allowedRoots : []) {
    const path = normalizePosix(root)
    const real = path === null ? null : await seam.candidate.realpath(path)
    if (real !== null && !isErr(real)) roots.push(real.value)
  }
  return roots
}

/** Check one candidate: `{ real }` when it passes, else `{ code }`. */
async function checkCandidate({ how, path }, { places, roots, lexicalRoots }, seam) {
  if (path === null || isRefusedCwd(path, places.lexical)) return { code: 'cwd-not-allowed' }
  const chosen = how === 'user'
  const real = await seam.candidate.realpath(path)
  if (isErr(real)) {
    if (real.code !== 'not-found') return { code: 'cwd-not-allowed' }
    if (chosen || deepestRoot([...lexicalRoots, ...roots], path) !== null) return { code: 'cwd-missing' }
    // A recorded path of another machine that simply does not exist here has no mapping.
    return { code: how === 'same' ? 'cwd-unmapped' : 'cwd-not-allowed' }
  }
  if (isRefusedCwd(real.value, places.real)) return { code: 'cwd-not-allowed' }
  const stat = await seam.candidate.stat(real.value)
  if (isErr(stat) || !stat.value.isDirectory()) return { code: 'cwd-not-allowed' }
  if (!chosen && deepestRoot(roots, real.value) === null) return { code: 'cwd-not-allowed' }
  return { real: real.value }
}

const CWD_HINTS = {
  'cwd-missing': 'does not exist here: create it or choose another directory',
  'cwd-not-allowed': 'is not allowed: choose a directory in the preview or add an allowed root',
}

function cwdFailure(failures) {
  // The most useful answer first: a directory the user only has to create.
  for (const code of ['cwd-missing', 'cwd-not-allowed']) {
    const failure = failures.find((item) => item.code === code)
    if (failure) return err(code, `The directory "${shortPath(failure.path ?? '')}" ${CWD_HINTS[code]}.`)
  }
  return err('cwd-unmapped', 'The recorded directory has no local mapping: set instructions.pathMap or choose a directory.')
}

/** The roots a working directory may lie under; the same list at import and at resume. */
export function allowedCwdRoots(allowedRoots, fallbackCwd) {
  const roots = Array.isArray(allowedRoots) ? allowedRoots : []
  return typeof fallbackCwd === 'string' ? [...roots, fallbackCwd] : [...roots]
}

/**
 * Decide the local working directory of one imported transcript.
 *
 * @param {{recorded?: string, relocated?: string, pathMap?: {from: string, to: string}[],
 *   allowedRoots?: string[], userChoice?: string, fallbackCwd?: string|null,
 *   userDir: string, storeRoot: string, home?: string}} input - `userDir` is the
 *   user Claude folder and `storeRoot` the store; both are always refused.
 * @param {object} seam - the read seam; only its `candidate` handle is used.
 * @returns {Promise<{ok: true, value: {cwdLocal: string, how: string, from: string|null, projectRoot: string, floor: string}}
 *   | {ok: false, code: string, message: string}>}
 */
export async function mapCwd(input, seam) {
  const { allowedRoots, fallbackCwd, userDir, storeRoot, home = homedir() } = input
  const rootList = allowedCwdRoots(allowedRoots, fallbackCwd)
  const checks = {
    places: await refusedPlaces({ home, userDir, storeRoot }, seam),
    roots: await realRoots(rootList, seam),
    lexicalRoots: rootList.map(normalizePosix).filter((path) => path !== null),
  }
  const failures = []
  for (const candidate of cwdCandidates(input)) {
    const checked = await checkCandidate(candidate, checks, seam)
    if (checked.code !== undefined) {
      failures.push({ code: checked.code, path: candidate.path })
      continue
    }
    const located = await locateProject(checked.real, rootList, seam)
    if (isErr(located)) return located
    return ok({ cwdLocal: checked.real, how: candidate.how, from: candidate.from, ...located.value })
  }
  return cwdFailure(failures)
}

/**
 * Map every member of a tree on its own; a member that fails does not stop the
 * others. `shared` holds the `mapCwd` input that is equal for all members.
 */
export async function mapCwdMany(items, shared, seam) {
  const results = []
  for (const { id, recorded, relocated, userChoice } of items) {
    results.push({ id, result: await mapCwd({ ...shared, recorded, relocated, userChoice }, seam) })
  }
  return ok(results)
}

/** True when `dir` holds a `.git` file or directory. */
async function hasGitMarker(dir, seam) {
  const entry = await seam.candidate.lstat(join(dir, '.git'))
  return !isErr(entry) && (entry.value.isFile() || entry.value.isDirectory())
}

/** The directories from `top` down to `bottom`, both included. */
function dirChain(top, bottom) {
  const chain = [bottom]
  while (chain[0] !== top && dirname(chain[0]) !== chain[0]) chain.unshift(dirname(chain[0]))
  return chain
}

/**
 * Find the project of a mapped working directory. `floor` is the longest
 * allowed root that contains it (else the directory itself) and nothing above
 * it is ever searched. Without a `.git` marker the directory itself is the
 * project, as in DSH: an allowed root can hold projects of several clients, so
 * it is never a project by itself.
 */
export async function locateProject(cwdLocal, allowedRoots, seam) {
  const real = await seam.candidate.realpath(cwdLocal)
  if (isErr(real)) return err('cwd-missing', `The directory "${shortPath(cwdLocal)}" ${CWD_HINTS['cwd-missing']}.`)
  const floor = deepestRoot(await realRoots(allowedRoots, seam), real.value) ?? real.value
  const nearestFirst = dirChain(floor, real.value).reverse().slice(0, MAX_ROOT_LEVELS)
  for (const dir of nearestFirst) {
    if (await hasGitMarker(dir, seam)) return ok({ projectRoot: dir, floor })
  }
  return ok({ projectRoot: real.value, floor })
}

// ---------------------------------------------------------------------------
// The reading gate (section 1)
// ---------------------------------------------------------------------------

/** Decode UTF-8 text, or null for binary content. */
function decodeText(buffer) {
  if (buffer.includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    const text = new TextDecoder('utf-8').decode(buffer)
    const replaced = text.split('\uFFFD').length - 1
    return replaced > text.length * MAX_REPLACEMENT_RATIO ? null : text
  }
}

/** Read an open descriptor whole; `file-too-large` when it holds more than `maxBytes`. */
async function readBounded(fd, size, maxBytes, seam) {
  if (size > maxBytes) return err('file-too-large', 'instruction file exceeds the size cap')
  // One byte more than allowed, so a file that grew after the check is noticed.
  const buffer = Buffer.alloc(Math.min(size, maxBytes) + 1)
  let used = 0
  while (used < buffer.length) {
    const part = await seam.read(fd, buffer, used, buffer.length - used, used)
    if (isErr(part)) return part
    if (part.value.bytesRead === 0) break
    used += part.value.bytesRead
  }
  if (used > size) return err('changed-during-read', 'file changed during read')
  return ok(buffer.subarray(0, used))
}

/**
 * Build the gate of section 1 for one project.
 *
 * A *scope* says what one read may reach: `{ dirs, user }`, where `dirs` are
 * real directories inside the floor and `user` is the access to the user Claude
 * folder: `'none'`, `'named'` (the exact names of rule 2), `'import'` (those
 * plus a top-level `<name>.md`) or `'top-level'` (only a top-level `<name>.md`).
 *
 * @param {{config: Record<string, unknown>, projectRoot: string, floor: string}} project
 *   `config` is the frozen output of `normalizeConfig`; both paths are real paths.
 * @param {object} seam - the read seam.
 */
export async function createGate({ config, projectRoot, floor }, seam) {
  const userReal = await realOrSelf(config['instructions.userClaudeDir'], seam)
  const storeReal = await realOrSelf(config['store.dir'], seam)
  const maxBytes = config['instructions.maxFileBytes']
  const handles = new Map()

  async function handleFor(dir) {
    if (!handles.has(dir)) handles.set(dir, await seam.registerProject({ projectRoot: dir, floor }))
    return handles.get(dir)
  }

  function userAllows(segments, access) {
    if (access === 'none') return false
    // Switched off means unread by any way, an import included.
    if (segments.length === 1 && segments[0] === 'CLAUDE.md' && !config['instructions.loadUserClaudeMd']) return false
    if (access === 'top-level') return segments.length === 1 && segments[0].endsWith('.md') && isUserClaudeAllowed(segments, { topLevelMd: true })
    return isUserClaudeAllowed(segments, { topLevelMd: access === 'import' })
  }

  /** Rules 1 and 2 on the real path of `path`. */
  async function resolveFile(path, scope) {
    const real = await seam.candidate.realpath(path)
    if (isErr(real)) return real
    // The user Claude folder first: a project root may contain it, and a
    // project symlink into it must not pass as a project file.
    if (isInside(userReal, real.value)) {
      return userAllows(segmentsOf(userReal, real.value), scope.user) ? real : err('denied', 'not allowed')
    }
    if (isInside(storeReal, real.value)) return err('denied', 'not allowed')
    if (deepestRoot(scope.dirs, real.value) === null) return err('import-escape', 'outside the allowed roots')
    if (real.value.split('/').some((segment) => BLOCKED_DIRS.has(segment.toLowerCase()))) return err('denied', 'not allowed')
    return real
  }

  /** Name the root and segments of a resolved file for the seam. */
  async function address(real, scope) {
    if (isInside(userReal, real)) return ok({ root: 'userClaude', segments: segmentsOf(userReal, real) })
    const dir = deepestRoot(scope.dirs, real)
    const handle = await handleFor(dir)
    return isErr(handle) ? handle : ok({ root: handle.value, segments: segmentsOf(dir, real) })
  }

  /**
   * True when the descriptor is still the file that passed `resolveFile`. The
   * seam alone would accept a swapped directory that stays inside the floor.
   */
  async function isSameFile(real, before, opened) {
    if (before.dev !== opened.dev || before.ino !== opened.ino) return false
    const after = await seam.candidate.realpath(real)
    return !isErr(after) && after.value === real
  }

  /** Rules 3 to 5: read a path that `resolveFile` returned for the same scope. */
  async function readResolved(real, scope, cap = maxBytes) {
    const before = await seam.candidate.lstat(real)
    if (isErr(before)) return before
    const target = await address(real, scope)
    if (isErr(target)) return target
    // Only an import may name a top-level file of the user Claude folder.
    const topLevelMd = scope.user === 'import' || scope.user === 'top-level'
    const opened = await seam.open(target.value.root, target.value.segments, { topLevelMd })
    if (isErr(opened)) return opened
    const { fd, stat, warnings } = opened.value
    try {
      if (!await isSameFile(real, before.value, stat)) return err('changed-during-read', 'file changed during read')
      const bytes = await readBounded(fd, stat.size, cap, seam)
      if (isErr(bytes)) return bytes
      const text = decodeText(bytes.value)
      return text === null ? err('binary', 'not a text file') : ok({ text, real, warnings })
    } finally {
      await seam.close(fd)
    }
  }

  const areaOf = (area) => (area === 'user'
    ? { base: userReal, scope: { dirs: [], user: 'named' } }
    : { base: projectRoot, scope: { dirs: [projectRoot], user: 'none' } })

  /** Read one exactly named file of the `'project'` or `'user'` area; `maxBytes` replaces the configured cap. */
  async function readNamed(area, segments, { maxBytes: cap } = {}) {
    const { base, scope } = areaOf(area)
    const real = await resolveFile(join(base, ...segments), scope)
    return isErr(real) ? real : readResolved(real.value, scope, cap)
  }

  /** Sorted entry names of a fixed directory; an absent directory is an empty list. */
  async function listNamed(area, segments) {
    const { base } = areaOf(area)
    const path = join(base, ...segments)
    const stat = await seam.candidate.stat(path)
    if (isErr(stat)) return stat.code === 'not-found' ? ok([]) : stat
    if (!stat.value.isDirectory()) return ok([])
    const real = await seam.candidate.realpath(path)
    if (isErr(real)) return real
    if (!isInside(base, real.value)) return err('import-escape', 'outside the allowed roots')
    // A project may contain the Claude folders; its links must not list them.
    if (area !== 'user' && [userReal, storeReal].some((dir) => isInside(dir, real.value))) return err('denied', 'not allowed')
    const root = area === 'user' ? ok('userClaude') : await handleFor(projectRoot)
    if (isErr(root)) return root
    const names = await seam.readdir(root.value, segments)
    return isErr(names) ? names : ok([...names.value].sort())
  }

  /** The label of a real path, relative to the project root or `~/.claude`. */
  function relPath(real) {
    return pathLabel(isInside(userReal, real)
      ? ['~/.claude', ...segmentsOf(userReal, real)].join('/')
      : relative(projectRoot, real))
  }

  return Object.freeze({ userReal, projectRoot, floor, resolveFile, readResolved, readNamed, listNamed, relPath })
}

// ---------------------------------------------------------------------------
// `@` imports (section 3)
// ---------------------------------------------------------------------------

/** `[^]` instead of `.`, because a line may still end in a carriage return. */
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})([^]*)$/

/** Blank out inline code spans of one paragraph, keeping every offset. */
function maskCodeSpans(paragraph) {
  const runs = [...paragraph.matchAll(/`+/g)].map((match) => ({ start: match.index, length: match[0].length }))
  // The next run of equal length closes a span; found backwards so that many
  // unmatched runs stay linear.
  const nextByLength = new Map()
  for (let i = runs.length - 1; i >= 0; i--) {
    runs[i].closer = nextByLength.get(runs[i].length)
    nextByLength.set(runs[i].length, i)
  }
  const parts = []
  let copied = 0
  for (let i = 0; i < runs.length; i++) {
    const { start, closer } = runs[i]
    if (closer === undefined) continue
    const end = runs[closer].start + runs[closer].length
    parts.push(paragraph.slice(copied, start), '`'.repeat(end - start))
    copied = end
    i = closer
  }
  parts.push(paragraph.slice(copied))
  return parts.join('')
}

/** Blank out fenced code blocks and inline code spans, keeping every offset. */
function maskCode(text) {
  const out = []
  let paragraph = []
  let fence = null
  const flush = () => {
    if (paragraph.length > 0) out.push(maskCodeSpans(paragraph.join('\n')))
    paragraph = []
  }
  for (const line of text.split('\n')) {
    const match = FENCE_RE.exec(line)
    if (fence !== null) {
      const closes = match !== null && match[1][0] === fence[0] && match[1].length >= fence.length && match[2].trim() === ''
      if (closes) fence = null
      out.push('`'.repeat(line.length))
    } else if (match !== null && !(match[1][0] === '`' && match[2].includes('`'))) {
      flush()
      fence = match[1]
      out.push('`'.repeat(line.length))
    } else if (line.trim() === '') {
      flush()
      out.push(line)
    } else {
      paragraph.push(line)
    }
  }
  flush()
  return out.join('\n')
}

/** Drop trailing punctuation that belongs to the sentence, not to the path. */
function trimToken(token) {
  let end = token.length
  while (end > 0 && '.,;:!?)]}\'"'.includes(token[end - 1])) end--
  return token.slice(0, end)
}

/**
 * The `@path` tokens of a text, outside code, in order. Malformed tokens (a
 * URL, NUL, too long) are returned too, so that `resolveImport` counts them.
 * @returns {{token: string, index: number}[]} `index` is the offset of the `@`.
 */
export function parseImports(text) {
  const imports = []
  for (const match of maskCode(text).matchAll(/(?<!\S)@(\S+)/g)) {
    const token = trimToken(match[1])
    if (token !== '') imports.push({ token, index: match.index })
  }
  return imports
}

const hasImportExtension = (path) => IMPORT_EXTENSIONS.some((extension) => path.toLowerCase().endsWith(extension))

/** Gate rule 6 on the segments below an allowed root; a refusal code or null. */
function refusedImportName(segments) {
  if (segments.some(isCredentialName)) return 'import-credential'
  if (segments.some((segment) => segment.startsWith('.') && segment !== '.claude')) return 'import-hidden'
  return null
}

/** The absolute path a token names, with the scope that applies to it. */
function locateToken(token, fromFile, scope, gate) {
  if (token.startsWith('~')) {
    if (!token.startsWith('~/.claude/')) return null
    const user = scope.user === 'import' ? 'import' : 'top-level'
    return { path: join(gate.userReal, token.slice('~/.claude/'.length)), scope: { dirs: [], user } }
  }
  return { path: resolve(dirname(fromFile), token), scope }
}

/**
 * Resolve one import token against the importing file and its scope.
 * @param {string} token - a token of `parseImports`.
 * @param {string} fromFile - real path of the importing file.
 * @param {{dirs: string[], user: string}} scope - what that file may reach.
 * @param {object} gate - the gate of `createGate`.
 * @returns {Promise<{realPath: string, scope: object} | {reject: string}>}
 */
export async function resolveImport(token, fromFile, scope, gate) {
  if (token.length > MAX_TOKEN_CHARS || /[\0\\]|:\/\/|^[a-z][a-z0-9+.-]*:/i.test(token)) return { reject: 'import-invalid' }
  const target = locateToken(token, fromFile, scope, gate)
  if (target === null) return { reject: 'import-escape' }

  const roots = target.scope.user === 'none' ? target.scope.dirs : [...target.scope.dirs, gate.userReal]
  // Lexical refusals come first, so a refused name is never looked up on disk.
  const lexicalRoot = deepestRoot(roots, target.path)
  if (lexicalRoot === null) return { reject: 'import-escape' }
  const lexicalRefusal = refusedImportName(segmentsOf(lexicalRoot, target.path))
  if (lexicalRefusal !== null) return { reject: lexicalRefusal }

  const real = await gate.resolveFile(target.path, target.scope)
  if (isErr(real)) return { reject: real.code === 'not-found' ? 'import-missing' : real.code }
  if (!hasImportExtension(target.path) || !hasImportExtension(real.value)) return { reject: 'import-extension' }
  // Again on the real path: a harmless name may be a link to a refused one.
  const realRefusal = refusedImportName(segmentsOf(deepestRoot(roots, real.value), real.value))
  return realRefusal === null ? { realPath: real.value, scope: target.scope } : { reject: realRefusal }
}

// ---------------------------------------------------------------------------
// What DSH renders itself (section 3, "Dedup against DSH")
// ---------------------------------------------------------------------------

/** DSH ignores an instruction file above this size (`maxSourceBytes`). */
const DSH_MAX_SOURCE_BYTES = 1024 * 1024
/** UTF-8 size of the frame and the introduction DSH puts around a chain. */
const DSH_FRAME_BYTES = 272
const DSH_CLOSE_TAG = '</system-reminder>'

/** Bytes one file takes in the DSH rendering: separator, heading, text, escapes. */
function dshSectionBytes({ relPath, size, text }) {
  const escapes = text === null ? 0 : text.split(DSH_CLOSE_TAG).length - 1
  return utf8ByteLength(`\n\nInstructions from: ${relPath}\n\n`) + size + escapes
}

/**
 * The files of a chain that DSH renders within its budget. DSH collapses files
 * of one directory with equal trimmed text, then drops whole files from the
 * broadest on until the rest fits. A last file that DSH would only truncate
 * counts as not rendered, so that its full text is delivered.
 *
 * @param {{dir: string, relPath: string, size: number, text: string|null}[]} files
 *   in DSH order, broadest directory first.
 * @param {number} maxBytes - `instructions.dshMaxBytes`.
 * @returns {Set<object>} the rendered entries, collapsed duplicates included.
 */
export function dshRenderedFiles(files, maxBytes) {
  const keepers = new Map()
  const keeperOf = new Map()
  for (const file of files) {
    const key = file.text === null ? file : `${file.dir}\0${file.text.trim()}`
    if (!keepers.has(key)) keepers.set(key, file)
    keeperOf.set(file, keepers.get(key))
  }
  const kept = [...keepers.values()]
  let sections = kept.reduce((sum, file) => sum + dshSectionBytes(file), 0)
  let marker = 0
  let start = 0
  while (start < kept.length && DSH_FRAME_BYTES + marker + sections > maxBytes) {
    sections -= dshSectionBytes(kept[start])
    // DSH names every omitted file in a line of its own.
    marker += utf8ByteLength(`${start === 0 ? `Workspace instruction budget ${maxBytes} bytes: omitted \n\n` : ', '}${kept[start].relPath}`)
    start++
  }
  const rendered = new Set(kept.slice(start))
  return new Set(files.filter((file) => rendered.has(keeperOf.get(file))))
}

// ---------------------------------------------------------------------------
// Section loading (section 3)
// ---------------------------------------------------------------------------

/** Order of delivery and of the budget. The files of the user come first, so that no project can push them out. */
const SECTION_ORDER = ['user-claude-md', 'user-rule', 'ancestor', 'claude-md', 'import', 'rule']
const omissionText = (count) => `[${count} instruction section(s) omitted: the instruction size budget was reached]`

const MAX_RULE_PATHS_CHARS = 300

/**
 * The text of a rule file. The condition of a `paths:` header becomes a line for
 * the model, because nothing here enforces it; without one the text is unchanged.
 */
function ruleText(text) {
  const header = parseFrontmatter(text, ['paths'])
  const paths = cleanLine([header?.data.paths ?? ''].flat().join(', '), MAX_RULE_PATHS_CHARS)
  return paths === '' ? text : `applies to: ${paths}\n\n${header.body}`
}

/** Order, de-duplicate by content and cut the collected `{ rank, section }` to the pack budget. */
function assembleSections(collected, budget, count) {
  const seen = new Set()
  const ordered = []
  for (const rank of SECTION_ORDER) {
    for (const { section } of collected.filter((item) => item.rank === rank)) {
      const digest = createHash('sha256').update(section.text).digest('hex')
      if (seen.has(digest)) count('section-duplicate')
      else ordered.push(section)
      seen.add(digest)
    }
  }
  let used = 0
  let kept = 0
  while (kept < ordered.length && used + ordered[kept].bytes <= budget) used += ordered[kept++].bytes
  if (kept === ordered.length) return ordered

  // The marker counts too, so it may push out one more section.
  while (kept > 0 && used + utf8ByteLength(omissionText(ordered.length - kept)) > budget) used -= ordered[--kept].bytes
  const omitted = ordered.length - kept
  count('pack-budget', omitted)
  const text = omissionText(omitted)
  const bytes = utf8ByteLength(text)
  const sections = ordered.slice(0, kept)
  if (used + bytes <= budget) sections.push({ origin: 'size budget', kind: 'marker', relPath: '', text, bytes, truncated: false })
  return sections
}

/**
 * Collect the instruction sections of one project: the files Claude Code would
 * read and DSH does not render, with their `@` imports. No file problem fails
 * the call; each is skipped and counted in `warnings`.
 *
 * @param {{cwdLocal: string, projectRoot: string, floor: string, config: Record<string, unknown>}} project
 *   real paths from `locateProject` and the frozen output of `normalizeConfig`.
 * @param {object} seam - the read seam.
 * @returns {Promise<{ok: true, value: {
 *   sections: {origin: string, kind: string, relPath: string, text: string, bytes: number, truncated: boolean}[],
 *   skippedDsh: {relPath: string, reason: string}[],
 *   warnings: {code: string, count: number}[]}}>}
 */
export async function loadSections({ cwdLocal, projectRoot, floor, config }, seam) {
  const gate = await createGate({ config, projectRoot, floor }, seam)
  const counts = new Map()
  const count = (code, by = 1) => counts.set(code, (counts.get(code) ?? 0) + by)

  const collected = []
  const importers = []
  const skippedDsh = []
  const dshReals = new Set()
  // Each file read so far with its text, its scope and the fewest hops to it.
  const reached = new Map()
  // The outcome of each import token, by importing file and position: null or a code.
  const outcomes = new Map()
  const chain = dirChain(projectRoot, cwdLocal)
  let filesRead = 0

  // The directory itself is a root too: the seam checks names below a root, and
  // the names between project root and working directory were chosen with the cwd.
  const scopeIn = (dir) => ({ dirs: [projectRoot, dir], user: 'none' })
  const importScope = (real) => (isInside(gate.userReal, real)
    ? { dirs: [projectRoot], user: 'import' }
    : { dirs: [dirname(real), projectRoot], user: 'none' })

  /** Read within the file-count cap; a failure is counted and gives null. */
  async function readCounted(real, scope) {
    if (filesRead >= config['instructions.maxPackFiles']) {
      count('pack-files')
      return null
    }
    filesRead++
    const file = await gate.readResolved(real, scope)
    if (isErr(file)) {
      count(file.code)
      return null
    }
    for (const code of file.value.warnings) count(code)
    return file.value.text
  }

  function deliver(kind, origin, real, text) {
    if (text.trim() === '') return
    const section = { origin, kind, relPath: gate.relPath(real), text, bytes: utf8ByteLength(text), truncated: false }
    collected.push({ rank: kind === 'rule' && isInside(gate.userReal, real) ? 'user-rule' : kind, section })
  }

  /** Keep a file whose imports are followed later, one hop from here. */
  function addImporter(real, text) {
    const importer = { real, text, scope: importScope(real) }
    reached.set(real, { ...importer, hops: 1 })
    importers.push(importer)
  }

  /** Take one file that is read because of its name and place, not of an import. */
  async function addRootFile(path, kind, origin, scope) {
    const real = await gate.resolveFile(path, scope)
    if (isErr(real)) {
      if (real.code !== 'not-found') count(real.code)
      return
    }
    if (reached.has(real.value)) {
      count('import-duplicate')
      return
    }
    reached.set(real.value, null)
    const text = await readCounted(real.value, scope)
    if (text === null) return
    deliver(kind, origin, real.value, kind === 'rule' ? ruleText(text) : text)
    addImporter(real.value, text)
  }

  /** The candidate files of the DSH chain, in DSH order. */
  async function readDshChain() {
    const names = config['instructions.dshNames'].filter((name) => name !== '' && name !== '.' && name !== '..' && !/[\\/]/.test(name))
    const files = []
    for (const dir of chain) {
      for (const name of names) {
        const path = join(dir, name)
        const stat = await seam.candidate.stat(path)
        if (isErr(stat) || !stat.value.isFile() || stat.value.size > DSH_MAX_SOURCE_BYTES) continue
        const real = await gate.resolveFile(path, scopeIn(dir))
        // DSH follows a link that this gate refuses, so the entry stays without text.
        const text = isErr(real) ? null : await readCounted(real.value, scopeIn(dir))
        if (isErr(real)) count(real.code)
        files.push({ dir, name, path, real: isErr(real) ? null : real.value, size: stat.value.size, text, relPath: pathLabel(relative(projectRoot, path)) })
      }
    }
    return files
  }

  /** `CLAUDE.md` files from the project root to the working directory. */
  async function addProjectChain() {
    const dshFiles = await readDshChain()
    const rendered = dshRenderedFiles(dshFiles, config['instructions.dshMaxBytes'])
    const byPath = new Map(dshFiles.map((file) => [file.path, file]))
    for (const file of dshFiles) {
      if (rendered.has(file)) {
        skippedDsh.push({ relPath: file.relPath, reason: 'rendered-by-dsh' })
        if (file.real !== null) dshReals.add(file.real)
      } else if (!CLAUDE_NAMES.includes(file.name)) {
        count('dsh-budget-dropped')
      }
    }
    for (const dir of chain) {
      for (const name of CLAUDE_NAMES) {
        const file = byPath.get(join(dir, name))
        if (file === undefined) await addRootFile(join(dir, name), 'claude-md', 'project instructions', scopeIn(dir))
        else addDshClaudeFile(file, rendered.has(file))
      }
      await addRootFile(join(dir, '.claude', 'CLAUDE.md'), 'claude-md', 'project instructions', scopeIn(dir))
    }
  }

  function addDshClaudeFile({ real, text }, isRendered) {
    if (real === null || text === null || reached.has(real)) return
    if (!isRendered && !dshReals.has(real)) deliver('claude-md', 'project instructions', real, text)
    addImporter(real, text)
  }

  /** `CLAUDE.md` files above the project root, up to the floor, far to near. */
  async function addAncestors() {
    if (!config['instructions.loadAncestors'] || projectRoot === floor) return
    const above = dirChain(floor, dirname(projectRoot)).reverse().slice(0, config['instructions.maxAncestors']).reverse()
    for (const dir of above) {
      for (const name of CLAUDE_NAMES) {
        await addRootFile(join(dir, name), 'ancestor', 'instructions above the project', { dirs: [dir], user: 'none' })
      }
    }
  }

  async function addRules(area, base, scope) {
    const listed = await gate.listNamed(area, area === 'user' ? ['rules'] : ['.claude', 'rules'])
    if (isErr(listed)) {
      count(listed.code)
      return
    }
    const names = listed.value.filter((name) => name.endsWith('.md'))
    const cap = config['instructions.maxPackFiles']
    if (names.length > cap) count('pack-files', names.length - cap)
    for (const name of names.slice(0, cap)) await addRootFile(join(base, name), 'rule', 'rule file', scope)
  }

  /**
   * Note the outcome of one token: null when its file was taken, else a code. A
   * file can be followed again from fewer hops; then only a token that the
   * depth limit stopped before gets a new outcome.
   */
  function note(place, code) {
    if (!outcomes.has(place) || outcomes.get(place) === 'import-depth') outcomes.set(place, code)
  }

  /** Follow the imports of one file, depth first. `stack` holds the real paths above it. */
  async function followImports({ real, text, scope }, stack) {
    const imports = parseImports(text)
    const cap = config['instructions.maxImports']
    if (imports.length > cap && !outcomes.has(real)) count('import-limit', imports.length - cap)
    outcomes.set(real, null)
    for (const { token, index } of imports.slice(0, cap)) {
      const place = `${real}\0${index}`
      if (stack.length > config['instructions.maxImportDepth']) {
        note(place, 'import-depth')
        continue
      }
      const target = await resolveImport(token, real, scope, gate)
      if (target.reject !== undefined) note(place, target.reject)
      else await addImport(target, { real, scope, place }, stack)
    }
  }

  async function addImport(target, { real: from, scope, place }, stack) {
    const real = target.realPath
    if (stack.includes(real)) {
      note(place, 'import-cycle')
      return
    }
    if (dshReals.has(real)) {
      note(place, null) // already listed in `skippedDsh`
      return
    }
    if (reached.has(real)) {
      note(place, 'import-duplicate')
      const known = reached.get(real)
      if (known === null || known.hops <= stack.length) return
      // Fewer hops than before: the depth limit may have cut its imports there.
      known.hops = stack.length
      await followImports(known, [...stack, real])
      return
    }
    note(place, null)
    reached.set(real, null)
    const text = await readCounted(real, target.scope)
    if (text === null) return
    deliver('import', `import via ${gate.relPath(from)}`, real, text)
    // An imported file keeps the reach of the file that was discovered first.
    const file = { real, text, scope, hops: stack.length }
    reached.set(real, file)
    await followImports(file, [...stack, real])
  }

  const userScope = { dirs: [], user: 'named' }
  if (config['instructions.loadUserClaudeMd']) {
    await addRootFile(join(gate.userReal, 'CLAUDE.md'), 'user-claude-md', 'user instructions', userScope)
  }
  // Before the project, which could otherwise use up the file count.
  await addRules('user', join(gate.userReal, 'rules'), userScope)
  await addAncestors()
  await addProjectChain()
  await addRules('project', join(projectRoot, '.claude', 'rules'), scopeIn(projectRoot))
  // Imports last: a file found by its own place keeps that place.
  for (const importer of importers) await followImports(importer, [importer.real])
  for (const code of outcomes.values()) if (code !== null) count(code)

  return ok({
    sections: assembleSections(collected, config['instructions.packBudgetBytes'], count),
    skippedDsh,
    warnings: [...counts].map(([code, total]) => ({ code, count: total })),
  })
}

// ---------------------------------------------------------------------------
// The instruction pack (sections 2 and 5 to 6)
// ---------------------------------------------------------------------------

/**
 * Open the project of a Session's header cwd. The directory was chosen at
 * import and may lie outside the configured roots, but the places that are never
 * a working directory are refused again, because a header can be forged.
 *
 * @param {{cwdLocal: string, config: Record<string, unknown>, home?: string}} input
 * @param {object} seam - the read seam.
 * @returns {Promise<{ok: true, value: {cwdLocal: string, projectRoot: string, floor: string, gate: object}}
 *   | {ok: false, code: string, message: string}>}
 */
export async function openProject({ cwdLocal, config, home = homedir() }, seam) {
  const places = await refusedPlaces({ home, userDir: config['instructions.userClaudeDir'], storeRoot: config['store.dir'] }, seam)
  const path = normalizePosix(cwdLocal)
  const checked = await checkCandidate({ how: 'user', path }, { places, roots: [], lexicalRoots: [] }, seam)
  if (checked.code !== undefined) return cwdFailure([{ code: checked.code, path }])
  const located = await locateProject(checked.real, allowedCwdRoots(config['roots.allowedCwd'], config['instructions.fallbackCwd']), seam)
  if (isErr(located)) return located
  const gate = await createGate({ config, ...located.value }, seam)
  return ok({ cwdLocal: checked.real, ...located.value, gate })
}

/**
 * Everything a continued Session needs from its project, as plain data. No file
 * problem fails the call; only a working directory that cannot be used does.
 *
 * @param {{cwdLocal: string, config: Record<string, unknown>, home?: string}} input
 *   `cwdLocal` is the cwd of the Session header; it is never mapped again.
 * @param {object} seam - the read seam.
 * @returns {Promise<{ok: true, value: {
 *   cwdLocal: string, projectRoot: string, sections: object[], skippedDsh: object[],
 *   permissions: {deny: object[], ask: object[], allowIgnored: number},
 *   ignored: {source: string, key: string, reason: string, count?: number}[],
 *   agents: object[], skills: object[], warnings: {code: string, count: number}[]}}
 *   | {ok: false, code: string, message: string}>}
 */
export async function loadPack({ cwdLocal, config, home }, seam) {
  const opened = await openProject({ cwdLocal, config, home }, seam)
  if (isErr(opened)) return opened
  const { gate, ...project } = opened.value
  const counts = new Map()
  const count = (code, by = 1) => counts.set(code, (counts.get(code) ?? 0) + by)

  const { value: instructions } = await loadSections({ ...project, config }, seam)
  const { value: settings } = await loadSettings(gate)
  for (const warning of [...instructions.warnings, ...settings.warnings]) count(warning.code, warning.count)
  const { agents, hooksIgnored } = config['agents.catalog'] ? await loadAgents(gate, count) : { agents: [], hooksIgnored: false }
  const skills = config['skills.expose'] === 'off' ? [] : await loadSkills(gate, count)
  const commands = await seam.candidate.stat(join(project.projectRoot, '.claude', 'commands'))
  if (!isErr(commands)) count('commands-not-supported')

  return ok({
    cwdLocal: project.cwdLocal,
    projectRoot: project.projectRoot,
    sections: instructions.sections,
    skippedDsh: instructions.skippedDsh,
    permissions: settings.permissions,
    // Without a count, so that it does not add to the hooks of the settings.
    ignored: hooksIgnored ? [...settings.ignored, { source: 'agents', key: 'hooks', reason: 'hooks-not-executed' }] : settings.ignored,
    agents,
    skills,
    warnings: [...counts].map(([code, total]) => ({ code, count: total })),
  })
}

/**
 * Load the pack of every member of a tree: once for each real directory, each
 * from its own project. A directory that fails does not stop the others.
 *
 * @param {string[]} cwds - header cwds; members may share one.
 * @param {Record<string, unknown>} config
 * @param {object} seam
 * @param {{signal?: AbortSignal, home?: string}} [options]
 * @returns {Promise<{ok: true, value: Map<string, object>} | {ok: false, code: string, message: string}>}
 *   the result of `loadPack` for each given cwd; members of one directory share it.
 */
export async function loadPackMany(cwds, config, seam, { signal, home } = {}) {
  const byReal = new Map()
  const results = new Map()
  for (const cwd of cwds) {
    if (signal?.aborted) return err('aborted', 'loading was cancelled')
    const real = await realOrSelf(cwd, seam)
    if (!byReal.has(real)) {
      byReal.set(real, byReal.size < config['links.maxNodes']
        ? await loadPack({ cwdLocal: cwd, config, home }, seam)
        : err('pack-limit', 'too many different working directories in one tree'))
    }
    results.set(cwd, byReal.get(real))
  }
  return ok(results)
}
