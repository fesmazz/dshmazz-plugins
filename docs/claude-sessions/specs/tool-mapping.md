# `toolmap.js` — map every Claude Code tool seen in a transcript to a DSH tool or an explained disposition

| | |
|---|---|
| Status | Approved |
| Layer | L3 policies (C4); the result-part rules in section 4 live in L2 `src/result-parts.js`, called by the normalizer (C5) |
| Licence | MIT |
| Work package | Unassigned until the wave plan exists (reader wave, in parallel with C3) |
| Depends on | `src/model.js` (architecture 6, the `ToolUse` and `tool_result` shapes), `src/fence.js` (C5). No `ctx`, no filesystem, no DSH import. |
| Standards | None. Claude Code tool schemas are undocumented for this purpose; every alias list below is `Verify` until the key census in 8.2 has run on real data. |

Source tags: **VF** verified facts record; **D-S**, **D-A** the DSH facts digests; **Arch** [architecture.md](../architecture.md). `Verify` marks an unconfirmed fact.
Decided on 2026-12-19: **Q5** (tools without an equivalent are disabled and explained, not stubbed); the alternatives stay cheap (section 7).

## 1. Purpose

A continued session shows the model its own earlier tool calls. The model imitates what it sees, so the history must name tools that exist in DSH, with arguments that
validate against the live DSH schema, and must say plainly which Claude Code tools do not exist here. This component decides, for each tool call and each tool result in
the active context:

- the **DSH tool name and arguments** to show (disposition `map`);
- or a **text note** that keeps the evidence without offering a tool (`note`: a DSH alternative exists; `unsupported`: none; `unknown`: name never seen before);
- how a **result** is shown, whatever its parts.

It deliberately does **not**: execute, replay or schedule anything (a call in a transcript is history only, never run); decide placement of events in the Session (session-import
does); read files; resolve linked sessions (linked-sessions does; it supplies `ctx.linked`); change DSH tool policy (hooks-policy does).

### 1.1 Invariants

1. **History only.** `toolmap.js` is a pure module: no `import`, no `ctx`, no timers. A static test fails if it imports anything but `./fence.js` and its own table.
2. **Never throws.** Any input (non-object arguments, cyclic-looking data cannot occur because input is parsed JSON, `__proto__` keys, 1 MB strings) returns a result.
3. **Mapped calls validate.** Every `map` result is checked against the built-in schema of the target DSH tool (section 3.3). A call that cannot be made valid becomes a `note`.
4. **Text from the transcript is data.** Any transcript string placed in a note goes through `fence()` (Arch 7.1) and a byte cap; names are restricted to a safe character set.
5. **Deterministic.** The same input gives the same output (golden tests).

## 2. Interfaces

All types are plain JSON-clean data. **The signatures below are the contract**: they replace the Arch 4.3 row (`mapCall(name, input) -> {name, arguments} or {note}`, `unavailable(tools) -> text`), which the architecture follows; the older shapes are not supported.

```text
mapCall(use: ToolUse, ctx: { tsMs: int|null, config: ToolMapConfig, linked: Map<string,string>|null }) -> CallMapping     // linked: local id -> teammate name for the children confirmed at import (linked-sessions 5.3); null when none
  CallMapping = { kind: "call", dsh: string, arguments: object, dropped: string[], coerced: string[], drift: boolean, resultShape: "same"|"differs" }
              | { kind: "note", disposition: "note"|"unsupported"|"unknown", family: string, text: string, hint: string|null }

mapResult(mapping: CallMapping, blocks: (Text|Image)[], isError: boolean, config) -> ResultMapping
  ResultMapping = { kind: "result", blocks, isError }                       // for kind "call": the recorded blocks, capped
                | { kind: "note-result", text: string }                      // for kind "note": one fenced text, placed by session-import

classify(name: string) -> { disposition, dsh: string|null, family: string, hint: string|null }   // table lookup only
unavailable(stats: ToolStat[], opts: { available: Set<string>|null, maxLines: int }) -> string       // the model-facing list (section 6)
toolNotes(stats: ToolStat[], opts?: { available: Set<string>|null }) -> string[]                       // "differs" lines for mapped tools that are available
dshToolFor(claudeTool: string) -> string | null                                                         // DSH tool name for a Claude tool name, or null; pure table lookup
displayName(name: string, n: int) -> string                                                             // the name if it matches ^[A-Za-z0-9_.:-]{1,64}$, else "unknown tool #n"
```

`dshToolFor` is the one function that other components call to translate a Claude tool name (C3 uses it to turn `Bash(...)`-style rules into DSH tool names and to show the `tools:` list of an agent definition). **Display only**: its result is data for previews and for the rule `tool` field; it never grants authority (agent frontmatter `tools`, `model`, `hooks` and skill `allowed-tools` are read as data and never widen what a session may call). `n` in `displayName` is the 1-based position of the name among the unknown names of `ToolStat[]`, in first-seen order.

- `ToolMapConfig`: `argBytes` (default 4096), `noteResultBytes` (2000), `noteInputBytes` (500), `noticeMaxLines` (40). Fields are owned by [ui.md](ui.md) section 5.
- `available`: the set of DSH tool names visible to the continued agent, or `null` when unknown. A runtime caller builds it with `ctx.tools.get(name, scope) !== undefined`
  for each name in `NAMED_TOOLS` of `toolmap-table.js`, which are the targets and the tools that a hint names (`ctx.tools.get(name, scope)` is in `dsh-tools/src/index.ts:239` and used by the sibling plugin `dsh-delegation-models/index.js:164`). With `null`,
  the built-in table is trusted. The seed (import time) uses `null` or the importing agent's set; the live provider recomputes at each assembly (session-import 6).
- `ToolStat.mapped` (Arch 6.1) is filled from `classify(name).disposition`; `calls` is counted by the normalizer.

## 3. Behaviour: calls

### 3.1 Lookup order

1. Exact Claude name in the table of 3.2.
2. A DSH-native lowercase name (`bash`, `read`, `write`, `edit`, `grep`, `glob`; observed as synthetic names, VF) goes through the same row with `drift: true`.
3. MCP families (3.4), only for names starting `mcp__`, in the listed order, **first match wins**. Family words are matched as whole **tokens** (below), never as substrings.
4. Otherwise `unknown`.

**Name charset (one rule, shared with the threat model T-20).** A tool name is shown to the model or the user only if it matches `^[A-Za-z0-9_.:-]{1,64}$`; otherwise it is shown as `unknown tool #n` (`displayName`). Matching never depends on the shown form.
**Tokens.** For family matching the name is split into tokens: insert `_` at lower-to-upper camel-case boundaries, lowercase, then split on every character that is not `[a-z0-9]`. A family word matches only a token equal to it (`ios` matches `mcp__sim__ios_tap` and `iOSControl`, not `audio`, `bios` or `radios`).

### 3.2 Table (Claude tool → DSH)

Calls per VF inventory. "Alias keys" are tried in order; the first key whose value is not `undefined` wins. **Presence is tested with `!== undefined`, never truthiness**
(`new_string: ""` is a valid deletion). Dropped keys are recorded by name only.

| Claude tool (calls) | Disposition | DSH target | Argument map (DSH ← Claude alias keys) | Result | Dropped keys (examples) |
|---|---|---|---|---|---|
| `Bash` (115k) | map | `bash` | `command` ← command, cmd; `description` ← description, else `"Command from the imported history"` (required by DSH); `timeoutMs` ← timeout_ms, timeout (number, coerced; `Verify` unit TM-V1); `workdir` ← workdir, cwd; `run_in_background` ← run_in_background | same | dangerouslyDisableSandbox, sandbox keys |
| `Read` (6.8k) | map | `read` | `file_path` ← file_path, path, filePath; `offset`, `limit` (numeric strings coerced) | same | pages |
| `Write` (4.5k) | map | `write` | `file_path` ← file_path, path, filePath; `content` ← content, file_text, file_content, text | same | |
| `Edit` (11.8k) | map | `edit` | `file_path` as above; `old_string` ← old_string, old_text, oldString; `new_string` ← new_string, new_text, newString; `replace_all` ← replace_all, replaceAll | same | |
| `MultiEdit`, `NotebookEdit` | note | `edit` / none | cannot be one DSH call | n/a | all |
| `Grep` (245) | map | `grep` | `pattern` ← pattern, query; `path`; `include` ← glob, include | differs (Claude returns file lists by default) | output_mode, -i, -n, -A, -B, -C, type, head_limit, multiline |
| `Glob` (15) | map | `glob` | `pattern`; `path` | same | |
| `WebFetch` (1.1k) | map | `web_fetch` | `url` | differs (no extraction prompt) | prompt |
| `WebSearch` (0.5k) | map | `web_search` | `queries` ← `[query]` or queries (array of strings) | differs | allowed_domains, blocked_domains |
| `Skill` (59) | map | `skill` | `name` ← skill, name | differs | args |
| `AskUserQuestion` (95) | map | `ask_user_question` | `questions[]`: `id` ← id, else `q<n>` (a repeated id too, so that ids are unique; `coerced` then has `id`); `question`; `header`; `options[]` (`label`, `description`; a bare string option becomes `{label}`); `multi_select` ← multiSelect, multi_select | same | preview |
| `TodoWrite` (0 seen) | map | `todo_write` | `todos` ← todos; each `{content, status}` | same | activeForm |
| `mcp__ccd_turn__update_plan` (1.7k) | map when `items` is an array | `todo_write` | `todos` ← items; `content` ← content, text, title; `status` coerced (3.5) | differs (DSH replaces the whole list) | scope, intro, advance, done, start |
| `Agent`, `Task` (3.5k) | map | `subagent` | `description` ← description, else first 40 chars of the prompt; `prompt`; `cwd`; `name` ← name only if it matches `^[a-z][a-z0-9-]{0,31}$` and is not `lead` | differs (see 3.6) | subagent_type, model, run_in_background, isolation, resume |
| `TaskStop` (0.3k), `KillShell` | map | `job_kill` | `job_id` ← task_id, shell_id, bash_id, id | differs (ids from the old session do not exist) | |
| `BashOutput`, `TaskOutput` | map | `job_output` | `job_id` as above; `wait` ← block, wait | differs | filter |
| `ScheduleWakeup` (0.4k), `CronCreate` (13) | note | `schedule_create` (hint) | not converted (needs a computed RRULE) | n/a | all |
| `ToolSearch` (0.9k) | unsupported | none | DSH has no tool search; all tools are listed | n/a | all |
| `Monitor` (1.1k) | unsupported | none | hint: `bash` with `run_in_background` plus `job_output` with `wait` | n/a | all |
| `PushNotification` (1) | unsupported | none | | n/a | all |
| `SendMessage` (8.1k), `mcp__ccd_session_mgmt__send_message` (0.5k) | map when `to` is a `local_<hex>` id present in `ctx.linked`; otherwise note (`family: linked-session`, hint: "no restored teammate for that id"; a short teammate name in `to` is always a note) | `send_message` | `agent` ← `linked[to]` (`to` ← to, recipient); `message` ← message, content, text (all three can occur, first non-empty string wins) | differs (DSH delivers asynchronously; the answer arrives later as a notice) | summary and every other key |
| `SubagentHandback` (0.5k) | note | none | the handed-back report is rendered as quoted text (3.7) | n/a | all |
| `mcp__ccd_turn__wrap_up` (2.2k) | note | none | rendered as assistant text (3.7) | n/a | all |

`Verify` TM-V5: alias lists come from the VF drift observations plus public Claude Code tool schemas; the key census (8.2) confirms or extends them before the table is frozen.
Keys not named above are dropped, never forwarded: DSH tool schemas are the contract, and forwarding foreign keys would show the model arguments the tool does not accept.

### 3.3 Argument validation against the DSH schema

`src/toolmap-table.js` carries, per target tool, a compact schema copied from the live list (3.8): `required[]`, `properties{type, enum, items}`. After aliasing:

1. Coerce: numeric strings to numbers for integer parameters (record `coerced`); a boolean given as the string `"true"`/`"false"`; a single string where an array is required becomes a one-element array.
2. Check required parameters present and of the right type; check `enum` values (`todo_write.status`, `schedule_create.target`).
3. Cap every string at `argBytes` (UTF-8 bytes, cut on a code-point boundary) and append `…[truncated N bytes]`. Large `write` content and edit bodies are the usual cases.
4. On failure return a `note` with `family: "unmappable-arguments"` and the shortened input; count warning code `toolmap-args-invalid`.

### 3.4 MCP families (after the exact table)

| Pattern on the tool name | Disposition | Family label | Hint shown to the model |
|---|---|---|---|
| `^mcp__ccd_turn__update_plan$` | as table (`todo_write`) | plan | |
| `^mcp__ccd_turn__wrap_up$` | note | end-of-turn | |
| `^mcp__ccd_session__(start_session\|hand_off_to_session)$` | map | linked-session | `subagent`: `description` ← title, name, description (else first 40 chars of the prompt); `prompt` ← prompt, message, task, instructions; `cwd` ← cwd (`Verify` LS-V7: input keys; result differs: the recorded result names a desktop session, DSH's returns `started subagent <name>`) |
| `^mcp__ccd_session__spawn_task$` | note | linked-session | "Linked sessions are restored as teammates; see the linked-session lines, if any." |
| `^mcp__ccd_session__mark_chapter$` | note | chapter | |
| `^mcp__ccd_session_mgmt__(list_sessions\|get_session)$` | map | linked-session | `claude_sessions_links` with `{}` (history only; the recorded desktop result is kept; result differs) |
| `^mcp__ccd_session_mgmt__list_events$` | map | linked-session | `claude_sessions_links_read`: `linkedId` ← session_id, sessionId, id; `before` ← before_uuid, before; `limit` |
| `^mcp__ccd_session_mgmt__search_session_transcripts$` | map | linked-session | `claude_sessions_links_read`: `query` ← query, q; `linkedId` ← session_id when present |
| `^mcp__ccd_session_mgmt__(archive_session\|stop_session\|set_session_model\|get_usage)$` | unsupported | desktop-host | none: these desktop-only operations are explained, not stubbed (Q5, decided) |
| token `artifact` or `artifacts` | unsupported | artifacts | none; the reason of section 6 names the plugin Artifacts while it is there |
| token `browser`, `chrome` or `computer` | unsupported | browser-or-computer-use | none; the same |
| token `ios` or `simulator` | unsupported | ios-simulator | none |
| `^mcp__[0-9a-f]{8}-[0-9a-f-]{27}__` (connector by uuid) | unsupported | connector | none |
| token `terminal` | note | terminal | "Use `terminal_open`, `terminal_send`, `terminal_read`." (argument shapes unknown, so not converted, `Verify`) |
| any other `mcp__<server>__<tool>` | unsupported | other-mcp | "If an MCP server of this name is configured in DSH, use the tool names the current tool list shows." |

### 3.5 Plan tool details

`update_plan` input (VF): `scope`, `items[{content,status}]`, `advance`, `done`, `start`, `intro`. Only a full `items` array is mapped; a call carrying only `advance`, `done`
or `start` becomes a one-line note ("the plan pointer moved"); `Verify` TM-V2: the semantics of `advance`/`done`/`start` and the full status vocabulary.
Status coercion: `pending|todo|not_started` → `pending`; `in_progress|active|doing|started` → `in_progress`; `completed|done|complete|finished` → `completed`; anything else → `pending`
and the warning `toolmap-status-coerced`. The last mapped plan is also exposed to session-import as `lastPlan` (text lines) for the notice (session-import 5.3). `Verify` TM-V9: whether DSH derives
its todo list from logged `todo_write` calls; if it does, the imported history reproduces the old plan in the UI, which is the intended effect.

### 3.6 Subagent calls and result shape

`Agent` maps to `subagent`, but the shapes differ: Claude's call returns the child's answer as its result; DSH's returns "started subagent <name>" and delivers a completion notice later
(D-A 3). The recorded Claude result is kept as the result text (it is what the old model saw). `toolNotes` adds one line: "`subagent` returns at once; the child's answer arrives later as a notice.
There is no `subagent_type` and no model alias." The mapping never converts `subagent_type` into a preset (no preset lookup is possible from a transcript, D-A 2).

### 3.7 Notes: exact history texts

Note texts are English constants; transcript strings go through `fence(kind, text)`. Placement is session-import's job (5.2 there).

| Case | Assistant-side text (replaces the call) | Result-side text (replaces the result) |
|---|---|---|
| `unsupported` / `unknown` | `[Imported history, not executed] The earlier assistant called Claude Code tool {name} ({family}). It does not exist in this session. Input (data, shortened): {fence(input)}` | `[Imported history] Result of that call (data, shortened): {fence(result)}` |
| `note` with hint | same first sentence, then `A DSH alternative: {hint}.` | same as above |
| message to an id with no restored teammate | same first sentence, then `There is no restored teammate for that id.` | same as above |
| `wrap_up` | `[Imported history] End-of-turn message from the earlier assistant: {fence(recap)}` plus `Question to the user: {fence(ask)}` when present | omitted (the result is an acknowledgement) |
| `SubagentHandback` | `[Imported history] The earlier subagent handed back: {fence(text)}` (text = the first string field named report, result, text or message, else the shortened input) | omitted |
| `mark_chapter` | `[Imported history] Chapter marker: {fence(title)}` | omitted |
| unmappable arguments | `[Imported history, not executed] A call to {dshName} had arguments that cannot be shown here. Input (data, shortened): {fence(input)}` | as above |

`{name}` and `{family}` are inline-code safe: `name` is restricted to the character set of 3.1; `family` comes from the table. `fence` escapes `</system-reminder>` and the fence delimiter (Arch 7.1).
`input` is the JSON text of the arguments cut at `noteInputBytes`; `result` is cut at `noteResultBytes` and a final line says how many bytes were cut.

### 3.8 Live schema check (exact procedure)

The target tool schemas in `toolmap-table.js` must equal the live ones. Two checks, no network and no claude binary involved.

**Developer check (per release and on every DSH upgrade).**

1. From an agent in the target profile, run the inspect query `cordis_inspect_query` with `platform: "host"`, `provider: "Tool"`, `method: "listTools"` (it takes no input).
   It returns every tool schema callable by that agent, including dynamic ones. (`Event.listEvents` and `Service.listService` need an object `input`; some harnesses reject it, so read
   contracts from package `src/` as the digests do.)
2. Save the JSON as `test/fixtures/dsh-tools.live.json`, keeping only `name`, `parameters` (type, properties with `type`/`enum`/`items`, `required`). Descriptions are dropped.
3. Run `node --test test/toolmap-schema.test.js`. It (a) asserts that every target tool of the table exists in the fixture; (b) asserts that every DSH parameter named by an alias row exists in the fixture
   schema with a compatible type, and that every fixture-required parameter is produced by the row or has a default; (c) runs every golden call of `test/fixtures/toolmap-calls.json` through
   `mapCall` and validates the output against the fixture schema with a small built-in validator (type, required, enum, `additionalProperties:false` for nested items such as `todo_write.todos[]`).
4. A failing (a) or (b) means DSH changed a tool: update the table and the notes in the same change, and bump the changelog.

**Runtime check.** At seed time and at each provider assembly, `available` (section 2) lists which target tools are visible. A mapped call whose DSH target is not in `available` is rewritten as a
`note` (family `tool-disabled`) so that the history never names a tool the model cannot call. A hint that names a tool not in `available` is left out, and the note then has the text of an unsupported tool.

Confirmed on 2026-12-19 against the live `Tool.listTools` of this profile: `bash` (`description`, `command` required; `timeoutMs`, `workdir`, `run_in_background`, `sandbox_permissions`, `justification`),
`read` (`file_path`; `offset`, `limit`), `write`, `edit` (`file_path`, `old_string`, `new_string`; `replace_all`), `grep` (`pattern`; `path`, `include`), `glob`, `todo_write` (`todos[{content,status}]`,
nested `additionalProperties:false`), `ask_user_question` (`questions[{id, question, header, options, multi_select}]`), `subagent` (`description`, `prompt`; `cwd`, `name`, `provider`, `model`, `reasoning_effort`),
`schedule_create`, `send_message`, `job_kill`, `job_output`. This profile does not list `interrupt_agent`; the table never targets it. `web_fetch`, `web_search`, `skill` and `job_*` were read from the digest (D-A 5)
and the live tool list shown to the agent; confirm them with the developer check.

## 4. Behaviour: results

Rules for `src/result-parts.js` (L2, called by the normalizer C5; the model keeps only `Text` and `Image` blocks, Arch 6.1). C5 owns this call (architecture revision 1.1).

| Claude result content | Normalized blocks |
|---|---|
| bare string | one `Text` |
| `null`, empty array, empty string | one `Text` with `(no output)` |
| part `text` | `Text` |
| part `image` with base64 source that passes `image-check.js` (type allowlist png, jpeg, webp, gif; magic-byte check; size limits; owned by C5, context-reconstruction) and `import.keepImages` is true | `Image` (session-import stores it through `attachments.saveImage`) |
| part `image` that fails the check, is over a limit, or arrives while `import.keepImages` is false (the default) | `Text`: `[image omitted: {mediaType}, {bytes} bytes, {reason}]` (`reason`: `not-kept`, `type`, `magic`, `size`) |
| part `tool_reference` (ToolSearch output) | `Text`: `[tool reference: {tool_name}]`, name restricted as in 3.1 |
| part `document` | `Text`: `[document omitted: {media_type}, {bytes} bytes]`; DSH cannot take document blocks in tool results (D-S 2, files in tool results are `Verify`) |
| any other part type | `Text`: `[unsupported result part: {type}]` (type restricted to 40 safe characters); warning `result-part-unknown` |
| more than 200 parts | the first 200, then `Text`: `[{n} more result parts omitted]`; warning `result-parts-omitted` (once per result) |
| `is_error: true` | `isError: true`, text unchanged |
| result cut by the normalizer (`truncated`) | last `Text` line: `[truncated: {originalBytes} bytes in the original; the start and the end of each cut text are shown]`. For a sidecar over its read cap, whose size the reader does not report: `[truncated: more than {originalBytes} bytes in the original; only its beginning was read]`, where `originalBytes` is the cap. If a sidecar was pointed to: `The full output was kept in a file that is not available here.` (no path is ever printed). Sidecar bodies are read only when `reader.readSidecars` is true (default false, OD-6); otherwise the in-line text is used as it is and the warning `sidecar-skipped` is counted by the reader |

Mapped calls keep their recorded result blocks, and the mapped call and its result replay in their own roles (`assistant` tool-call block, `tool` result) as history, **unfenced and documented as history to the model** (session-import 3.4); they are never placed in the user role. Only note calls (no DSH equivalent) fold their text into a fenced notice. This is the stated scope of the threat model's fence criterion: what is fenced is text that has no role of its own. Note calls fold their result into a `note-result` text (3.7).

## 5. State ownership

| Concept | Single owner | Readers and writers, interface | Existing equivalents searched (commands or paths, result) | Second owner: justification, merge plan, owner decision |
|---|---|---|---|---|
| Tool disposition table and alias lists | `src/toolmap-table.js` (C4) | read by `toolmap.js`, tests, `ui.md` summary; written only by code change | `grep -rnoE "TodoWrite\|ToolSearch\|SendMessage" node_modules/@deepseek-ai/{dsh-subagent,dsh-llm-pi-ai,dsh-tool-cordis}/src`: hits are DSH's own `SendMessage` type and a model catalog string, not a Claude tool table. `grep -rliE "tool.?name.?map\|claude.*tool" node_modules/@deepseek-ai/*/src`: only the bash and fs-search packages, unrelated. Sibling plugins `plugins/dsh-delegation-models`, `plugins/dsh-token-balance`: none. | none |
| DSH tool schemas (the contract) | DSH, through `Tool.listTools` | C4 holds a derived copy for validation; the test fixture `dsh-tools.live.json` is a disposable snapshot refreshed by 3.8 | `Tool.listTools` live query (this profile, 2026-12-19); `dsh-tools/src/index.ts:239` for runtime visibility | none (derived copy with a drift test, never edited by hand) |
| `ToolStat.mapped` | C4 fills it; the normalizer owns the `ToolStat` list and the counts | `classify()` | Arch 6.1 | none |
| History of a call (the original) | Claude transcript | C1/C5 read; C4 sees only the normalized `ToolUse` | Arch 8, first row | none |
| Note texts shown to the model | C4 constants, English only | session-import places them; they are data about the history, not state | none found | none |

## 6. The model-facing notice lists

`unavailable(stats, opts)` renders, for the seed notice (session-import 5.1) and the live provider (session-import 6):

```text
Tools that appear in the imported history but do not exist in this session (do not call them):
- {name} ({calls} calls): {reason}. {hint}
...
Tools that exist here under another name or with other arguments:
- {ClaudeName} -> {dshName}: {one differing detail}
```

Rules: sorted by call count descending then name; at most `noticeMaxLines` lines, then `and {n} more`; `reason` is the family label text (copy deck, [ui.md](ui.md) 8);
a tool whose DSH target is not in `available` appears in the first list with reason "the DSH tool {dsh} is not enabled here". The text never contains transcript content except tool names.

**The plugin Artifacts** (`@fesmazz/dsh-artifacts`) can do part of what the old artifact and browser tools did. While the agent sees its tool `artifact`, the reasons of these two families name it, in this list and in the preview. `host.js` looks for the tool at each use and tells it from a tool of the same name by its input (`baseVersion` and `replacements`). Nothing is imported or called, the disposition stays `unsupported`, and the notes of section 3.7 stay the same. Without the plugin, without a list of tools, and in the notices of restored linked sessions the reasons are the usual ones.

## 7. Alternatives kept cheap (Q5, decided: disable and explain)

| Option | Cost | Risk | Switch |
|---|---|---|---|
| **Disable and explain (decided, specified here)** | Low | The model cannot repeat old browser, artifact or monitor work. | default |
| Stubs that answer with a fixed "unavailable" result | Medium: a registered tool per Claude tool, a policy against fake results | The model keeps calling dead tools; looks like capability that is not there | would add a `stubs` list to the table; the disposition values already allow it (`stub`), no code uses it in v1 |
| Later DSH equivalent (a monitor, an artifact store) | Depends on DSH | none | change a row from `unsupported` to `map`; the key census and schema test apply unchanged |

## 8. Testing

### 8.1 Tests (all `node --test`, synthetic fixtures only; no real names, ids or text)

| File | Content |
|---|---|
| `test/toolmap.test.js` | One golden case per table row (including `SendMessage` with and without `ctx.linked`, `start_session`, `list_events`, `search_session_transcripts`): input, expected `CallMapping`; empty-string `new_string` kept; alias precedence; dropped and coerced lists |
| `test/toolmap-drift.test.js` | Every alias key of every row (Edit `old_text`, Write `file_text`/`file_content`/`path`, Bash `timeout`/`timeout_ms`, `Agent` and `Task`); lowercase DSH names; names `*_placeholder` become `unknown` |
| `test/toolmap-schema.test.js` | The live-schema check of 3.8 (a), (b), (c) |
| `test/toolmap-results.test.js` | Every row of section 4 (string, null, text, image within and over limit, tool_reference, document, unknown part, error, truncated with and without sidecar) |
| `test/toolmap-notes.test.js` | The exact note texts of 3.7; `unavailable()` ordering and the line cap; a tool missing from `available` becomes `tool-disabled` |
| `test/artifacts-plugin.test.js` | The two reasons with the plugin Artifacts, without it, and with a foreign tool of the same name; old calls stay the same notes and nothing runs |
| `test/toolmap-hostile.test.js` | `__proto__`/`constructor` keys, 1 MB strings, arguments that are arrays or strings, name with newline or backticks or over 64 characters (shown as `unknown tool #n`), family words inside longer tokens (`audio`, `bios`), a note containing `</system-reminder>`, bidi and NUL: output is fenced, capped, and never changes `kind` |
| `test/toolmap-pure.test.js` | Static: no import except `./fence.js` and the table; no use of `Date.now`, `Math.random`, `process` |

### 8.2 Key census (corpus check, run locally by the implementer)

`node scripts/tool-key-census.js <store-dir>` streams transcripts and prints, per tool name, only the **sorted input key names with counts** and the result part types with counts: never values, ids or paths.
A key is shown only when it is built from words like a parameter name (`file_path`, `multiSelect`); anything that looks like an id, a secret, an address or a dotted name prints as `<id>`. All MCP tools are counted together as `mcp__<server>__<tool>`, except the exact names of 3.2 and 3.4.
It runs on the owner's machine; its output is compared with the alias lists (a key seen in more than 0.5% of calls and absent from the table is a table bug). The script is read-only and shares `store-fs.js` (no write API).
Clears TM-V1, TM-V2, TM-V5, TM-V6 when the output is attached to the specification review.

## 9. Agreements with other specifications

No question is open. Settled with the architecture and the other specs:

- C5 owns `result-parts.js` and the part conversion; `Entry.assistant` is one API message; `fence(kind, text, meta?)` is the signature (the first argument names the kind, here `tool-input`, `tool-result`, `summary`); `ToolStat.calls` counts the active context only.
- Architecture 4.3 shows the signatures of section 2, including `dshToolFor` and `displayName`.
- `image-check.js` (type allowlist, magic bytes, limits) is called by `result-parts.js` for tool-result images and by the normalizer for prompt images; `reader.readSidecars` defaults to false; C3 uses `dshToolFor` for rule tool names and the agent `tools` display.
- The name charset and `unknown tool #n` match the threat model T-20 (`{1,64}`).

## 10. Implementation steps

1. `toolmap-table.js` with the rows of 3.2 and 3.4 and `classify()`; tests `toolmap.test.js` (names only).
2. Alias and validation engine (3.3); tests `toolmap-drift`, `toolmap-hostile`.
3. `mapResult`, `result-parts.js`, notes and `unavailable()`; tests `toolmap-results`, `toolmap-notes`.
4. Live-schema fixture and `toolmap-schema.test.js`; `scripts/tool-key-census.js`.
5. Purity test; session-import's seed-level replay test consumes the mapping.

## 11. Acceptance criteria and verification status

| # | Criterion | Proven by | Status |
|---|---|---|---|
| 1 | Every tool in the VF inventory has a table row with a disposition | `toolmap.test.js` (inventory list fixture) | Passing |
| 2 | Each mapped call validates against the live DSH schema fixture | `toolmap-schema.test.js` (c) | Pending: passes against schemas written from the published source of 0.2.2-rc.5; the live capture of 3.8 is still to do |
| 3 | Alias drift (all keys of 3.2) is accepted; `new_string: ""` survives | `toolmap-drift.test.js` | Passing |
| 4 | No `map` result carries a key that is not in the DSH schema | `toolmap-schema.test.js` | Pending: passes against schemas written from the published source of 0.2.2-rc.5; the live capture of 3.8 is still to do |
| 5 | Unsupported and unknown tools produce the exact texts of 3.7 and appear in `unavailable()` | `toolmap-notes.test.js` | Passing |
| 6 | All result part types become `Text` or `Image` with the rules of section 4 | `toolmap-results.test.js` | Passing |
| 7 | The module is pure and never throws on hostile input | `toolmap-pure.test.js`, `toolmap-hostile.test.js` | Passing |
| 8 | No call from a transcript is ever executed by this module (it is pure); the seed-level proof (AC-10, INV-4) is owned by session-import | `toolmap-pure.test.js` (module), the seed-level replay test of session-import (one owner) | Passing |
| 9 | `update_plan` becomes `todo_write` with coerced statuses; status vocabulary | `toolmap.test.js` | Verify: TM-V2 (`advance`, `done`, `start` semantics; statuses), needs key census |
| 10 | Alias lists match the corpus | key census attached to the specification review | Verify: TM-V1 (Bash timeout unit), TM-V5 (Grep, Glob, WebFetch, Skill keys), TM-V6 (`Agent` keys), TM-V4 (`Monitor`, `SubagentHandback`, `PushNotification`, `ScheduleWakeup` keys; texts do not depend on them) |
| 11 | Todo history effect in the DSH UI | live evidence | Verify: TM-V9 |

Marker numbering: `TM-V3`, `TM-V7` and `TM-V8` are not used (retired drafts); the markers of this spec are TM-V1, V2, V4, V5, V6 and V9.

## 12. Diagram source

![Toolmap decision](../diagrams/svg/claude-sessions-toolmap-decision.svg)
Source: [claude-sessions-toolmap-decision.puml](../diagrams/src/claude-sessions-toolmap-decision.puml). Source with the token matching and the name check:

![claude-sessions-toolmap-decision](../diagrams/svg/claude-sessions-toolmap-decision.svg)
Source: [claude-sessions-toolmap-decision.puml](../diagrams/src/claude-sessions-toolmap-decision.puml).
