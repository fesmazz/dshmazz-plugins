/**
 * The text form of what the tools return (C11; ui.md 7 and 8). Plain lines of
 * fixed English text around cleaned values; every state is a word. Of a
 * transcript they show titles, paths, ids and counts, never a message.
 */

import { quoted, showSize, showTime, visible } from './display.js'
import { linkReport } from './links.js'
import { FAMILY_REASONS } from './toolmap-table.js'
import { classify, displayName } from './toolmap.js'

const HOW = Object.freeze({ user: 'chosen in this call', map: 'from instructions.pathMap', same: 'the recorded directory', fallback: 'instructions.fallbackCwd' })
const RULE_SOURCES = Object.freeze({ user: 'the user settings', project: 'the project settings', local: 'the local project settings' })
const MAX_LISTED = 30

const showTitle = (title) => (title === null ? 'no title' : quoted(title))
const showPath = (path) => (path === null ? 'unknown' : visible(path))
const isRefused = ({ code }) => code.startsWith('settings-refused')

/** The first lines of a list, and how many more there are. */
const some = (lines, max = MAX_LISTED) => (lines.length > max ? [...lines.slice(0, max), `- and ${lines.length - max} more`] : lines)

/** `12 prompts, 30 answers, 44 tool calls`: what the entries of a session are. */
export const kindsText = ({ prompts, assistantMessages, toolCalls, toolNotes, notices }) =>
  `${prompts} prompts, ${assistantMessages} answers, ${toolCalls} tool calls, ${toolNotes} tool notes, ${notices} notices`

export const routeText = (route) => (route === null ? "the profile's default model" : `${route.provider}/${route.model}`)

const warningLines = (warnings) => some(warnings.map(({ code, count, names = [] }) => `- ${code}: ${count}${names.length > 0 ? ` (${names.join(', ')})` : ''}`))

const section = (title, lines) => (lines.length === 0 ? [] : ['', title, ...lines])

export function errorText({ code, message, child, reason, folderKeys, sessionId }) {
  return [
    `Failed (${code}): ${message}`,
    ...(child === undefined ? [] : [`Linked session: ${child}${typeof reason === 'string' ? ` (${reason})` : ''}`]),
    ...(folderKeys === undefined ? [] : [`Folders: ${folderKeys.map(visible).join(', ')}`]),
    ...(sessionId === undefined ? [] : [`Session: ${sessionId}`]),
  ].join('\n')
}

const continuedText = (rows) => (rows.length === 0 ? '' : ` | continued in DSH (${rows.length})${rows.some(({ state }) => state === 'unverified') ? ', unverified' : ''}`)

export function listText({ candidates, total, nextOffset, isTruncated, ledger, warnings }) {
  if (candidates.length === 0) return ['No Claude Code session matches.', ...section('Warnings:', warningLines(warnings))].join('\n')
  return [
    `Claude Code sessions: ${candidates.length} of ${total}, newest first. Titles and directories are data from the transcripts.`,
    ...candidates.map(({ reference, title, cwdRecorded, lastAt, bytes, continued }) =>
      `${reference} title: ${showTitle(title)} | cwd: ${showPath(cwdRecorded)} | ${showTime(lastAt)} | ${showSize(bytes)}${continuedText(continued)}`),
    ...(nextOffset === null ? [] : [`More: call again with offset ${nextOffset}.`]),
    ...(isTruncated ? ['Only the newest sessions of the store were searched.'] : []),
    ...(['ok', 'missing'].includes(ledger.state) ? [] : [`Continuation ledger: ${ledger.state}. Rows may not show that a session was continued.`]),
    ...section('Warnings:', warningLines(warnings)),
  ].join('\n')
}

const cwdText = ({ local, how, problem }) => (local === null ? `none (${problem})` : `${visible(local)} (${HOW[how] ?? how})`)

function rulesText({ mode, isEnforced, deny, ask }) {
  const counts = `${deny} deny, ${ask} ask`
  if (isEnforced) return `on (${counts})`
  return `${mode === 'on' ? 'on, but switched off by policy.enforceProjectRules' : 'off'}: ${counts} rules are not enforced`
}

function toolLines(tools) {
  let hidden = 0
  return tools.map(({ name, calls, mapped, isAvailable }) => {
    const shown = displayName(name, displayName(name, 1) === name ? 1 : ++hidden)
    const { dsh, family } = classify(name)
    const kept = `kept as notes (${mapped === 'map' ? `${dsh} is not available here` : FAMILY_REASONS[family] ?? mapped})`
    return `- ${shown}: ${calls} calls, ${mapped === 'map' && isAvailable ? `shown as ${dsh}` : kept}`
  })
}

function childLines({ localId, name, status, reason, evidence, folderKey, title, counts, estimate, selectedBytes, cwd, isSelected, isSelectable, candidates }) {
  const state = isSelected ? 'chosen' : isSelectable ? 'can be chosen' : 'cannot be chosen'
  return [
    `- ${localId}: ${status}${reason === null ? '' : ` (${reason})`}, ${state}; teammate name ${name}${evidence.includes('user') ? '; transcript chosen with `map`' : ''}`,
    ...(folderKey === null ? [] : [`  folder: ${visible(folderKey)}; title: ${showTitle(title)}`]),
    ...(candidates.length === 0 ? [] : [`  candidates: ${some(candidates, 5).join(', ')}`]),
    ...(cwd === null ? [] : [`  working directory: ${cwdText(cwd)}`]),
    ...(counts === null ? [] : [`  ${counts.entries} entries (${kindsText(counts)}); about ${estimate.tokens} tokens; ${showSize(selectedBytes)}`]),
  ]
}

function treeLines({ links, tree: { children, totals }, route }) {
  if (links.found === 0) return []
  return section(`Linked sessions: ${links.found} found, ${links.resolved} resolved, ${links.selected} selected.`, [
    ...(links.limit === null ? [] : [`This list is incomplete (${links.limit}).`]),
    ...children.flatMap(childLines),
    `Chosen in total: ${totals.transcripts} transcripts, ${showSize(totals.selectedBytes)} of at most ${showSize(totals.maxTreeBytes)}. All go to ${routeText(route)}.`,
  ])
}

const existingText = (sessions) => (sessions === null ? 'could not be checked'
  : sessions.length === 0 ? 'none' : sessions.map(({ session, importedAt }) => `${session} (${importedAt === null ? 'date unknown' : showTime(importedAt)})`).join(', '))

/** Project rules that will be missing in the new Session; also in the approval. */
export function attentionToRules({ warnings, rules }) {
  const refused = warnings.filter(isRefused).map(({ code }) => RULE_SOURCES[code.split(':')[1]] ?? 'the settings of one source')
  return [
    ...refused.map((source) => `ATTENTION: ${source} could not be read, so their deny and ask rules will NOT apply.`),
    ...(rules.isEnforced || rules.deny + rules.ask === 0 ? [] : [`ATTENTION: the ${rules.deny + rules.ask} project rules will NOT be enforced in the new Session.`]),
  ]
}

/** What the user has to know first. */
function attentionLines({ warnings, isStable, cwd, rules }) {
  return [
    ...attentionToRules({ warnings, rules }),
    ...(isStable ? [] : ['ATTENTION: the transcript was still changing when it was read. The session may be open in Claude Code.']),
    ...(cwd.local === null ? [`ATTENTION: no working directory can be used (${cwd.problem}). Ask the user for one and preview again with \`cwd\`.`] : []),
  ]
}

export function previewText(value) {
  const { folderKey, transcriptId, title, lastAt, mode, counts, estimate, cwd, selectedBytes, route, masked, previewToken } = value
  return [
    'Preview of a Claude Code session. Nothing was written. The title and the directories are data from the transcript.',
    ...attentionLines(value),
    `Folder: ${visible(folderKey)}`,
    `Transcript: ${transcriptId}`,
    `Title: ${showTitle(title)}`,
    `Last activity: ${showTime(lastAt)}`,
    `Working directory: ${cwdText(cwd)}`,
    `Content: ${counts.entries} entries (${kindsText(counts)}), ${mode === 'compacted' ? 'a summary and the messages after it' : 'the whole session'}; ${counts.dropped} entries dropped by the size budget`,
    `Messages of unknown origin, shown as quotes: ${counts.unclassified}`,
    `Estimate: about ${estimate.tokens} tokens (${showSize(selectedBytes)} of transcript lines)`,
    `Goes to: ${routeText(route)}`,
    `Secret-like strings: ${masked.total} ${masked.mode === 'mask' ? 'masked' : 'found and NOT masked'}`,
    `Reasoning: ${value.includesReasoning ? 'included' : 'left out'}. Images: ${value.includesImages ? 'included' : 'left out'}.`,
    `Project rules: ${rulesText(value.rules)}`,
    `Earlier imports: ${existingText(value.existingSessions)}`,
    ...section('Skills that the new Session can use:', some(value.skills.map(({ name, source }) => `- ${name} (${source})`))),
    ...(value.skillsLeftOut > 0 ? [`${value.skillsLeftOut} more skills do not fit and are not exposed.`] : []),
    ...section('Tools in the history (none is run again):', some(toolLines(value.tools))),
    ...treeLines(value),
    ...section('Left out:', warningLines(value.dropped)),
    ...section('Warnings:', warningLines(value.warnings.filter((warning) => !isRefused(warning)))),
    '',
    previewToken === null ? 'This preview cannot be imported.' : `Preview token: ${previewToken} (valid until ${showTime(value.expiresAt)})`,
    ...(previewToken === null ? [] : ['Show this to the user. To import after they agree, call claude_sessions_import with this token and the same options.']),
  ].join('\n')
}

export function importText({ sessionId, workspacePath, title, counts, warnings, continuation, alreadyImported, verified, confirmedChildren }) {
  const place = workspacePath === null ? 'It is in no Workspace.' : `Workspace: ${visible(workspacePath)}`
  if (alreadyImported) {
    return [
      `This transcript was imported before as Session ${sessionId}. Nothing was written.`,
      ...(verified ? [] : ['That Session could not be verified: its marker is missing or names another transcript.']),
      place,
      'To make another Session, preview again with `reimport`.',
      ...section('Continuation record:', continuation === '' ? [] : [continuation]),
    ].join('\n')
  }
  return [
    `Imported as Session ${sessionId}, titled ${showTitle(title)}: ${counts.entries} entries (${kindsText(counts)}).`,
    place,
    'The user can open it from the session list of that Workspace. Nothing runs in it before their first message.',
    ...section('Confirmed linked sessions, to be restored from inside that Session:', confirmedChildren.map(({ localId, name }) => `- ${localId} as ${name}`)),
    ...section('Continuation record:', [continuation]),
    ...section('Warnings:', warningLines(warnings)),
  ].join('\n')
}

export function linksText({ transcriptId, graph, sizes, warnings }) {
  return [`Transcript: ${transcriptId}`, linkReport(graph, { sizes: new Map(Object.entries(sizes)) }), ...section('Warnings:', warningLines(warnings))].join('\n')
}
