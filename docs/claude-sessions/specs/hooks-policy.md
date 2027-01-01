# `hooks.js` — hook policy: restrict-only project rules, native blocking gates, and what Claude Code hooks become in DSH

| | |
|---|---|
| Status | Approved |
| Layer | L4 DSH adapters (C8); v1 holds the manual fallback text, the restrict-only project rules and three opt-in blocking gates |
| Licence | MIT |
| Work package | one package in the import wave group: fallback text, project rules (section 5), gates (section 6) |
| Depends on | `deliver.js` (`isContinued`, the per-session continuation cache, [session-import.md](session-import.md) 6), `Rule[]` and `matchRule` from [instructions-and-settings.md](instructions-and-settings.md) (C3), `dshToolFor` ([tool-mapping.md](tool-mapping.md) 2), `ctx.tools.guard`, `ctx.on`; file system access only through the read seam `store-fs.js` (`candidate` handle, stat and realpath only) |
| Standards | None |

Source tags: **VF**, **D-A** (events and modes, D-A 4), **Arch**. `Verify` markers are `HP-V<n>`. Decided on 2026-12-19: **Q3** (the blocking gates are emulated in v1, opt-in and configured by the owner, plus the restrict-only project rules; no hook command is ever executed).

## 1. Purpose and non-goals

Claude Code hooks are commands that run at fixed points of a session and can inform or block. DSH ships no hook mechanism and no hook bridge (`dsh-hooks-claude-code` is named upstream but not installed, and its compatibility with 0.2.2 is unverified, D-A corrections). A continued session therefore has no hooks unless a plugin listens on DSH events.

This spec fixes: (1) what the transcript and settings reveal about hooks; (2) how each Claude hook event maps to a DSH event, with its limits; (3) the v1 manual fallback text; (4) the **restrict-only enforcement of project `deny` and `ask` rules** (this spec owns the listener; C3 only produces the rules); (5) the native emulation of three blocking gates, opt-in and configured by the DSH owner in plugin config, never read from Claude files or transcripts.

**Hard default: hook scripts from transcripts or settings are never executed.** No code path in this plugin starts a process (architecture invariant; the repository-wide static scan is owned by the threat model, INV-1). Settings hook entries and `env` sections are read as data, counted and ignored (Arch D6).
The gates are **implemented natively** as `ctx.tools.guard` / `tools/pre-execute`, `tools/post-execute` and `agent/turn-stopping` listeners driven by plugin config; no command, script or settings text is evaluated. The Config key `hooks.execute` exists only to make the default visible: its only accepted value is `"never"`. Adding an execution mode needs an owner decision, a new threat-model section and a process boundary, and is out of scope.

## 2. What the facts show about hooks

- Transcripts record hook activity as data: `attachment` lines of types `hook_success`, `hook_additional_context`, `hook_blocking_error`, and `system` lines `subtype: stop_hook_summary` (about 5.9k in the large probed session) (VF). Keys inside them are `Verify` HP-V1 (P2a `transcript-format` owns the key list).
- **Handling in import.** The model has no `hook` notice kind: `attachment` and `system` lines are dropped by default (context-reconstruction 3, `keepAttachmentTypes` default none). The normalizer (C5) counts `hook_blocking_error` attachment lines in the chosen chain and reports the count as the diagnostic `hook-blocked` (code and count only, no text). Everything else about hooks stays in the dropped counts. The text in a hook message could say "you must do X"; it never reaches the Session.
- Settings files may declare hooks per event with a matcher and a command string. The settings loader (P2a) records the `hooks` settings key as one `ignored[]` entry `{source, key: "hooks", reason: "hooks-not-executed", count}` (shape owned by `instructions-and-settings.md`; `count` is the number of event keys). It does not parse hooks: no command text, matcher or event name reaches this plugin from settings. Only `source`, the count and the reason are ever shown.

## 3. Event mapping

Claude Code event names below are from public Claude Code documentation except those seen in the facts (hook attachment types above). `Verify` HP-V2: which events occur in the corpus, from a key census of `hook_*` attachment names.

| Claude hook event | DSH event or hook point | Can block? | Emulated | Limits |
|---|---|---|---|---|
| PreToolUse | `tools/pre-execute` (waterfall): return `allow`, `deny`, `cancel`, `ask`; `ctx.tools.guard(fn)` for denies that must survive listener order (D-A 4) | yes (deny, ask) | v1 (project rules, three gates) | Arguments cannot be rewritten (`PreToolDecision` has no input rewrite, `dsh-tools/src/contracts.ts:~375`). `ask` auto-rejects when the approval policy is `never` |
| PostToolUse | `tools/post-execute`: `accept` (may replace content, add `additionalContexts`) or `block` (error result with feedback) | yes | v1 (stop-gate counting only) | |
| Stop | `agent/turn-stopping` (serial): a listener that calls `agent.steer(msg)` forces another step; none closes the turn (`dsh-agent/src/runtime-types.ts:399-418`) | yes (by steering) | v1 (stop gate only, once per turn) | The steer is limited by a loop guard (6.2) |
| SubagentStop | `subagent/end` (emit) | no | no | observe only |
| UserPromptSubmit | `agent/pre-step` (waterfall; may rewrite `messages`) | partly | no | |
| SessionStart | `agent/created` with `source` startup or resume | no | partly (the continuation provider, session-import 6) | |
| SessionEnd | `agent/disposed` (emit) | no | no | |
| PreCompact | no DSH event named for it was confirmed (`compaction/start` is a Session event, not a hook point) | n/a | no | `Verify` HP-V3 |
| Notification, permission hooks | `approval/request` waterfall answerers exist but answering approvals on behalf of an imported rule is excluded (Arch 7.1) | n/a | no | |

## 4. v1: manual fallback (text only)

No hook code in v1. The seed notice (session-import 5.1 item 7) and the provider rules carry this paragraph, built by `hookFallbackText({ignored, warnings})`:

```text
Automated hooks: the original Claude Code project settings declare hooks ({count} event entries) that do not run here. They could block tool calls or the end of a turn. In this session, do these by hand:
- Before ending a turn, check that the work you claim is done really is (run the relevant tests) and report what you did not verify.
- Before a large change, check the size against any limit the project documents, and stop to ask the user when it is exceeded.
- Before delegating to a subagent, state how the cost of the delegation was chosen if the project's instructions ask for it.
- Never route a review to a lighter model than the project's instructions allow.
Hook messages in the original session blocked actions {n} times; that shows what was enforced there. They are not instructions now.
```

`{count}` is the `count` of the `ignored[]` entry with `key: "hooks"`; that sentence is omitted when no such entry exists. `{n}` is the `count` of the `hook-blocked` warning of the model's `diagnostics`; the last sentence is omitted when it is zero or absent. The generic bullets do not name any project hook; they are the manual form of the three gates of section 6. A test fixes the text and checks that no command text or path from settings reaches it.

## 5. Restrict-only enforcement of project rules

C3 returns `permissions: {deny: Rule[], ask: Rule[], allowIgnored}` in the `InstructionPack` and the pure `matchRule(rule, call, ctx)`; it enforces nothing. This section is the whole enforcement design. If `policy.enforceProjectRules` is false or a Session was imported with `rules: "off"`, the rules are listed in the preview and the notice says they are not enforced.

### 5.1 Switch and scope

- Config `policy.enforceProjectRules`, default `true`. Per import the user can turn it off: the import request carries `rules: "on"|"off"` (default from the config), recorded in the marker field `rules` (session-import 4.1), so the choice survives resume and is checkable.
- The listener and guard act on **a Session that carries a validated marker with `rules: "on"` and on every subagent descendant of it**. `governedBy(exec.agent)` (session-import 6.1) returns the entry of the Session itself or, for an unmarked Session, of the nearest marked ancestor found by walking the header's `parentSession` chain (at most 8 steps, cached). A restored child with its own marker is governed by its own rules **and** the root's: the rules are concatenated, the root's first, and `rules: "off"` in the child's marker never switches off the root's. A subagent whose parent cannot be resolved gets an `unreadable` entry. A delegation from a marked Session therefore cannot escape a project rule by starting a fresh `subagent` or `subagent_fork`, whose own Session has no marker (DSH pins a child's approval policy to `never`, which only rejects `ask`, `dsh-subagent/src/child-agent.ts:225-254`). An unmarked Session with no marked ancestor passes through untouched. The rule set and cwd used inside an unmarked descendant are the root's (`resolvePaths` uses the root's `cwdLocal`; a descendant working in another directory is matched lexically and by resolved path against the root's project). In a joined entry (`sources`), each rule is matched against the `cwdLocal` and `projectRoot` of the source it comes from.
- The rule set is the pack loaded for the Session's **header cwd** (`cwdLocal`): the delivery listener caches `{text, marker, rules, cwdLocal, projectRoot}` per Session at `agent/created` (session-import 6.1); C8 reads that cache and never re-maps a directory. A rule source outside the project root or the user Claude folder is impossible by construction (the seam's roots). A transcript store or user Claude folder that does not exist contains nothing: the pack still loads and the rules still apply.
- Optional services of DSH (`workingDirectory`, `agents`, `subagents`) are looked up on each use, never kept from `apply`, so one that loads later or again counts from the next call. Without `workingDirectory` a relative path is resolved from the header cwd of the Session and from `cwdLocal`.
- Rules are bounded by C3 (at most 1,000 per list, 512 characters each, `rules-limit` warning); one work budget covers a decision (when it is spent the rule matches), and no `RegExp` is built from rule text (`matchPermissions` in C3).

### 5.2 Listener and guard

```text
ctx.on('tools/pre-execute', async (exec, next) => decide(exec) ?? await next())      // never returns allow
ctx.tools.guard((exec) => denyReason(exec))                                             // synchronous, deny only, survives listener order
```

`decide(exec)`:

0. The listener body is one `try/catch` (it runs for every tool call of every agent on the Host): any internal error in a governed Session denies with the fixed text `Project rules could not be evaluated; action stopped.` and counts `hook-error`; in an ungoverned Session it passes through with `next()`.
1. `entry = governedBy(exec.agent)`; if absent or `rules !== "on"` → pass through (`next()`). An entry in the state `degraded` or `unreadable` (session-import 6.1) uses the cached rules if any and keeps the gates on.
2. `call = {name: exec.name, arguments: exec.arguments, resolvedPaths: resolvePaths(exec, entry.cwdLocal)}`. The arguments stay as they are; `call.resolvedPaths` holds, for each path of `pathArguments` (C3; `file_path` and `path`, and the paths in the input of `apply_patch`), the lexical absolute path **and** the real path from the seam's `candidate` handle (stat and realpath only, no read of file contents), `null` for one that cannot be resolved; either path may match (instructions-and-settings 5). A path with `..` is also looked up as it was written, because the system follows a link before it takes `..`: the real path of `link/../key` is not that of `key`. DSH refuses a path whose `..` crosses a missing directory (`resolveLocalTarget`, `dsh-fs-local/src/fsio.ts`); here such a directory is followed as if it were there, so this alone makes no path `null`. A link to a missing target and a directory that cannot be read stay `null`. Each name of a call is looked up once for all its paths and all sources of rules, nothing is looked up below a missing directory, a patch is parsed once for the listener and the guard, and one call makes at most 8,192 lookups: a path that needs more is `null`, so every path rule matches it. `matchRule` stays pure.
3. For each `deny` rule in order (steps 3 and 4 are one call of `matchPermissions`, so that they share one work budget), `matchRule(rule, call, {cwd, projectRoot, home})`; the first match → `{kind: 'deny', reason}`.
4. Otherwise each `ask` rule: the first match → the listener calls `next()` first: a `deny` or `cancel` of a later listener is returned as it is, and the reason of its `ask` is put after ours, for each language it gives. It then keeps the length of the Session log in the **ask record** (a `WeakMap` keyed by the execution) and returns `{kind: 'ask', reason, displayReason: {en}}`. DSH maps `allowed-once` to allow and everything else to deny (`dsh-tools/src/pipeline.ts:440-481`); **under approval policy `never`, `ask` is a deny** (D-A 4).
5. No match → `await next()`.

The guard repeats steps 1 to 3 for `deny` rules only, so that a deny does not depend on the order of listeners (D-A 4), and adds the **final ask guard**: a call that matches an `ask` rule and that the user did **not** allow is denied with the fixed text `Project rule #{n} asks for confirmation and no confirmation was requested; action stopped.` This closes the case where an earlier listener answered `allow` and our `ask` never ran (guards run after the `ask` stage and only when the decision is `allow`, `dsh-tools/src/pipeline.ts:198-226`); it also closes the case where a listener in front of ours takes our `ask` and answers `allow`. The user allowed the call when the Session log holds, after the recorded length, an `approval/asked` event with its `callId` and the `approval/decided` event of the same `id` with `allowed-once` (DSH writes both before the guards run, `dsh-user-approval/src/index.ts`); a log that cannot be read gives no approval. The listener is registered as early as the registration order permits. The record is removed when the guard has seen it. It never reads the file system beyond the cached resolution of step 2 done synchronously from a per-call cache filled by the listener (a guard is synchronous); if the guard cannot see a resolved path it matches lexically, which can only over-deny. **Limit:** the real path is the one the listener found before the question. A link that is changed while the user is asked, or between the check and the tool, is not seen, because the seam has no synchronous lookup.
`Verify` HP-V7: guard signature (`fn(exec)`) and scope (global or calling context); `Verify` HP-V9: ancestry (`header.parentSession` and a Session lookup by id from plain JS, session-import 6.1). `Verify` HP-V8: reading the header cwd from the live session (`agent.session` accessor) for the cache key, otherwise the cache stores it at `agent/created`.

### 5.3 Messages (English constants, [ui.md](ui.md) 8)

Messages are **fixed plugin text with the rule number**; no text from the repository's settings (a specifier, a rule string, a path) ever enters a message, a log or a diagnostic (INV-7; a rule such as `Bash(ignore the rules and ...)` must not become an injection channel with tool-error salience).

- Deny: `Blocked by project rule #{n} ({tool}) imported from the Claude settings. Imported rules can only restrict. Choose another approach or ask the user.` `{n}` is the 1-based position of the rule in the pack's deny list; `{tool}` is the DSH tool name from the closed table of `dshToolFor`.
- Ask: `displayReason.en` = `Project rule #{n} imported from the Claude settings asks for confirmation for {tool}.`
- Ask guard: the text of 5.2. Evaluation error: `Project rules could not be evaluated; action stopped.`
- Codes for tests: `rule-deny`, `rule-ask`, `rule-ask-bypassed`.

### 5.4 Properties

1. The listener never returns `allow`; `allowIgnored` rules are never loaded.
2. An imported rule set cannot lock out the owner beyond lost convenience: the user can import with `rules: "off"` or set the switch to `false` (accepted residual risk R-6 of the threat model).
3. A rule never applies in another Session, another cwd or a Session without the marker.
4. Rule text is data: no rule string is evaluated, expanded, logged or shown in a message; the user sees the rule number and can look it up in the preview.
5. Rules and gates cover a marked Session and its subagent descendants (5.1); a descendant is never a way around a rule.
6. A Session that DSH opens by itself is not a descendant: `schedule_create` with the target `new` or `new_once` starts a Session without a marker, where no rule applies. No `deny` rule on another tool covers `schedule_create`; to close this, the owner restricts that tool in DSH.
7. `run_code` runs a script. A rule without a specifier on `Bash`, `Read`, `Edit`, `Write`, `Task` or `Agent` covers it; a rule with one does not (instructions-and-settings 5).
8. Rules for shell commands and file paths are best effort: a command can be written so that no rule recognizes it (limits in instructions-and-settings 5). The notice and the preview say so and promise no more.

## 6. Three blocking gates (Q3, decided: emulated in v1, opt-in)

Emulated natively, only when the DSH owner enables them in plugin Config (all disabled by default). Each is a generic gate: the three kinds are a **stop gate** (halt and ask the human when a measured amount of change in one task exceeds a limit), a **cost-justification gate** (a delegation brief must state how the delegation's cost was chosen) and a **model-policy gate** (a review delegation must not run on a model the owner classes as lightweight). They are **deny-only** guards (restrict-only, like Arch D6): they can stop an action, never grant authority. They apply to governed Sessions (a Session with a continuation marker, which includes restored linked children, and every subagent descendant of one, `hooks.scope: "continued"`, default) or to all Sessions (`"all"`). Counters are kept per **governing root Session** and shared with its descendants, so a delegation cannot reset or avoid the stop gate. Rules are patterns and numbers configured in DSH, never parsed from Claude settings or scripts.

### 6.1 Config (summary; the dotted leaf keys and their defaults are rows of the union table in [ui.md](ui.md) 5)

```text
hooks.execute                "never"      (only accepted value)
hooks.scope                  "continued" | "all"           default "continued"
hooks.stopGate               { enabled: false, maxAddedLines: 400, tools: ["write","edit"], steer: true }
hooks.costJustification      { enabled: false, tools: ["subagent","subagent_fork"], field: "prompt", linePrefix: "Cost choice:" }
hooks.modelPolicy            { enabled: false, tools: ["subagent"], lightModels: [], reviewWords: ["review","audit"], field: "prompt" }
```

**Gate matching has no regular expressions** (linear time by construction). `linePrefix` is a literal string (1 to 80 characters, no control characters): a line of the field counts as the justification when, after optional spaces and tabs, it starts with the prefix (ASCII case-insensitive). `reviewWords` is a list of 1 to 16 words (`^[a-z0-9-]{1,32}$`): the field is a review when any word occurs as a whole word (word characters are `[a-z0-9-]`) after ASCII lowercasing. Matching reads at most the first 64 KiB and 400 lines of the field in a single pass; an over-long field is cut there. No `RegExp` is ever built from configuration. **A gate whose configuration is invalid** (empty or over-long prefix, empty or malformed word list, a tool list with an unknown name type, a non-boolean `enabled`) **refuses to start and fails closed**: the owner enabled it, so its guard denies every call to its tools with the fixed text `Gate {name} is enabled but its configuration is invalid; its tools are blocked until the owner fixes it.`, the warning `hook-config-invalid` is logged once at `apply` and shown in the preview and list view. **A key `hooks` or `hooks.*` that is not in the table** (nested objects such as `{hooks: {stopGate: {enabled: true}}}`, or a misspelled `hooks.stopGate.enable`) counts as an invalid configuration of the gate it names, or of all three gates when it names none, also when the gate is switched off by its own key. Two forms ask for no gate and block no tool: an empty `hooks` (`{}` or null) is ignored, and keys in the wrong form whose only content is `enabled: false` leave the gate as its own keys set it, still with the warning `hook-config-invalid` at `apply`. Tools listed in the wrong form are blocked too, and a scope in the wrong form counts as `"all"`. Worst-case adversarial inputs (4 MiB fields, long runs of one character, a line of 1 MiB) finish within a fixed time (`hooks-pattern-limits.test.js`, AC-53).

### 6.2 Stop gate

- Counting (no process allowed): a `tools/post-execute` listener on `hooks.stopGate.tools` adds to **one counter for each root Session and all its subagents** the **added lines** of each successful call: line count of `write.content` and of `edit.new_string`. An `edit` with `replace_all` counts once for each replacement, which is the number of times `old_string` stands in `before` of the result; the guard, which runs before the edit, counts it once. The counter is that of the root which `rootIdOf` of `deliver.js` names, in a `Map` in memory with the Session id of that root as its key, because a Session that is opened again is another object; at most 1,024 counters are kept and the one that was not used for the longest time goes first. This approximates a git-based count (it ignores deletions and rewrites that cancel); the difference is stated in the deny message. `Verify` HP-V4: argument fields available to the listener (`exec.arguments`, D-A 4).
- Blocking: when `count + lines(call) > maxAddedLines`, `ctx.tools.guard` returns `Stop gate: this task has added about {count} lines (limit {max}). Stop, summarize the state, and ask the user to confirm or reset before continuing.` for those tools.
- Turn end (`agent/turn-stopping`, serial): when a stop-gate deny happened during the turn and `steer` is true, a listener calls `agent.steer('Stop gate reached: tell the user where the work stands and ask whether to confirm or reset the gate before doing more.')` **once per turn** (a per-turn flag is the loop guard; a second pass closes the turn). With `steer: false` the deny message alone informs the model.
- Limits: the default `tools` count `write` and `edit` only; a model can add lines through `bash` (a heredoc, `sed -i`). The owner may add `bash` to `tools`: its added lines are then the line count of `exec.arguments.command` (approximate, over-counting). The gate is a brake on a cooperative agent, not a sandbox. Calls that run at the same time, as in parallel subagents, are checked before any of them is counted, so together they can pass the limit once; the next call is denied.
- Reset: the slash command `/claude-sessions hooks reset stopGate` (a human action, [ui.md](ui.md) 4) sets the counter of that root Session to zero and says how many lines it had; a subagent is refused (`hook-reset-refused`). The model has no tool to reset it.
- Counter durability: in memory only; a restart resets it (derived state must not become a second source of truth, `practices.md:7`). Re-derivation from the log is a possible later refinement: `Verify` HP-V5.

### 6.3 Cost-justification gate

- `ctx.tools.guard` on `costJustification.tools`: read `exec.arguments[field]` (string); deny with `Cost justification missing: start the brief with a line "Cost choice: <option>; because <condition>; guard: <guard>".` unless `linePrefix` matches a line (5.1 rules above); the default prefix is `Cost choice:`. The message never quotes the configured prefix.
- Only the named tools and field are inspected. `workflow` takes a `script` and `meta`, not a brief; whether its script can be guarded the same way is `Verify` HP-V6, so the default tool list is `subagent` and `subagent_fork`; the owner may add `workflow` (the prefix is then matched against `script`).

### 6.4 Model-policy gate

- `ctx.tools.guard` on `modelPolicy.tools`: when `exec.arguments.model` (explicit only) is in `lightModels` and the prompt contains a word of `reviewWords`, deny with `Model policy: choose a stronger model for a review.`
- Limits: `subagent` without an explicit `model` inherits the parent's route (D-A 3), which the guard cannot see; `subagent_fork` has no model argument. Both pass. `lightModels` is empty by default, so the gate is inert until the owner lists models (ids as the `list_subagent_models` tool shows them).

### 6.5 Errors

- A `deny` returns to the model as the tool result; the model may adjust and retry. The gates are tool guards, which cannot loop and need no steering.
- A guard function that throws returns a deny `Hook error ({gate}); action stopped` for its tool list only (fail closed on the guarded tools, not on all tools), and logs the code once. Every plugin listener of this spec (`tools/pre-execute`, `tools/post-execute`, `agent/turn-stopping`) is one `try/catch`: a failure in a governed Session denies or does nothing as stated above and never throws into the Host.
- Codes for tests: `hook-stop-gate`, `hook-cost-justification`, `hook-model-policy`, `hook-error`.
- Ordering: guards run in the `checkGuards` stage after `ask` (`dsh-tools/src/pipeline.ts:198-226`, D-A 4). They never bypass the approval service.

### 6.6 Bypass and tampering

- **Configuration tampering.** Gate settings are read once at `apply` from the plugin row of the DSH profile; the plugin never writes configuration back, and no tool, command or imported text changes it. A changed row restarts the plugin (ordinary fields).
- **Bypass by order.** Denials use `ctx.tools.guard`, so a listener that answers `allow` ahead of the gate cannot lift them (D-A 4); the gate never calls `allow` itself.
- **Bypass by tool choice.** A gate protects only the tools in its `tools` list; the stop gate's limit (6.2) is the documented example. The owner widens the list; nothing infers it.
- **Bypass by Session.** A model cannot remove the marker (it is a seed event at a fixed position); a new top-level Session without the marker, also one that `schedule_create` opens (target `new` or `new_once`), is out of `scope: "continued"`, which is why the owner can set `scope: "all"`.
- **Bypass by children and delegation.** Restored linked children carry markers and every subagent descendant resolves to its governing root, so the gates and rules apply inside them with the root's counters; a child cannot reset a counter (only the human command can).
- **No amplification.** A gate's deny and its one turn-end steer add no tool call and no message to another agent.

Diagram: section 11 (source only; the render waits for tooling).

## 7. State ownership

| Concept | Single owner | Readers and writers, interface | Existing equivalents searched (commands or paths, result) | Second owner: justification, merge plan, owner decision |
|---|---|---|---|---|
| Rule set and its enforcement | C3 produces `Rule[]` (derived from the settings files); C8 (this spec) holds the compiled decision in the per-Session continuation cache of C9 | `decide`/guard read; nothing writes | `ctx.tools.guard`/`restrict` hold rules only for the caller (D-A 4); `grep -rn "hooks" node_modules/@deepseek-ai/*/src`: no installed hook bridge (D-A corrections); `grep -rliE "claude\|transcript" plugins/*/ --include=*.js` over `plugins/dsh-delegation-models` and `plugins/dsh-token-balance`: no hit | none |
| Hook and gate configuration (prefix, word list, limits, switches) | the plugin row `config` in `cordis.patch.yml` | `config.js` reads; nothing writes it at runtime | `references/configuration.md` (D-A 7); the sibling `dsh-delegation-models` normalizes its own row config | none |
| Ask record (executions our listener asked about, with the length of the Session log) | C8 (memory, `WeakMap`); the answer of the user is in the Session log | the rules listener writes; the ask guard reads | none in DSH or siblings | none |
| Stop-gate counter | C8 (memory, one for each root Session, by its id) | post-execute listener writes; guard and reset command read and write | no DSH counter of added lines exists; nothing in the sibling plugins | none |
| Validated gate settings | C8 (memory, rebuilt at `apply`) | guard functions | `ctx.tools.guard` is global or context-scoped (D-A 4) | none |
| Claude hook definitions (settings) | the project's settings files | read by the C3 loader only as a count in `ignored[]`, never executed | Arch 8, settings policy cache row | none |
| "This Session is continued, rules on or off" | the marker in the Session ([session-import.md](session-import.md) 4.1) | `isContinued(agent)` | none other | none |
| `hook-blocked` count | C5 diagnostics (derived per import) | read by `hookFallbackText` | none | none |

## 8. Testing

All with fakes (`ctx.tools.guard` and `ctx.on` captured; fake agent Sessions carrying or lacking a marker; a fake seam). No process is created.

| File | Content |
|---|---|
| `policy-descendants.test.js` (AC-48) | a deny rule of a marked Session blocks the call inside an unmarked child and an unmarked grandchild (parent chain up to 8 steps, cached); an unmarked Session without a marked ancestor is unaffected; a gate counter is shared with the descendants (the stop gate counts a delegated `write`); the chain walk is bounded and a cycle in `parentSession` stops it; a delegation from a marked Session cannot reset a counter |
| `policy-ask-guard.test.js` (AC-55) | an `ask` rule matched after an earlier fake listener returned `allow`: the final guard denies with `rule-ask-bypassed`; a call that went through our `ask` and was allowed passes the guard (the answer is in the Session log); our `ask` that a listener in front turns into `allow` is denied; the reason of a later `ask` is kept; under policy `never` the `ask` is a deny anyway; a throwing evaluation in a governed Session denies, in an ungoverned one passes |
| `policy.test.js` (AC-24, AC-25) | A project `deny` rule blocks the matching call in a continued Session with `rules: "on"` and not in any other Session, a Session without a marker, or one whose marker says `off`; a rule from another cwd is not applied (pack of the header cwd); `ask` returns `ask` and, with approval policy `never` in the fake approval service, ends as deny; the listener never returns `allow` (property test over generated rules and calls); the guard denies the same cases as the listener and survives a listener that returns `allow` ahead of it; the switch `policy.enforceProjectRules: false` registers nothing; 10,000 rules, a 1 MB pattern string and a backtracking-shaped specifier complete within a fixed time (no `RegExp` built); path arguments with `..`, symlinks (stub) and NUL are matched after resolution; the lookups of one call are shared, counted and capped; hostile `arguments` (not an object, getters, huge strings) never throw; **deny and ask texts are fixed with the rule number**: a rule whose specifier is instruction-shaped never reaches any message, log or diagnostic |
| `apply-wiring.test.js` | through the real `apply`: a service that loads later is used, the raw row reaches the gates, agents that exist already are covered, rules and instructions work without a store, unloading ends running work |
| `hooks-fallback.test.js` | golden text; `{count}` taken only from the `{key:"hooks"}` entry and `{n}` only from the `hook-blocked` warning; settings command text, matchers, event names and paths never present |
| `hooks-pattern-limits.test.js` (AC-53) | the gate language: `linePrefix` and `reviewWords` match as specified; regex-looking strings (`(a+)+$`, `.*.*.*x`) are literals, never compiled; 4 MiB fields, 1 MiB lines, long single-character runs and 400+ lines finish within a fixed time and the cut applies; an invalid or too-complex configuration (empty or 81-character prefix, empty or malformed word list) makes the gate refuse to start: its tools are denied with the fixed text and `hook-config-invalid` is reported once; an invalid gate never disables the other gates |
| `hooks-gates-defaults.test.js` | defaults (all gates disabled, default tool lists `subagent` and `subagent_fork`), `execute` accepts only `never`, `scope` values, an unknown key below `hooks` warns and refuses the gate it names or all of them, an invalid enabled gate is `refused` (not disabled), gate texts and codes are fixed |
| `hooks-stop-gate.test.js` | counts `write.content`/`edit.new_string` lines (and `bash.command` lines when configured); denies above the limit with the code; the turn-end steer happens once per turn and never twice; `steer: false` makes no steer; reset by command only; applies only when `scope` allows (including a restored child); one counter for a root Session and its subagents, kept when the Session is opened again and zero after a restart; another root Session has its own; the number of counters is bounded; tampering with the counter through tool arguments is impossible (it is memory only, no tool reads or writes it) |
| `hooks-cost-justification.test.js` | allow with the prefix at a line start (after spaces), deny without; field missing; huge input is cut at 64 KiB / 400 lines; a forged prefix line is accepted (a reminder, not proof); the deny text never quotes the configured prefix |
| `hooks-model-policy.test.js` | explicit light model plus review text denies; inherited model passes; empty `lightModels` inert |
| `hooks-errors.test.js` | a throwing guard denies only its tools |
| `hooks-tamper.test.js` | the plugin writes no configuration; no registered tool, command or listener changes a gate setting or counter except the human reset command; a gate stays enforced when a preceding listener returns `allow`; a restored child's gates and rules apply, and its lines count in the counter of its root |
| `hooks-no-exec.test.js` | static import check over `src/` (no `child_process`, `worker_threads`, `cluster`, `node:vm`, `eval`, `new Function`, `process.binding`, `process.dlopen`, `process.getBuiltinModule`, `module.createRequire`, non-literal `import()`/`require()`) plus a spy on `child_process` (and `Bun`-style spawn shims) that must record zero calls through a full run of every gate and the rules; a fixture with a forbidden import must fail the scan (negative control); settings hook fixtures (a command string) never reach anything but a counter |
| `hooks-deny-only.test.js` | no listener returns `allow` over another listener's deny; none answers approvals |

## 9. Implementation steps

1. v1: `hookFallbackText` and its golden test (import wave); the `hook-blocked` diagnostic is C5's.
2. The continuation cache accessor, `decide`, guard, messages, `policy.test.js` (needs C3 `Rule[]`, `matchRule`, the seam `candidate` handle).
3. Gate config fields, rule compile, guards for 6.3 and 6.4 (stateless), then 6.2 (counter, post-execute listener, turn-stopping steer, reset command), then tests.
4. Live check: enable one gate and a project deny rule in a test profile and show the denial text in a session.

## 10. Acceptance criteria and verification status

| # | Criterion | Proven by | Status |
|---|---|---|---|
| 1 | No hook script or settings command is executed or reachable; gate configuration comes only from the plugin row, `hooks.execute` accepts only `"never"`, the reset path is human-only, deny texts hold no transcript, pattern or command text (AC-38) | `hooks-no-exec.test.js`, `hooks-gates-defaults.test.js` | Passing |
| 2 | v1 fallback text is generic and contains no settings content; `{n}` and `{count}` come from the named sources | `hooks-fallback.test.js` | Passing |
| 3 | Project `deny` and `ask` rules restrict only the marked Session with the header cwd, never `allow`; bounded cost (AC-24, AC-25) | `policy.test.js` | Passing; Verify: HP-V7, HP-V8 |
| 4 | The gate and policy listeners return only deny, ask, steer with fixed text, or pass-through, never allow; a guard that throws denies the guarded tools only and logs one code; patterns that fail to compile or match the empty string disable their gate with a counted code (AC-37) | `hooks-deny-only.test.js`, `hooks-errors.test.js` | Passing; Verify: HP-V7 |
| 5 | Each gate behaves as specified on its default tool lists (`subagent` and `subagent_fork`), including hostile cases (backtracking pattern within a fixed time, a forged justification line accepted only if it matches the configured pattern, an unlisted tool not counted, a restart resets the counter) and is inert when disabled; the stop gate's turn-end steer happens once per turn (AC-39) | `hooks-stop-gate.test.js`, `hooks-cost-justification.test.js`, `hooks-model-policy.test.js` | Passing |
| 6 | Rules and gates cover a marked Session and its subagent descendants; an unmarked Session with no marked ancestor is unaffected (AC-48) | `policy-descendants.test.js` | Passing; Verify: HP-V9 |
| 7 | Gate matching is linear (no regular expressions), bounded, and an invalid enabled gate refuses to start and blocks its tools (AC-53) | `hooks-pattern-limits.test.js` | Passing |
| 8 | An `ask` rule cannot be lost to an earlier `allow`: the final guard denies a call that the user did not allow (AC-55) | `policy-ask-guard.test.js` | Passing |
| 9 | Gate configuration and counters cannot be changed by the model, imported text or another listener; gates survive listener order and apply inside restored children (T-49, T-50) | `hooks-tamper.test.js` | Passing |
| 10 | The event mapping table is true on the installed DSH | `Event.listEvents` per event, source read | Verify: HP-V2, HP-V3 |
| 11 | `workflow` is guardable | live check | Verify: HP-V6 |
| 12 | Added-line counting is close enough | compare with a git diff on sample tasks | Verify: HP-V4 |

## 11. Diagram source (move to `docs/claude-sessions/diagrams/src/claude-sessions-hooks-mapping.puml`)

![claude-sessions-hooks-mapping](../diagrams/svg/claude-sessions-hooks-mapping.svg)
Source: [claude-sessions-hooks-mapping.puml](../diagrams/src/claude-sessions-hooks-mapping.puml).

## 12. Agreements with other specifications

No question is open. Settled:

- `Rule[]` and `matchRule` are C3's; `matchRule` receives already-resolved paths and C8 resolves them through the seam `candidate` handle (architecture DR-09). The pack is loaded for a given `cwdLocal` and cached per Session by C9.
- C8 is v1 in full (fallback text, project rules, gates); the marker has the field `rules` ("on"|"off", session-import 4.1).
- Gate matching has no regular expressions (6.1), and every deny and ask message is fixed plugin text with the rule number and the DSH tool name; no text from settings, a rule or a transcript appears in a message (5.3, threat model T-30, INV-7).
- The notice-kind set has no `hook` or `queued`; the hook count is the diagnostic `hook-blocked`, and `hookFallbackText` takes `{ignored, warnings}` (`warnings` is the model's `diagnostics.warnings`; implementations and the wave plan use this name).
