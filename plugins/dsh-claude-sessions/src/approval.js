/**
 * The question to the user before an import, and its answer (C11; ui.md 7, architecture 7.2; threat model T-34,
 * T-57, AC-29, AC-50).
 *
 * The tool body asks DSH's approval service itself. A decision that another
 * plugin's `tools/pre-execute` listener made says nothing here, because an earlier
 * listener that allows a call also removes the question of a later one. Only
 * `allowed-once` proceeds. Everything else is a refusal: another outcome, a throw
 * (DSH throws outside a turn), a missing service and a missing agent.
 */

import { registerCodes } from './codes.js'
import { quotedPath, quotedTitle, showSize } from './display.js'
import { serviceOf } from './host.js'
import { err, ok } from './result.js'
import { attentionToChild, attentionToRules, kindsText, routeText } from './surface-text.js'

registerCodes('ui-approval', { 'approval-denied': 'error' })

const subject = ({ folderKey, title, counts, estimate }) =>
  `from folder ${quotedPath(folderKey)}, titled ${title === null ? 'nothing' : quotedTitle(title)} (${counts.entries} entries, ${kindsText(counts)}; about ${estimate.tokens} tokens)`

function earlierImports({ existingSessions }) {
  if (existingSessions === null) return ['It could not be checked whether this transcript was imported before.']
  return existingSessions.length > 0 ? ['It was imported before; this makes another Session.'] : []
}

/**
 * The question, made from the preview that the user saw. It names every
 * transcript of the list, so one answer covers exactly that list.
 *
 * The route and the warnings come first: what follows holds names of folders and
 * titles, and no such text may stand before them or look like them.
 * @param {object} preview - the value of the preview.
 * @param {{provider: string, model: string}|null} route - read at the time of the call.
 */
export function approvalText(preview, route) {
  const { cwd, tree: { children, totals } } = preview
  const chosen = children.filter(({ isSelected }) => isSelected)
  const target = routeText(route)
  return [
    `The text will be sent to ${target}.`,
    ...attentionToRules(preview),
    ...earlierImports(preview),
    `Import Claude Code session ${subject(preview)} into ${quotedPath(cwd.local)}.`,
    ...(chosen.length === 0 ? [] : [
      `Linked sessions that can then be restored without another question: ${chosen.length}`,
      ...chosen.map((child) => `- ${child.name}: ${subject(child)} in ${quotedPath(child.cwd.local)}`),
      `Total: ${totals.transcripts} transcripts, ${showSize(totals.selectedBytes)} of at most ${showSize(totals.maxTreeBytes)}. All of their text will be sent to ${target}.`,
    ]),
  ].join('\n')
}

/**
 * The question before a linked session is restored that was not confirmed at the
 * import. It names that one session only.
 * @param {object} child - its row in the preview.
 * @param {{provider: string, model: string}|null} route - of the Session that asks.
 * @param {boolean} isEnforced - whether project rules apply in it.
 */
export function restoreApprovalText(child, route, isEnforced) {
  return [
    `The text will be sent to ${route === null ? 'the model of this Session' : routeText(route)}.`,
    ...attentionToChild(child, isEnforced),
    'This linked session was not in the list that was confirmed at the import.',
    `Restore it as the teammate ${child.name}: ${subject(child)} in ${quotedPath(child.cwd.local)}, ${showSize(child.selectedBytes)}.`,
  ].join('\n')
}

/**
 * Ask the user. The call waits until the question is answered or withdrawn.
 * @param {object} ctx
 * @param {{agent: object, toolName: string, callId?: string, text: string, signal?: AbortSignal}} question
 * @returns {Promise<object>} `ok(true)` only for `allowed-once`, else `approval-denied`.
 */
export async function askApproval(ctx, { agent, toolName, callId, text, signal }) {
  let outcome
  try {
    outcome = await serviceOf(ctx, 'approval').request({ agent, toolName, callId, reason: text, displayReason: { en: text }, signal })
  } catch {
    // No service, no turn or no way to log the answer: nobody has agreed.
  }
  return outcome === 'allowed-once' ? ok(true) : err('approval-denied', 'The import was not approved, so nothing was written. Do not ask again unless the user wants it.')
}
