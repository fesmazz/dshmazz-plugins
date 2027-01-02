/**
 * Shapes of the plugin: artifact, version, image, page error and test report
 * (store-and-tool.md, section 2). Pure checks; what they get is untrusted.
 */

/** The format of `meta.json` that this version of the plugin writes. */
export const FORMAT = 1
export const KINDS = Object.freeze(['page', 'report'])
export const IMAGE_TYPES = Object.freeze(['png', 'jpeg', 'webp', 'gif'])

const MAX_TITLE = 120
/** The highest number of versions that a setting allows. */
export const MAX_VERSIONS = 200
export const MAX_IMAGES = 20
const MAX_LIBRARIES = 50

const ID_RE = /^[a-z2-7]{16}$/
const IMAGE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/
const LIBRARY_NAME_RE = /^[A-Za-z0-9@][A-Za-z0-9@/._-]{0,99}$/
const LIBRARY_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9.+-]{0,49}$/
const SHA256_RE = /^[0-9a-f]{64}$/
const ISO_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/
/** Control characters, line and paragraph separators, and the characters that set a writing direction. */
const HIDDEN_RE = /[\p{Cc}\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isCount = (value) => Number.isSafeInteger(value) && value >= 0
const isListOf = (value, isItem, max) => Array.isArray(value) && value.length <= max && value.every(isItem)
const areDistinct = (values) => new Set(values).size === values.length

/** True when `value` has all of `keys`, perhaps some of `optional`, and nothing else. */
function hasShape(value, keys, optional = []) {
  return isObject(value) && keys.every((key) => Object.hasOwn(value, key))
    && Object.keys(value).every((key) => keys.includes(key) || optional.includes(key))
}

/** A short form of a foreign text for a message: hidden characters become `?`. */
export function visible(text, max) {
  const characters = [...String(text).slice(0, max * 2 + 2)]
  const shown = characters.slice(0, max).map((character) => (HIDDEN_RE.test(character) || !character.isWellFormed() ? '?' : character)).join('')
  return characters.length > max ? `${shown}…` : shown
}

/** ST-2. A name that is no id never becomes part of a path. */
export function isArtifactId(value) {
  return typeof value === 'string' && ID_RE.test(value)
}

/**
 * A title as `meta.json` may hold it: one line of 1 to 120 characters. Titles that an
 * earlier version took stay readable, so a stricter rule belongs to `isNewTitle`.
 */
export function isTitle(value) {
  return typeof value === 'string' && value.isWellFormed() && value.length > 0 && value.length <= MAX_TITLE * 2
    && [...value].length <= MAX_TITLE && !HIDDEN_RE.test(value)
}

/** A title that comes in: no format character at all, because nobody sees them in a list. */
export function isNewTitle(value) {
  return isTitle(value) && !/\p{Cf}/u.test(value)
}

/** ST-17. What UTF-8 cannot keep, and a NUL character, are refused. */
export function isStorableText(value) {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0')
}

/** A folder as the Session header gives it. */
export function isWorkspace(value) {
  return typeof value === 'string' && value.length <= 4096 && value.startsWith('/') && isStorableText(value)
}

/** The id of a DSH Session; DSH makes it, so only its form is checked. */
export function isSessionId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && value.isWellFormed() && !HIDDEN_RE.test(value)
}

/** AS-1: the name of an image, which is also its file name. */
export function isImageName(value) {
  return typeof value === 'string' && IMAGE_NAME_RE.test(value)
}

/**
 * AS-4: what the first bytes of a file say it is, whatever its name.
 * @param {Uint8Array} data
 * @returns {string|undefined} one of `IMAGE_TYPES`.
 */
export function imageTypeOf(data) {
  const head = Buffer.from(data.subarray(0, 12)).toString('latin1')
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'png'
  if (head.startsWith('\xff\xd8\xff')) return 'jpeg'
  if (head.startsWith('RIFF') && head.slice(8) === 'WEBP') return 'webp'
  return /^GIF8[79]a/.test(head) ? 'gif' : undefined
}

/** The libraries of a version: names and versions, each name once. */
export function isLibraryList(value) {
  return isListOf(value, (library) => hasShape(library, ['name', 'version'])
    && typeof library.name === 'string' && LIBRARY_NAME_RE.test(library.name)
    && typeof library.version === 'string' && LIBRARY_VERSION_RE.test(library.version), MAX_LIBRARIES)
    && areDistinct(value.map(({ name }) => name))
}

const isHash = (value) => typeof value === 'string' && SHA256_RE.test(value)
const isTime = (value) => typeof value === 'string' && ISO_RE.test(value) && !Number.isNaN(Date.parse(value))

function isImage(value) {
  return hasShape(value, ['name', 'type', 'bytes', 'sha256']) && isImageName(value.name) && IMAGE_TYPES.includes(value.type)
    && isCount(value.bytes) && isHash(value.sha256)
}

/** Versions are never removed, so number `n` stands at place `n`. */
function isVersion(value, index) {
  return hasShape(value, ['n', 'bytes', 'sha256', 'createdAt', 'by', 'libraries', 'assets'], ['restoredFrom'])
    && value.n === index + 1 && isCount(value.bytes) && isHash(value.sha256) && isTime(value.createdAt)
    && (value.by === 'agent' || value.by === 'user') && isLibraryList(value.libraries)
    && isListOf(value.assets, isImage, MAX_IMAGES) && areDistinct(value.assets.map(({ name }) => name))
    && (!Object.hasOwn(value, 'restoredFrom') || (isCount(value.restoredFrom) && value.restoredFrom >= 1 && value.restoredFrom < value.n))
}

function isMeta(value, id) {
  return hasShape(value, ['format', 'id', 'title', 'kind', 'workspace', 'sessionId', 'createdAt', 'updatedAt', 'versions'])
    && value.format === FORMAT && value.id === id && isArtifactId(value.id) && isTitle(value.title) && KINDS.includes(value.kind)
    && isWorkspace(value.workspace) && isSessionId(value.sessionId) && isTime(value.createdAt) && isTime(value.updatedAt)
    && isListOf(value.versions, isVersion, MAX_VERSIONS) && value.versions.length > 0
}

/**
 * Read the text of a `meta.json`.
 * @param {string} text
 * @param {string} id - the name of its folder; another id inside makes it damaged.
 * @returns {{state: 'ok', meta: object}|{state: 'damaged'|'newer'}} `newer` for a
 *   higher format, whatever else the file holds (ST-20).
 */
export function parseMeta(text, id) {
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return { state: 'damaged' }
  }
  if (isObject(value) && Object.hasOwn(value, 'format') && Number.isSafeInteger(value.format) && value.format > FORMAT) return { state: 'newer' }
  return isMeta(value, id) ? { state: 'ok', meta: value } : { state: 'damaged' }
}

/** The text of a `meta.json`. It throws for a wrong shape, so that none is ever written. */
export function formatMeta(meta) {
  if (!isMeta(meta, meta?.id)) throw new TypeError('meta.json would have a wrong shape')
  return `${JSON.stringify(meta)}\n`
}

/** Page and images of one version together. */
export function versionBytes({ bytes, assets }) {
  return assets.reduce((sum, image) => sum + image.bytes, bytes)
}

/** The pages and images of all versions. The store adds the size of `meta.json` (ST-11). */
export function artifactBytes({ versions }) {
  return versions.reduce((sum, version) => sum + versionBytes(version), 0)
}

/** True when two versions hold the same page, images and libraries (ST-16). */
export function isSameContent(a, b) {
  const key = ({ bytes, sha256, libraries, assets }) => JSON.stringify([
    bytes, sha256, libraries.map(({ name, version }) => [name, version]),
    assets.map((image) => [image.name, image.type, image.bytes, image.sha256]).sort(([x], [y]) => (x < y ? -1 : 1)),
  ])
  return key(a) === key(b)
}

// ---- page errors and test reports ----

/** What a page can report (page-and-tab.md, ER-1). */
export const PAGE_ERROR_KINDS = Object.freeze(['error', 'rejection', 'console', 'blocked'])
/** Characters in one message of the page; the tab also cuts to as many bytes (ER-4). */
export const MAX_ERROR_LENGTH = 2048
const MAX_ERROR_BYTES = 2048
const MAX_ERROR_COUNT = 999

/** One entry of the tab's error list (ER-4). */
export function isPageError(value) {
  return hasShape(value, ['kind', 'text', 'count']) && PAGE_ERROR_KINDS.includes(value.kind)
    && typeof value.text === 'string' && value.text.length <= MAX_ERROR_LENGTH && new TextEncoder().encode(value.text).length <= MAX_ERROR_BYTES
    && Number.isSafeInteger(value.count) && value.count >= 1 && value.count <= MAX_ERROR_COUNT
}

export const STEP_RESULTS = Object.freeze(['pass', 'fail', 'not-run'])

/** BT-25: characters and entries of a test report. */
export const REPORT_LIMITS = Object.freeze({ target: 200, steps: 100, text: 500, evidence: 1000, consoleErrors: 50, consoleError: 500, model: 100 })

/** A text of 1 to `max` characters that can be stored and is not blank. */
const isReportText = (value, max) => isStorableText(value) && value.length <= max * 2 && [...value].length <= max && value.trim() !== ''

/**
 * What is wrong with the input of a test report (BT-25 to BT-27). Too long is refused, not cut.
 * @param {unknown} value - `title`, `target` and `steps`, perhaps `consoleErrors`, `pictures` and `model`.
 * @returns {{field: string, expected: string}|undefined} for the message `bad-input`.
 */
export function reportProblem(value) {
  const limits = REPORT_LIMITS
  const textRule = (max) => `a text of 1 to ${max} characters`
  const problem = (field, expected) => ({ field, expected })
  if (!hasShape(value, ['title', 'target', 'steps'], ['consoleErrors', 'pictures', 'model'])) return problem('the report', 'an object with title, target and steps, and perhaps consoleErrors, pictures and model')
  const { title, target, steps, consoleErrors = [], pictures = [], model } = value
  if (!isNewTitle(title)) return problem('title', 'one line of 1 to 120 characters without hidden ones')
  if (!isReportText(target, limits.target)) return problem('target', textRule(limits.target))
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > limits.steps) return problem('steps', `a list of 1 to ${limits.steps}`)
  for (const [index, step] of steps.entries()) {
    const field = `steps, number ${index + 1}`
    if (!hasShape(step, ['text', 'result'], ['evidence'])) return problem(field, '{text, result, evidence}, of which only evidence may be left out')
    if (!isReportText(step.text, limits.text)) return problem(`${field}, text`, textRule(limits.text))
    if (!STEP_RESULTS.includes(step.result)) return problem(`${field}, result`, `one of ${STEP_RESULTS.join(', ')}`)
    if (step.evidence !== undefined && !isReportText(step.evidence, limits.evidence)) return problem(`${field}, evidence`, textRule(limits.evidence))
    if (step.result === 'pass' && step.evidence === undefined) return problem(`${field}, evidence`, 'given for a step that passed: say what you saw')
  }
  if (!isListOf(consoleErrors, (text) => isReportText(text, limits.consoleError), limits.consoleErrors)) return problem('consoleErrors', `a list of at most ${limits.consoleErrors} texts of 1 to ${limits.consoleError} characters`)
  const isPicture = (picture) => hasShape(picture, ['name', 'path']) && isImageName(picture.name) && isStorableText(picture.path) && picture.path !== '' && picture.path.length <= 4096
  if (!isListOf(pictures, isPicture, MAX_IMAGES) || !areDistinct(pictures.map(({ name }) => name))) return problem('pictures', `a list of at most ${MAX_IMAGES} {name, path}, each name once, with 1 to 40 characters a-z, 0-9 and -, not - first`)
  if (model !== undefined && !isReportText(model, limits.model)) return problem('model', textRule(limits.model))
  return undefined
}

/** True for the input of a test report. */
export const isReport = (value) => reportProblem(value) === undefined
