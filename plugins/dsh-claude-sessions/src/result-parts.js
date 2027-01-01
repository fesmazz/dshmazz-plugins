/**
 * Convert the content of a Claude Code tool result to model blocks
 * (tool-mapping 4). The model keeps only `Text` and `Image`, so every other part
 * becomes a short text placeholder that says what was there and how large it was.
 *
 * The normalizer owns the call and passes in what it owns: the text cleaning and
 * redaction, the image limits with their running counters, and the warning
 * counter. Nothing in a part is trusted: types and names are shown only after a
 * charset check, and an image is kept only after `checkImage`.
 */

import { sanitizeType } from './format.js'
import { checkImage } from './image-check.js'
import { registerCodes } from './codes.js'
import { finish, partsOf } from './steps.js'
import { utf8ByteLength } from './text.js'
import { displayName } from './toolmap.js'

registerCodes('result-parts', { 'result-part-unknown': 'warning', 'result-parts-omitted': 'warning' })

const MEDIA_TYPE = /^[A-Za-z0-9][A-Za-z0-9.+-]{0,40}\/[A-Za-z0-9][A-Za-z0-9.+-]{0,80}$/

/** Parts beyond this many are counted in one line instead of converted. */
export const MAX_RESULT_PARTS = 200

/** The reason shown for each refusal of `checkImage`. */
const IMAGE_REASONS = Object.freeze({
  'image-type-refused': 'type',
  'image-type-mismatch': 'magic',
  'image-dims-refused': 'size',
  'image-dims-unknown': 'size',
  'image-cap': 'size',
})

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value) => ({ type: 'text', text: value })
const sourceOf = (part) => (isRecord(part.source) ? part.source : {})
const mediaTypeOf = (source) => (typeof source.media_type === 'string' && MEDIA_TYPE.test(source.media_type) ? source.media_type : 'unknown type')

/** The size of a part's data without decoding it. */
function dataBytes(source) {
  if (typeof source.data !== 'string') return 0
  if (source.type !== 'base64') return utf8ByteLength(source.data)
  const padding = source.data.endsWith('==') ? 2 : source.data.endsWith('=') ? 1 : 0
  return Math.floor((source.data.length - padding) * 3 / 4)
}

function convertImage(part, state) {
  const source = sourceOf(part)
  const omitted = (reason) => text(`[image omitted: ${mediaTypeOf(source)}, ${dataBytes(source)} bytes, ${reason}]`)
  if (!state.keepImages) return omitted('not-kept')
  // Only inline base64 can be checked; a link to an image is never followed.
  const bytesBase64 = source.type === 'base64' ? source.data : undefined
  const checked = checkImage({ mediaType: source.media_type, bytesBase64 }, state.imageLimits, state.imageState)
  if (!checked.ok) {
    state.warn(checked.code)
    return omitted(IMAGE_REASONS[checked.code])
  }
  state.imageState = checked.state
  return { type: 'image', mediaType: checked.value.mediaType, bytesBase64: checked.value.bytesBase64, omitted: false }
}

function convertReference(part, state) {
  const name = state.cleanName(part.tool_name)
  const shown = displayName(name, state.unsafeNames + 1)
  if (shown !== name) state.unsafeNames++
  return text(`[tool reference: ${shown}]`)
}

function convertPart(part, state) {
  switch (isRecord(part) ? part.type : undefined) {
    case 'text': return text(state.clean(typeof part.text === 'string' ? part.text : ''))
    case 'image': return convertImage(part, state)
    case 'tool_reference': return convertReference(part, state)
    case 'document': return text(`[document omitted: ${mediaTypeOf(sourceOf(part))}, ${dataBytes(sourceOf(part))} bytes]`)
    default:
      state.warn('result-part-unknown')
      return text(`[unsupported result part: ${state.cleanName(sanitizeType(part?.type)) ?? 'unknown'}]`)
  }
}

/**
 * Convert one recorded result content.
 *
 * @param {unknown} content - a string, an array of parts, or nothing.
 * @param {object} [opts]
 * @param {(text: string) => string} [opts.clean] - cleaning and redaction of text.
 * @param {(name: unknown) => string|null} [opts.cleanName] - the same for the name of a tool or a part.
 * @param {(code: string) => void} [opts.warn] - counts one warning code.
 * @param {boolean} [opts.keepImages] - `import.keepImages` (default false).
 * @param {object} [opts.imageLimits] - limits of `checkImage`.
 * @param {{kept: number, totalBytes: number}} [opts.imageState] - running image
 *   counters; not mutated.
 * @returns {{blocks: object[], imageState: object}} `Text` and `Image` blocks,
 *   never empty, and the counters after this result.
 */
export const convertResultContent = (content, opts) => finish(convertResultSteps(content, opts))

/** The same in steps, because the parts of one result can be as long as a line. */
export function* convertResultSteps(content, opts = {}) {
  const state = {
    clean: opts.clean ?? ((value) => value),
    cleanName: opts.cleanName ?? ((name) => name),
    warn: opts.warn ?? (() => {}),
    keepImages: opts.keepImages === true,
    imageLimits: opts.imageLimits,
    imageState: opts.imageState ?? { kept: 0, totalBytes: 0 },
    unsafeNames: 0,
  }
  if (content === null || content === undefined || content === '' || (Array.isArray(content) && content.length === 0)) {
    return { blocks: [text('(no output)')], imageState: state.imageState }
  }
  if (typeof content === 'string') return { blocks: [text(state.clean(content))], imageState: state.imageState }
  const parts = Array.isArray(content) ? content : [content]
  const blocks = []
  for (const part of parts.slice(0, MAX_RESULT_PARTS)) {
    blocks.push(convertPart(part, state))
    yield partsOf(isRecord(part) && typeof part.text === 'string' ? part.text : '')
  }
  if (parts.length > MAX_RESULT_PARTS) {
    state.warn('result-parts-omitted')
    blocks.push(text(`[${parts.length - MAX_RESULT_PARTS} more result parts omitted]`))
  }
  return { blocks, imageState: state.imageState }
}

/**
 * The last `Text` block of a result that the size budget cut: each long text
 * keeps its start and its end. It never prints a path.
 * @param {number} originalBytes - size of the uncut result.
 * @param {boolean} sidecarSkipped - true when the full output was in a file that
 *   the reader did not open.
 */
export function truncationBlock(originalBytes, sidecarSkipped) {
  const line = `[truncated: ${originalBytes} bytes in the original; the start and the end of each cut text are shown]`
  return text(sidecarSkipped ? `${line} The full output was kept in a file that is not available here.` : line)
}

/**
 * The last `Text` block of a result whose sidecar was longer than the read cap.
 * The reader reports only that there was more, so the cap is a lower bound.
 * @param {number} capBytes - the bytes that were read.
 */
export function sidecarCapBlock(capBytes) {
  return text(`[truncated: more than ${capBytes} bytes in the original; only its beginning was read]`)
}
