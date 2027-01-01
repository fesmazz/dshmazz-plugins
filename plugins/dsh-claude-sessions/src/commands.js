/**
 * The slash command and the guide section (C11; ui.md 3, 4 and 7; threat model TB6,
 * TB7, T-34, T-63).
 *
 * The command is text in, text out: it reads one line, calls the same service as
 * the tools in the channel `command` and returns what the service found.
 *
 * DSH runs a command for everyone who calls `ctx.commands.execute`: its own UI, an
 * SDK client, or another plugin. The handler gets the agent and the text and learns
 * nothing about the caller. A typed `--yes` therefore proves no human. It only says
 * that the preview was seen; the service then asks through the approval service of
 * DSH, as it does for a tool, and nothing is written without `allowed-once`.
 */

import { registerCodes } from './codes.js'
import { COMMAND_TEXT, GUIDE, copyOf } from './copy.js'
import { showTime, visible } from './display.js'
import { serviceOf } from './host.js'
import { err, isErr } from './result.js'
import { errorText, importText, linksText, listText, previewText, restoreText } from './surface-text.js'
import { utf8ByteLength } from './text.js'

registerCodes('ui-command', { 'unknown-subcommand': 'error' })

export const MAX_INPUT_BYTES = 2048
const GUIDE_NAME = 'claude-sessions:guide'
/** After the sections of DSH's own tools and before those on paths and the web. */
const GUIDE_ORDER = 4000

const success = (...lines) => ({ kind: 'success', text: lines.join('\n') })

/** An error with its code and one line that says what to do, unless its message says that already. */
function failure(result) {
  // The way out differs between an import and a restore, so each message names its own.
  const copy = result.code === 'stale-preview' ? undefined : copyOf(result.code)
  return { kind: 'error', text: copy === undefined ? errorText(result) : `${errorText(result)}\n${copy.recovery}` }
}

// ---- grammar ----

/** The words each subcommand takes, its options and whether they have a value. */
const GRAMMAR = Object.freeze({
  list: { max: Infinity, options: { rebuild: false } },
  rebuild: {},
  preview: { min: 1, max: 1, options: { cwd: true } },
  import: { min: 1, max: 1, options: { cwd: true, reimport: false, rules: true, children: true, yes: false } },
  links: { max: 1 },
  'links reset': { max: 1 },
  restore: { max: Infinity, options: { yes: false } },
  refresh: {},
  'hooks reset': { min: 1, max: 1 },
  help: { max: Infinity },
})

const bad = (message) => err('bad-arguments', message)

/** Split on white space; a part in double quotes stays whole. Null when a quote is not closed or touches a word. */
function wordsOf(text) {
  const words = []
  const next = /\s*(?:"([^"]*)"|([^\s"]+))(?=\s|$)/gy
  let end = 0
  for (const match of text.matchAll(next)) {
    words.push({ text: match[1] ?? match[2], isQuoted: match[1] !== undefined })
    end = match.index + match[0].length
  }
  return text.slice(end).trim() === '' ? words : null
}

/**
 * Read one line.
 * @param {string} text - what stands after the command name.
 * @returns {object} `{subcommand, words, options}` or a typed failure.
 */
export function parseInput(text) {
  if (utf8ByteLength(text) > MAX_INPUT_BYTES) return bad('The input is longer than 2048 bytes.')
  const parts = wordsOf(text)
  if (parts === null) return bad('A double quote is not closed or stands inside a word.')
  const { text: first } = parts.shift() ?? { text: 'help' }
  const isReset = parts[0]?.text === 'reset' && Object.hasOwn(GRAMMAR, `${first} reset`)
  if (isReset) parts.shift()
  const subcommand = isReset ? `${first} reset` : first
  if (!Object.hasOwn(GRAMMAR, subcommand)) return err('unknown-subcommand', COMMAND_TEXT['command.unknown'])

  const { min = 0, max = 0, options: known = {} } = GRAMMAR[subcommand]
  const words = []
  const options = {}
  while (parts.length > 0) {
    const { text: word, isQuoted } = parts.shift()
    if (isQuoted || !word.startsWith('--')) {
      words.push(word)
      continue
    }
    const name = word.slice(2)
    if (!Object.hasOwn(known, name)) return bad(`\`${subcommand}\` has ${Object.keys(known).length === 0 ? 'no options' : `only the options --${Object.keys(known).join(', --')}`}.`)
    if (Object.hasOwn(options, name)) return bad(`--${name} is given twice.`)
    const value = known[name] ? parts.shift() : undefined
    if (known[name] && (value === undefined || (!value.isQuoted && value.text.startsWith('--')))) return bad(`--${name} needs a value.`)
    options[name] = known[name] ? value.text : true
  }
  if (words.length < min) return bad(`\`${subcommand}\` needs ${subcommand === 'hooks reset' ? 'the name of a gate: stopGate' : 'a reference, such as #2'}.`)
  if (words.length > max) return bad(`\`${subcommand}\` takes ${max === 0 ? 'nothing more' : 'one word'}. Put a path with spaces in double quotes.`)
  return { subcommand, words, options }
}

/** A row number may be typed without its sign. */
const referenceOf = (word) => (/^[0-9]{1,3}$/.test(word) ? `#${word}` : word)
const idsOf = (words) => words.flatMap((word) => word.split(',')).filter((id) => id !== '')

/** The arguments of a preview, without the keys that were not given. */
function argumentsOf([word], { cwd, rules, children, reimport }) {
  const args = { session: referenceOf(word), cwd, rules, reimport, children: children === undefined ? undefined : idsOf([children]) }
  return Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined))
}

/** What to type to confirm a preview with these arguments. */
function confirmHint(name, { session, cwd, reimport, rules, children }) {
  const line = [
    `/${name} import ${session}`,
    ...(cwd === undefined ? [] : [`--cwd "${cwd}"`]),
    ...(reimport ? ['--reimport'] : []),
    ...(rules === undefined ? [] : [`--rules ${rules}`]),
    ...(children === undefined ? [] : [`--children ${children.join(',')}`]),
    '--yes',
  ].join(' ')
  // A path with hidden characters is never printed raw, and written visibly it would be another path.
  return visible(line) === line ? COMMAND_TEXT['command.confirm-hint'](line) : COMMAND_TEXT['command.confirm-again']
}

// ---- the command ----

/**
 * The definition for `ctx.commands.register`.
 * @param {object} parts
 * @param {string} parts.name - the configured name of the command.
 * @param {object} parts.service - of `createService`.
 * @param {(agent: object) => Promise<object|undefined>} parts.refresh - `refreshContinuation` of deliver.js.
 * @param {(agent: object) => object} parts.resetStopGate - of `registerHooks`.
 * @param {(agent: object, name?: string) => object} parts.resetMessages - of `createMessageBound`.
 * @param {boolean} parts.isEnforcing - `policy.enforceProjectRules`.
 */
export function commandDefinition({ name, service, refresh, resetStopGate, resetMessages, isEnforcing }) {
  /** Call one method of the service and show its value. */
  async function show(method, request, render) {
    const result = await service[method](request)
    return isErr(result) ? failure(result) : success(render(result.value))
  }

  async function preview(request, lead = []) {
    const shown = await service.preview(request)
    if (isErr(shown)) return failure(shown)
    const { previewToken, expiresAt } = shown.value
    const next = previewToken === null ? [COMMAND_TEXT['command.no-cwd']]
      : [COMMAND_TEXT['command.valid-until'](showTime(expiresAt)), confirmHint(name, request.args)]
    return success(...lead, previewText(shown.value, next))
  }

  /** Import what the user saw. Without a current preview of it, it is shown and nothing else happens. */
  async function importSeen(request) {
    const found = await service.findPreview(request)
    if (isErr(found)) return failure(found)
    const { previewToken } = found.value
    if (previewToken === null) return preview(request, [COMMAND_TEXT['command.not-seen']])
    return show('import', { ...request, args: { ...request.args, previewToken }, toolName: 'claude_sessions_import' }, importText)
  }

  async function restore(request, words, isConfirmed) {
    const linkedIds = idsOf(words)
    const args = linkedIds.length === 0 ? {} : { linkedIds }
    const result = await service.restore({ ...request, args, isConfirmed, toolName: 'claude_sessions_restore_links' })
    if (isErr(result)) return failure(result)
    const { unconfirmed } = result.value
    if (unconfirmed === undefined) {
      const { children } = result.value
      const isNone = children.length > 0 && children.every(({ status }) => status.startsWith('failed'))
      return { kind: isNone ? 'error' : 'success', text: restoreText(result.value) }
    }
    return success(...(isConfirmed ? [COMMAND_TEXT['command.not-seen']] : []), unconfirmed.text, COMMAND_TEXT['command.confirm-restore'](`/${name} restore ${unconfirmed.localId} --yes`))
  }

  async function list(request, words, isRebuilt) {
    const rebuilt = isRebuilt ? await service.rebuild({ ...request, args: {} }) : undefined
    if (rebuilt !== undefined && isErr(rebuilt)) return failure(rebuilt)
    return show('list', { ...request, args: words.length === 0 ? {} : { query: words.join(' ') } }, (value) => [
      ...(rebuilt === undefined ? [] : [COMMAND_TEXT['rebuild.done'](rebuilt.value)]),
      listText({ ...value, nextOffset: null }),
      ...(value.nextOffset === null ? [] : [COMMAND_TEXT['command.more'](value.total - value.candidates.length)]),
    ].join('\n'))
  }

  async function refreshed({ agent }) {
    const entry = await refresh(agent)
    if (entry === undefined) return failure(err('not-continued', 'This Session continues no Claude Code session.'))
    if (entry.marker === undefined) return failure(err('marker-degraded', 'The record of the import in this Session cannot be read.'))
    if (entry.state !== 'marked') return failure(err('io-error', 'The project instructions could not be read. The rules that were known before still apply.'))
    const { rules: { deny, ask }, marker } = entry
    return success(COMMAND_TEXT['refresh.done']({ deny: deny.length, ask: ask.length, isEnforced: isEnforcing && marker.rules === 'on' }))
  }

  const showReset = (result, key) => (isErr(result) ? failure(result) : success(COMMAND_TEXT[key](result.value)))

  /** A name with no counted message is most often one that is not written right. */
  function resetNamed(agent, teammate) {
    const result = resetMessages(agent, teammate)
    if (teammate !== undefined && !isErr(result) && result.value.messages === 0) return failure(bad('No message to a linked session of this name was counted, so nothing was reset. Check the teammate name.'))
    return showReset(result, 'reset.messages')
  }

  const RUN = {
    help: () => success(COMMAND_TEXT['command.help'](name)),
    list: (request, { words, options }) => list(request, words, options.rebuild === true),
    rebuild: (request) => show('rebuild', { ...request, args: {} }, COMMAND_TEXT['rebuild.done']),
    preview: (request, { words, options }) => preview({ ...request, args: argumentsOf(words, options) }),
    import: (request, { words, options }) => (options.yes ? importSeen : preview)({ ...request, args: argumentsOf(words, options) }),
    links: (request, { words }) => show('links', { ...request, args: words.length === 0 ? {} : { session: referenceOf(words[0]) } }, linksText),
    restore: (request, { words, options }) => restore(request, words, options.yes === true),
    refresh: refreshed,
    'links reset': ({ agent }, { words }) => resetNamed(agent, words[0]),
    'hooks reset': ({ agent }, { words }) => (words[0] === 'stopGate' ? showReset(resetStopGate(agent), 'reset.gate') : failure(bad('The only gate with a counter is stopGate.'))),
  }

  async function handler({ agent, rawInput, signal }) {
    const input = parseInput(rawInput)
    if (isErr(input)) return input.code === 'unknown-subcommand' ? { kind: 'error', text: `${errorText(input)}\n${COMMAND_TEXT['command.help'](name)}` } : failure(input)
    try {
      return await RUN[input.subcommand]({ agent, channel: 'command', signal }, input)
    } catch {
      // DSH writes the message of an error to the log of the Session, and one that nobody expected can name a path.
      return failure(err('io-error', 'The command failed without a known cause.'))
    }
  }

  return { name, description: COMMAND_TEXT['command.description'], input: { hint: COMMAND_TEXT['command.hint'] }, handler }
}

// ---- the guide ----

/**
 * The section of the system prompt that says how the tools belong together. It is
 * empty for an agent that does not see every one of them.
 * @param {object} ctx
 * @param {object[]} definitions - the tools as they were registered.
 */
export function guideSection(ctx, definitions) {
  return {
    name: GUIDE_NAME,
    order: GUIDE_ORDER,
    interpolate: false,
    text(assemble) {
      try {
        const tools = serviceOf(ctx, 'tools')
        const scope = assemble?.scope ?? assemble?.agent
        return definitions.every((definition) => tools.get(definition.name, scope) === definition) ? GUIDE : ''
      } catch {
        return ''
      }
    },
  }
}
