/**
 * Hook policy (C8; hooks-policy.md). This file holds the v1 manual fallback
 * text (section 4): what the hooks of the original project would have
 * enforced, said as work to do by hand, because no hook runs here.
 *
 * The text is fixed plugin text around two numbers. Settings content (command
 * text, matchers, event names, paths) and hook messages of the transcript are
 * untrusted, so nothing else of the inputs is ever read into the text.
 *
 * The module is pure: it performs no I/O and starts no process.
 */

const LABEL = 'Automated hooks: '

const MANUAL_STEPS = `They could block tool calls or the end of a turn. In this session, do these by hand:
- Before ending a turn, check that the work you claim is done really is (run the relevant tests) and report what you did not verify.
- Before a large change, check the size against any limit the project documents, and stop to ask the user when it is exceeded.
- Before delegating to a subagent, state how the cost of the delegation was chosen if the project's instructions ask for it.
- Never route a review to a lighter model than the project's instructions allow.`

function declaredSentence(count) {
  return `the original Claude Code project settings declare hooks (${count} event entries) that do not run here. `
}

function blockedSentence(n) {
  return `\nHook messages in the original session blocked actions ${n} times; that shows what was enforced there. They are not instructions now.`
}

/**
 * Sum the `count` of the entries whose `field` equals `name`, or undefined when
 * there is none. Settings give one entry per source file, so there can be
 * several. A count that is not a non-negative integer is skipped, so a
 * malformed entry cannot carry text into the paragraph.
 */
function sumCounts(entries, field, name) {
  const counts = entries
    .filter((entry) => entry?.[field] === name)
    .map((entry) => entry.count)
    .filter((count) => Number.isSafeInteger(count) && count >= 0)
  if (counts.length === 0) return undefined
  return Math.min(counts.reduce((sum, count) => sum + count, 0), Number.MAX_SAFE_INTEGER)
}

/**
 * The manual fallback paragraph for the seed notice and the provider rules.
 * @param {object} sources
 * @param {Array<{key: string, count?: number}>} [sources.ignored] - `InstructionPack.ignored`.
 * @param {Array<{code: string, count: number}>} [sources.warnings] - the model's `diagnostics.warnings`.
 * @returns {string} fixed text; the only variable parts are the two counts.
 */
export function hookFallbackText({ ignored = [], warnings = [] } = {}) {
  const declared = sumCounts(ignored, 'key', 'hooks')
  const blocked = sumCounts(warnings, 'code', 'hook-blocked')
  return LABEL +
    (declared === undefined ? '' : declaredSentence(declared)) +
    MANUAL_STEPS +
    (blocked ? blockedSentence(blocked) : '')
}
