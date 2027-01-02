/**
 * The tool-map data (tool-mapping 3.2 to 3.4, 3.7, 3.8): one row per Claude
 * Code tool, the MCP families, a compact copy of the DSH tool schemas and the
 * English texts shown to the model. `toolmap.js` interprets it.
 *
 * Nothing here runs a tool. A row only says how a call that already happened is
 * shown in the imported history. The alias lists stay `Verify` (TM-V1, TM-V5,
 * TM-V6) until the key census has run on real transcripts.
 *
 * The codes are registered here, not in `toolmap.js`, because that module may
 * import only `fence.js` and this table. The caller counts them: a note of
 * family `unmappable-arguments` is one `toolmap-args-invalid`, and a call whose
 * `coerced` holds `status-unknown` is one `toolmap-status-coerced`.
 */

import { registerCodes } from './codes.js'

registerCodes('toolmap', {
  'toolmap-args-invalid': 'warning',
  'toolmap-status-coerced': 'warning',
})

/** Freeze a data tree so that no caller can change the table. */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !(value instanceof RegExp) && !Object.isFrozen(value)) {
    Object.freeze(value)
    Object.values(value).forEach(deepFreeze)
  }
  return value
}

const string = { type: 'string' }
const number = { type: 'number' }
const boolean = { type: 'boolean' }

/**
 * The DSH parameters a row can produce, per target tool. This is a derived
 * copy: `test/toolmap-schema.test.js` compares it with the schema fixture. Keys
 * that no row produces (the sandbox escalation fields, for example) are left out.
 */
export const DSH_SCHEMAS = deepFreeze({
  bash: {
    required: ['description', 'command'],
    properties: { description: string, command: string, timeoutMs: number, workdir: string, run_in_background: boolean },
  },
  read: { required: ['file_path'], properties: { file_path: string, offset: number, limit: number } },
  write: { required: ['file_path', 'content'], properties: { file_path: string, content: string } },
  edit: {
    required: ['file_path', 'old_string', 'new_string'],
    properties: { file_path: string, old_string: string, new_string: string, replace_all: boolean },
  },
  grep: { required: ['pattern'], properties: { pattern: string, path: string, include: string } },
  glob: { required: ['pattern'], properties: { pattern: string, path: string } },
  web_fetch: { required: ['url'], properties: { url: string } },
  web_search: { required: ['queries'], properties: { queries: { type: 'array', items: string } } },
  skill: { required: ['name'], properties: { name: string } },
  ask_user_question: {
    required: ['questions'],
    properties: {
      questions: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id', 'question'],
          properties: {
            id: string,
            question: string,
            header: string,
            options: {
              type: 'array',
              items: { type: 'object', required: ['label'], properties: { label: string, description: string } },
            },
            multi_select: boolean,
          },
        },
      },
    },
  },
  todo_write: {
    required: ['todos'],
    properties: {
      todos: {
        type: 'array',
        items: {
          type: 'object',
          required: ['content', 'status'],
          properties: { content: string, status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] } },
        },
      },
    },
  },
  subagent: {
    required: ['description', 'prompt'],
    properties: { description: string, prompt: string, cwd: string, name: string },
  },
  send_message: { required: ['agent', 'message'], properties: { agent: string, message: string } },
  job_kill: { required: ['job_id'], properties: { job_id: string } },
  job_output: { required: ['job_id'], properties: { job_id: string, wait: boolean } },
  // This plugin's own read-only tools (ui.md 3), not DSH built-ins.
  claude_sessions_links: { required: [], properties: {} },
  claude_sessions_links_read: {
    required: [],
    properties: { linkedId: string, before: string, limit: number, query: string },
  },
})

/**
 * Another plugin of this repository, which can do part of what the old artifact and
 * browser tools did. It is never needed. `host.js` looks for it at run time and puts this
 * name, which is no tool name, beside the tools that the agent sees.
 */
export const ARTIFACTS_PLUGIN = '@fesmazz/dsh-artifacts'

/** Targets that this plugin registers itself, so DSH does not list them. */
export const PLUGIN_TOOLS = Object.freeze(['claude_sessions_links', 'claude_sessions_links_read'])

/** Status words of the Claude plan and todo tools, by DSH status (3.5; TM-V2). */
export const STATUS_WORDS = new Map([
  ...['pending', 'todo', 'not_started'].map((word) => [word, 'pending']),
  ...['in_progress', 'active', 'doing', 'started'].map((word) => [word, 'in_progress']),
  ...['completed', 'done', 'complete', 'finished'].map((word) => [word, 'completed']),
])

const FILE_PATH = { to: 'file_path', from: ['file_path', 'path', 'filePath'] }
const JOB_ID = { to: 'job_id', from: ['task_id', 'shell_id', 'bash_id', 'id'] }

/**
 * Row fields. `args` lists the DSH parameters with their Claude alias keys, in
 * order; `orElse` is a constant used when no alias is present; `needed` makes an
 * optional DSH parameter required for this row. `build` names a special builder
 * of `toolmap.js`. `detail` is the line of the "exists under another name" list
 * and `note`, for a result that differs, the line of `toolNotes`. `hintTools`
 * are the DSH tools that `hint` names; the hint is given only when all exist.
 * `pluginFamily` is the family whose reason is given while `ARTIFACTS_PLUGIN` is there.
 */
const map = (dsh, family, detail, rest) => ({ disposition: 'map', dsh, family, hint: null, hintTools: [], detail, note: null, build: null, args: [], ...rest })
const other = (disposition, family, hint = null, { dsh = null, hintTools = [], pluginFamily = family } = {}) => ({ disposition, dsh, family, hint, hintTools, pluginFamily })

const SUBAGENT_NOTE = '`subagent` returns at once; the child\'s answer arrives later as a notice. There is no `subagent_type` and no model alias.'
const JOB_NOTE = 'Job ids in the imported history belong to the old session and do not exist here.'
const MESSAGE_NOTE = '`send_message` delivers asynchronously; the answer arrives later as a notice.'
const LINKS_NOTE = 'Results of the linked-session tools in the imported history come from the desktop app; the tools here read transcripts.'

const AGENT = map('subagent', 'subagent', 'no `subagent_type` or model alias; the answer arrives later', {
  build: 'subagent',
  args: [
    { to: 'description', from: ['description'] },
    { to: 'prompt', from: ['prompt'] },
    { to: 'cwd', from: ['cwd'] },
    { to: 'name', from: ['name'] },
  ],
  note: SUBAGENT_NOTE,
})
const START_SESSION = map('subagent', 'linked-session', 'starts a subagent, not a desktop session', {
  build: 'subagent',
  args: [
    { to: 'description', from: ['title', 'name', 'description'] },
    { to: 'prompt', from: ['prompt', 'message', 'task', 'instructions'] },
    { to: 'cwd', from: ['cwd'] },
  ],
  note: SUBAGENT_NOTE,
})
const SEND_MESSAGE = map('send_message', 'linked-session', 'takes the teammate name in `agent`, not a session id', { build: 'message', note: MESSAGE_NOTE })
const JOB_KILL = map('job_kill', 'jobs', 'takes `job_id`', { args: [JOB_ID], note: JOB_NOTE })
const JOB_OUTPUT = map('job_output', 'jobs', 'takes `job_id` and `wait`', { args: [JOB_ID, { to: 'wait', from: ['block', 'wait'] }], note: JOB_NOTE })
const LINKS = map('claude_sessions_links', 'linked-session', 'lists the linked sessions found in transcripts', { note: LINKS_NOTE })
const SCHEDULE = other('note', 'schedule', '`schedule_create`', { hintTools: ['schedule_create'] })

/** Exact Claude tool names (3.2, and the exact `ccd` names of 3.4). */
const ROWS = new Map(Object.entries({
  Bash: map('bash', 'shell', 'the time limit is `timeoutMs` and `description` is required', {
    args: [
      { to: 'command', from: ['command', 'cmd'] },
      { to: 'description', from: ['description'], orElse: 'Command from the imported history' },
      { to: 'timeoutMs', from: ['timeout_ms', 'timeout'] },
      { to: 'workdir', from: ['workdir', 'cwd'] },
      { to: 'run_in_background', from: ['run_in_background'] },
    ],
  }),
  Read: map('read', 'files', 'no `pages` argument', {
    args: [FILE_PATH, { to: 'offset', from: ['offset'] }, { to: 'limit', from: ['limit'] }],
  }),
  Write: map('write', 'files', 'same arguments', {
    args: [FILE_PATH, { to: 'content', from: ['content', 'file_text', 'file_content', 'text'] }],
  }),
  Edit: map('edit', 'files', 'same arguments', {
    args: [
      FILE_PATH,
      { to: 'old_string', from: ['old_string', 'old_text', 'oldString'] },
      { to: 'new_string', from: ['new_string', 'new_text', 'newString'] },
      { to: 'replace_all', from: ['replace_all', 'replaceAll'] },
    ],
  }),
  MultiEdit: other('note', 'file-edit', 'one `edit` call per change', { dsh: 'edit', hintTools: ['edit'] }),
  NotebookEdit: other('note', 'notebook-edit'),
  Grep: map('grep', 'search', 'the file filter is `include`; there are no output modes', {
    args: [{ to: 'pattern', from: ['pattern', 'query'] }, { to: 'path', from: ['path'] }, { to: 'include', from: ['glob', 'include'] }],
    note: '`grep` returns matching lines; a result in the imported history may be a list of files.',
  }),
  Glob: map('glob', 'search', 'same arguments', { args: [{ to: 'pattern', from: ['pattern'] }, { to: 'path', from: ['path'] }] }),
  WebFetch: map('web_fetch', 'web', 'takes only `url`', {
    args: [{ to: 'url', from: ['url'] }],
    note: '`web_fetch` returns the page itself; it takes no extraction prompt.',
  }),
  WebSearch: map('web_search', 'web', 'takes a list in `queries`; there are no domain filters', {
    args: [{ to: 'queries', from: ['query', 'queries'] }],
    note: '`web_search` takes several queries and merges their results.',
  }),
  Skill: map('skill', 'skill', 'takes only the skill `name`', {
    args: [{ to: 'name', from: ['skill', 'name'] }],
    note: '`skill` loads the instructions of a skill; it takes no arguments for it.',
  }),
  AskUserQuestion: map('ask_user_question', 'question', 'each question needs an `id`; the flag is `multi_select`', { build: 'questions' }),
  TodoWrite: map('todo_write', 'plan', 'no `activeForm`', { build: 'todos', list: 'todos', itemText: ['content'] }),
  mcp__ccd_turn__update_plan: map('todo_write', 'plan', 'every call replaces the whole list', {
    build: 'todos',
    list: 'items',
    itemText: ['content', 'text', 'title'],
    note: '`todo_write` replaces the whole list on every call.',
  }),
  Agent: AGENT,
  Task: AGENT,
  TaskStop: JOB_KILL,
  KillShell: JOB_KILL,
  BashOutput: JOB_OUTPUT,
  TaskOutput: JOB_OUTPUT,
  ScheduleWakeup: SCHEDULE,
  CronCreate: SCHEDULE,
  ToolSearch: other('unsupported', 'tool-search'),
  Monitor: other('unsupported', 'monitor', 'Use `bash` with `run_in_background`, then `job_output` with `wait`.', { hintTools: ['bash', 'job_output'] }),
  PushNotification: other('unsupported', 'push-notification'),
  SendMessage: SEND_MESSAGE,
  mcp__ccd_session_mgmt__send_message: SEND_MESSAGE,
  SubagentHandback: other('note', 'subagent-report'),
  mcp__ccd_turn__wrap_up: other('note', 'end-of-turn'),
  mcp__ccd_session__start_session: START_SESSION,
  mcp__ccd_session__hand_off_to_session: START_SESSION,
  mcp__ccd_session__spawn_task: other('note', 'linked-session', 'Linked sessions are restored as teammates; see the linked-session lines, if any.'),
  mcp__ccd_session__mark_chapter: other('note', 'chapter'),
  mcp__ccd_session_mgmt__list_sessions: LINKS,
  mcp__ccd_session_mgmt__get_session: LINKS,
  mcp__ccd_session_mgmt__list_events: map('claude_sessions_links_read', 'linked-session', 'reads the transcript of a confirmed linked session', {
    args: [
      { to: 'linkedId', from: ['session_id', 'sessionId', 'id'], needed: true },
      { to: 'before', from: ['before_uuid', 'before'] },
      { to: 'limit', from: ['limit'] },
    ],
    note: LINKS_NOTE,
  }),
  mcp__ccd_session_mgmt__search_session_transcripts: map('claude_sessions_links_read', 'linked-session', 'searches confirmed linked sessions with `query`', {
    args: [{ to: 'query', from: ['query', 'q'], needed: true }, { to: 'linkedId', from: ['session_id'] }],
    note: LINKS_NOTE,
  }),
  mcp__ccd_session_mgmt__archive_session: other('unsupported', 'desktop-host'),
  mcp__ccd_session_mgmt__stop_session: other('unsupported', 'desktop-host'),
  mcp__ccd_session_mgmt__set_session_model: other('unsupported', 'desktop-host'),
  mcp__ccd_session_mgmt__get_usage: other('unsupported', 'desktop-host'),
}))
for (const row of ROWS.values()) deepFreeze(row)

/** DSH-native names seen in transcripts of other harnesses (3.1 rule 2). */
const NATIVE_NAMES = new Map([['bash', 'Bash'], ['read', 'Read'], ['write', 'Write'], ['edit', 'Edit'], ['grep', 'Grep'], ['glob', 'Glob']])

/** MCP families after the exact names, first match wins (3.4). */
const MCP_FAMILIES = deepFreeze([
  { tokens: ['artifact', 'artifacts'], row: other('unsupported', 'artifacts', null, { pluginFamily: 'artifacts-plugin' }) },
  { tokens: ['browser', 'chrome', 'computer'], row: other('unsupported', 'browser-or-computer-use', null, { pluginFamily: 'browser-plugin' }) },
  { tokens: ['ios', 'simulator'], row: other('unsupported', 'ios-simulator') },
  { pattern: /^mcp__[0-9a-f]{8}-[0-9a-f-]{27}__/, row: other('unsupported', 'connector') },
  { tokens: ['terminal'], row: other('note', 'terminal', 'Use `terminal_open`, `terminal_send`, `terminal_read`.', { hintTools: ['terminal_open', 'terminal_send', 'terminal_read'] }) },
  { pattern: /^mcp__/, row: other('unsupported', 'other-mcp', 'If an MCP server of this name is configured in DSH, use the tool names the current tool list shows.') },
])

const UNKNOWN = deepFreeze(other('unknown', 'unknown'))

/**
 * The words of a tool name (3.1). `iOS` at the start of a word is one word, as
 * the spec requires, although the camel-case rule alone would give `i` and `os`.
 */
function tokensOf(name) {
  return new Set(name
    .replace(/(^|[^A-Za-z0-9])iOS/g, '$1ios_')
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/))
}

function mcpRow(name) {
  const tokens = tokensOf(name)
  return MCP_FAMILIES.find((family) => (family.pattern ? family.pattern.test(name) : family.tokens.some((word) => tokens.has(word)))).row
}

/**
 * Find the row of a tool name in the order of 3.1. Total: every string has a row.
 * @param {string} name - the raw name from the transcript.
 * @returns {{row: object, drift: boolean}} `drift` marks a DSH-native name.
 */
export function findRow(name) {
  if (ROWS.has(name)) return { row: ROWS.get(name), drift: false }
  if (NATIVE_NAMES.has(name)) return { row: ROWS.get(NATIVE_NAMES.get(name)), drift: true }
  return { row: name.startsWith('mcp__') ? mcpRow(name) : UNKNOWN, drift: false }
}

/** Every exact row, for the table and schema tests. */
export function listRows() {
  return [...ROWS].map(([name, row]) => ({ name, row }))
}

/** Every DSH tool that a mapped call, a note or a list can name. A caller that
 * passes `available` checks each of these. */
export const NAMED_TOOLS = Object.freeze([...new Set(
  [...ROWS.values(), ...MCP_FAMILIES.map(({ row }) => row)].flatMap((row) => [...(row.dsh === null ? [] : [row.dsh]), ...row.hintTools]),
)])

/** Why a tool is in the "do not call" list, by family (6). */
export const FAMILY_REASONS = Object.freeze({
  unknown: 'not a tool of this session',
  'file-edit': 'several edits in one call are not supported',
  'notebook-edit': 'there is no notebook editor',
  schedule: 'schedules use another tool and another format',
  'tool-search': 'all tools are already listed',
  monitor: 'there is no monitor',
  'push-notification': 'there are no push notifications',
  'subagent-report': 'a subagent reports by ending its turn',
  'end-of-turn': 'a turn ends with a normal answer',
  'linked-session': 'desktop sessions are not reachable from here',
  chapter: 'there are no chapter markers',
  'desktop-host': 'it controls the desktop app, which is not here',
  artifacts: 'there is no artifact store',
  'browser-or-computer-use': 'there is no browser or computer control',
  'artifacts-plugin': `the old artifacts are not here; the plugin Artifacts (${ARTIFACTS_PLUGIN}) makes new ones with the tool \`artifact\``,
  'browser-plugin': `there is no browser or computer control in this session; the plugin Artifacts (${ARTIFACTS_PLUGIN}) tests web apps with a browser, in a DSH profile of its own that the user starts`,
  'ios-simulator': 'there is no iOS simulator',
  connector: 'the connector belongs to the original app',
  terminal: 'terminals use other tools',
  'other-mcp': 'the MCP server belongs to the original app',
})

/** Fixed lines of the model-facing tool lists (6). */
export const LIST_TEXT = Object.freeze({
  missingHeader: 'Tools that appear in the imported history but do not exist in this session (do not call them):',
  renamedHeader: 'Tools that exist here under another name or with other arguments:',
  missing: (name, calls, reason, hint) => `- ${name} (${calls} calls): ${reason}.${hint === null ? '' : ` ${hint.replace(/\.$/, '')}.`}`,
  disabled: (dsh) => `the DSH tool ${dsh} is not enabled here`,
  renamed: (name, dsh, detail) => `- ${name} -> ${dsh}: ${detail}`,
  more: (count) => `and ${count} more`,
})

const EARLIER = (name, family) => `The earlier assistant called Claude Code tool ${name} (${family}).`

/** The assistant-side and result-side history texts (3.7). Arguments that hold
 * transcript text arrive already fenced. */
export const NOTE_TEXT = Object.freeze({
  missing: (name, family, input) => `[Imported history, not executed] ${EARLIER(name, family)} It does not exist in this session. Input (data, shortened): ${input}`,
  alternative: (name, family, hint, input) => `[Imported history, not executed] ${EARLIER(name, family)} A DSH alternative: ${hint}. Input (data, shortened): ${input}`,
  noTeammate: (name, family, input) => `[Imported history, not executed] ${EARLIER(name, family)} There is no restored teammate for that id. Input (data, shortened): ${input}`,
  disabled: (name, family, dsh, input) => `[Imported history, not executed] ${EARLIER(name, family)} The DSH tool ${dsh} is not enabled here. Input (data, shortened): ${input}`,
  unmappable: (dsh, input) => `[Imported history, not executed] A call to ${dsh} had arguments that cannot be shown here. Input (data, shortened): ${input}`,
  planPointer: (name, family) => `[Imported history, not executed] ${EARLIER(name, family)} The plan pointer moved.`,
  wrapUp: (recap, ask) => `[Imported history] End-of-turn message from the earlier assistant: ${recap}${ask === null ? '' : ` Question to the user: ${ask}`}`,
  handback: (report) => `[Imported history] The earlier subagent handed back: ${report}`,
  chapter: (title) => `[Imported history] Chapter marker: ${title}`,
  result: (result) => `[Imported history] Result of that call (data, shortened): ${result}`,
})
