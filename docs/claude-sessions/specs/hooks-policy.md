# `hooks.js` — hook policy: restrict-only project rules (v1.1) and what Claude Code hooks become in DSH

| | |
|---|---|
| Status | Draft |
| Layer | L4 DSH adapters (C8); v1 is text only, v1.1 is restrict-only rule enforcement, v2 is three blocking gates |
| Licence | MIT |
| Work package | v1: copy in the notice (import wave); v1.1: restrict-only project rules (section 5, owned here); v2: three blocking gates after an owner go-ahead (Q3) |
| Depends on | `deliver.js` (`isContinued`, the per-session continuation cache, [session-import.md](session-import.md) 6), `Rule[]` and `matchRule` from [instructions-and-settings.md](instructions-and-settings.md) (C3), `dshToolFor` ([tool-mapping.md](tool-mapping.md) 2), `ctx.tools.guard`, `ctx.on`; file system access only through the read seam `store-fs.js` (`candidate` handle, stat and realpath only) |
| Standards | None |

Source tags: **VF**, **D-A** (events and modes, D-A 4), **Arch**. `Verify` markers are `HP-V<n>`. Owner decision pending: **Q3** (emulate only blocking gates in v2; v1 documents a manual fallback).

## 1. Purpose and non-goals

Claude Code hooks are commands that run at fixed points of a session and can inform or block. DSH ships no hook mechanism and no hook bridge (`dsh-hooks-claude-code` is named upstream but not installed, and its compatibility with 0.2.2 is unverified, D-A corrections). A continued session therefore has no hooks unless a plugin listens on DSH events.

This spec fixes: (1) what the transcript and settings reveal about hooks; (2) how each Claude hook event maps to a DSH event, with its limits; (3) the v1 manual fallback text; (4) the **restrict-only enforcement of project `deny` and `ask` rules** (v1.1, this spec owns the listener; C3 only produces the rules); (5) the v2 emulation of three blocking gates, configured by the DSH owner, not read from Claude files.

**Hard default: hook scripts from transcripts or settings are never executed.** No code path in this plugin starts a process (architecture invariant; the repository-wide static scan is owned by the threat model, INV-1). Settings hook entries and `env` sections are read as data, counted and ignored (Arch D6).
The Config key `hooks.execute` exists only to make the default visible: its only accepted value is `"never"`. Adding an opt-in execution mode needs an owner decision, a new threat-model section and a process boundary, and is out of scope for v1, v1.1 and v2.

## 2. What the facts show about hooks

- Transcripts record hook activity as data: `attachment` lines of types `hook_success`, `hook_additional_context`, `hook_blocking_error`, and `system` lines `subtype: stop_hook_summary` (about 5.9k in the large probed session) (VF). Keys inside them are `Verify` HP-V1 (P2a `transcript-format` owns the key list).
- **Handling in import.** The model has no `hook` notice kind: `attachment` and `system` lines are dropped by default (context-reconstruction 3, `keepAttachmentTypes` default none). The normalizer (C5) counts `hook_blocking_error` attachment lines in the chosen chain and reports the count as the diagnostic `hook-blocked` (code and count only, no text). Everything else about hooks stays in the dropped counts. The text in a hook message could say "you must do X"; it never reaches the Session.
- Settings files may declare hooks per event with a matcher and a command string. The settings loader (P2a) records the `hooks` settings key as one `ignored[]` entry `{source, key: "hooks", reason: "hooks-not-executed", count}` (shape owned by `instructions-and-settings.md`; `count` is the number of event keys). It does not parse hooks: no command text, matcher or event name reaches this plugin from settings. Only `source`, the count and the reason are ever shown.

## 3. Event mapping

Claude Code event names below are from public Claude Code documentation except those seen in the facts (hook attachment types above). `Verify` HP-V2: which events occur in the corpus, from a key census of `hook_*` attachment names.

| Claude hook event | DSH event or hook point | Can block? | Emulated | Limits |
|---|---|---|---|---|
| PreToolUse | `tools/pre-execute` (waterfall): return `allow`, `deny`, `cancel`, `ask`; `ctx.tools.guard(fn)` for denies that must survive listener order (D-A 4) | yes (deny, ask) | v1.1 (project rules), v2 (three gates) | Arguments cannot be rewritten (`PreToolDecision` has no input rewrite, `dsh-tools/src/contracts.ts:~375`). `ask` auto-rejects when the approval policy is `never` |
| PostToolUse | `tools/post-execute`: `accept` (may replace content, add `additionalContexts`) or `block` (error result with feedback) | yes | v2 (stop-gate counting only) | |
| Stop | `agent/turn-stopping` (serial): a listener that calls `agent.steer(msg)` forces another step; none closes the turn (`dsh-agent/src/runtime-types.ts:399-418`) | yes (by steering) | no | Needs a loop guard if ever added |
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

## 5. v1.1: restrict-only enforcement of project rules

C3 returns `permissions: {deny: Rule[], ask: Rule[], allowIgnored}` in the `InstructionPack` and the pure `matchRule(rule, call, ctx)`; it enforces nothing. This section is the whole enforcement design. Until it ships, the rules are shown in the preview and a line in the notice says they are not enforced (v1).

### 5.1 Switch and scope

- Config `policy.enforceProjectRules`, default `true`; inactive until v1.1 code exists (the listener is simply not registered before). Per import the user can turn it off: the import request carries `rules: "on"|"off"` (default from the config), recorded in the marker field `rules` (session-import 4.1), so the choice survives resume and is checkable.
- The listener and guard act **only** on an agent whose Session carries a validated marker with `rules: "on"` (`isContinued(agent)`, plugin-owned source and position, session-import 6.1). Every other Session passes through untouched.
- The rule set is the pack loaded for the Session's **header cwd** (`cwdLocal`): the delivery listener caches `{text, marker, rules, cwdLocal, projectRoot}` per Session at `agent/created` (session-import 6.1); C8 reads that cache and never re-maps a directory. A rule source outside the project root or the user Claude folder is impossible by construction (the seam's roots).
- Rules are bounded by C3 (at most 1,000 per list, 512 characters each, `rules-limit` warning); the matching cost is linear in the rule count and builds no `RegExp` from rule text (`matchRule` in C3).

### 5.2 Listener and guard

```text
ctx.on('tools/pre-execute', async (exec, next) => decide(exec) ?? await next())      // never returns allow
ctx.tools.guard((exec) => denyReason(exec))                                             // synchronous, deny only, survives listener order
```

`decide(exec)`:

1. `entry = continuation(exec.agent)`; if absent or `rules !== "on"` → pass through (`next()`).
2. `call = {name: exec.name, arguments: resolvePaths(exec.arguments, entry.cwdLocal)}`. `resolvePaths` resolves `file_path` and `path` arguments of `read`, `write`, `edit`, `grep` and `glob` with the seam's `candidate` handle (stat and realpath only, no read of file contents); a path that cannot be resolved stays lexical. `matchRule` stays pure: it receives only resolved paths.
3. For each `deny` rule in order, `matchRule(rule, call, {cwd, projectRoot, home})`; the first match → `{kind: 'deny', reason}`.
4. Otherwise each `ask` rule: the first match → `{kind: 'ask', reason, displayReason: {en}}`. DSH maps `allowed-once` to allow and everything else to deny (`dsh-tools/src/pipeline.ts:440-481`); **under approval policy `never`, `ask` is a deny** (D-A 4).
5. No match → `await next()`.

The guard repeats steps 1 to 3 for `deny` rules only, so that a deny does not depend on the order of listeners (D-A 4). It never reads the file system beyond the cached resolution of step 2 done synchronously from a per-call cache filled by the listener (a guard is synchronous); if the guard cannot see a resolved path it matches lexically, which can only over-deny.
`Verify` HP-V7: guard signature (`fn(exec)`) and scope (global or calling context); `Verify` HP-V8: reading the header cwd from the live session (`agent.session` accessor) for the cache key, otherwise the cache stores it at `agent/created`.

### 5.3 Messages (English constants, [ui.md](ui.md) 8)

- Deny: `Blocked by a project rule imported from the Claude settings ({source}): {tool}{ (specifier)}. Imported rules can only restrict. Choose another approach or ask the user.` The specifier is sanitized and cut at 80 characters; the raw rule string is never logged (T-30).
- Ask: `displayReason.en` = `A project rule imported from the Claude settings asks for confirmation: {tool}{ (specifier)}`.
- Codes for tests: `rule-deny`, `rule-ask`.

### 5.4 Properties

1. The listener never returns `allow`; `allowIgnored` rules are never loaded.
2. An imported rule set cannot lock out the owner beyond lost convenience: the user can import with `rules: "off"` or set the switch to `false` (accepted residual risk R-6 of the threat model).
3. A rule never applies in another Session, another cwd or a Session without the marker.
4. Rule text is data: no rule string is evaluated, expanded or logged.

## 6. v2: three blocking gates (Q3 recommended default; Owner decision pending)

Emulated only when the DSH owner enables them in plugin Config. Each is a generic gate: the three kinds are a **stop gate** (halt and ask the human when a measured amount of change in one task exceeds a limit), a **cost-justification gate** (a delegation brief must state how the delegation's cost was chosen) and a **model-policy gate** (a review delegation must not run on a model the owner classes as lightweight). They are **deny-only** guards (restrict-only, like Arch D6): they can stop an action, never grant authority. They apply to Sessions with a continuation marker (`hooks.scope: "continued"`, default) or to all Sessions (`"all"`). Rules are patterns and numbers configured in DSH, never parsed from Claude settings or scripts.

### 6.1 Config (summary; the dotted leaf keys and their defaults are rows of the union table in [ui.md](ui.md) 5)

```text
hooks.execute                "never"      (only accepted value)
hooks.scope                  "continued" | "all"           default "continued"
hooks.stopGate               { enabled: false, maxAddedLines: 400, tools: ["write","edit"] }
hooks.costJustification      { enabled: false, tools: ["subagent","subagent_fork"], field: "prompt", pattern: "^\\s*Cost choice:" }
hooks.modelPolicy            { enabled: false, tools: ["subagent"], lightModels: [], reviewPattern: "\\b(review|audit)\\b", field: "prompt" }
```

Patterns are compiled once at `apply` with a length cap (200 characters) and no flags beyond `i`/`m`; a pattern that fails to compile, or that matches the empty string for `costJustification`, disables its gate with a warning (`hook-config-invalid`) and never throws. Matching runs on inputs capped at 64 KiB with a time budget check; an over-long input counts as no match for the review pattern and as "missing" for the cost pattern.

### 6.2 Stop gate

- Counting (no process allowed): a `tools/post-execute` listener on `hooks.stopGate.tools` adds, per Session (in memory, `WeakMap<session, counter>`), the **added lines** of each successful call: line count of `write.content` and of `edit.new_string`. This approximates a git-based count (it ignores deletions and rewrites that cancel); the difference is stated in the deny message. `Verify` HP-V4: argument fields available to the listener (`exec.arguments`, D-A 4).
- Blocking: when `count + lines(call) > maxAddedLines`, `ctx.tools.guard` returns `Stop gate: this task has added about {count} lines (limit {max}). Stop, summarize the state, and ask the user to confirm or reset before continuing.` for those tools.
- Reset: the slash command `/claude-sessions hooks reset stopGate` (a human action, [ui.md](ui.md) 4) sets the counter to zero. The model has no tool to reset it.
- Counter durability: in memory only; a restart resets it (derived state must not become a second source of truth, `practices.md:7`). Re-derivation from the log is a possible later refinement: `Verify` HP-V5.

### 6.3 Cost-justification gate

- `ctx.tools.guard` on `costJustification.tools`: read `exec.arguments[field]` (string); deny with `Cost justification missing: start the brief with a line "Cost choice: <option>; because <condition>; guard: <guard>".` unless the pattern matches. The default pattern requires the line at a line start.
- Only the named tools and field are inspected. `workflow` takes a `script` and `meta`, not a brief; whether its script can be guarded the same way is `Verify` HP-V6, so the default tool list is `subagent` and `subagent_fork`; the owner may add `workflow` (the pattern is then matched against `script`).

### 6.4 Model-policy gate

- `ctx.tools.guard` on `modelPolicy.tools`: when `exec.arguments.model` (explicit only) is in `lightModels` and the prompt matches `reviewPattern`, deny with `Model policy: choose a stronger model for a review.`
- Limits: `subagent` without an explicit `model` inherits the parent's route (D-A 3), which the guard cannot see; `subagent_fork` has no model argument. Both pass. `lightModels` is empty by default, so the gate is inert until the owner lists models (ids as the `list_subagent_models` tool shows them).

### 6.5 Errors

- A `deny` returns to the model as the tool result; the model may adjust and retry. The gates are tool guards, which cannot loop and need no steering.
- A guard function that throws returns a deny `Hook error ({gate}); action stopped` for its tool list only (fail closed on the guarded tools, not on all tools), and logs the code once.
- Codes for tests: `hook-stop-gate`, `hook-cost-justification`, `hook-model-policy`, `hook-error`.
- Ordering: guards run in the `checkGuards` stage after `ask` (`dsh-tools/src/pipeline.ts:198-226`, D-A 4). They never bypass the approval service.

Diagram: section 11 (source only; the render waits for tooling).

## 7. State ownership

| Concept | Single owner | Readers and writers, interface | Existing equivalents searched (commands or paths, result) | Second owner: justification, merge plan, owner decision |
|---|---|---|---|---|
| Rule set and its enforcement | C3 produces `Rule[]` (derived from the settings files); C8 (this spec) holds the compiled decision in the per-Session continuation cache of C9 | `decide`/guard read; nothing writes | `ctx.tools.guard`/`restrict` hold rules only for the caller (D-A 4); `grep -rn "hooks" node_modules/@deepseek-ai/*/src`: no installed hook bridge (D-A corrections); `grep -rliE "claude\|transcript" plugins/*/ --include=*.js` over `plugins/dsh-delegation-models` and `plugins/dsh-token-balance`: no hit | none |
| Hook and gate configuration (patterns, limits, switches) | the plugin row `config` in `cordis.patch.yml` | `config.js` reads; nothing writes it at runtime | `references/configuration.md` (D-A 7); the sibling `dsh-delegation-models` normalizes its own row config | none |
| Stop-gate counter | C8 (memory, per Session object) | post-execute listener writes; guard and reset command read and write | no DSH counter of added lines exists; nothing in the sibling plugins | none |
| Compiled gate patterns | C8 (memory, rebuilt at `apply`) | guard functions | `ctx.tools.guard` is global or context-scoped (D-A 4) | none |
| Claude hook definitions (settings) | the project's settings files | read by the C3 loader only as a count in `ignored[]`, never executed | Arch 8, settings policy cache row | none |
| "This Session is continued, rules on or off" | the marker in the Session ([session-import.md](session-import.md) 4.1) | `isContinued(agent)` | none other | none |
| `hook-blocked` count | C5 diagnostics (derived per import) | read by `hookFallbackText` | none | none |

## 8. Testing

All with fakes (`ctx.tools.guard` and `ctx.on` captured; fake agent Sessions carrying or lacking a marker; a fake seam). No process is created.

| File | Content |
|---|---|
| `policy.test.js` (AC-24, AC-25) | A project `deny` rule blocks the matching call in a continued Session with `rules: "on"` and not in any other Session, a Session without a marker, or one whose marker says `off`; a rule from another cwd is not applied (pack of the header cwd); `ask` returns `ask` and, with approval policy `never` in the fake approval service, ends as deny; the listener never returns `allow` (property test over generated rules and calls); the guard denies the same cases as the listener and survives a listener that returns `allow` ahead of it; the switch `policy.enforceProjectRules: false` registers nothing; 10,000 rules, a 1 MB pattern string and a backtracking-shaped specifier complete within a fixed time (no `RegExp` built); path arguments with `..`, symlinks (stub) and NUL are matched after resolution; hostile `arguments` (not an object, getters, huge strings) never throw |
| `hooks-fallback.test.js` | golden text; `{count}` taken only from the `{key:"hooks"}` entry and `{n}` only from the `hook-blocked` warning; settings command text, matchers, event names and paths never present |
| `hooks-gates-defaults.test.js` | defaults, an invalid regex disables only its gate, `execute` accepts only `never`, patterns over 200 characters rejected |
| `hooks-stop-gate.test.js` | counts `write.content`/`edit.new_string` lines; denies above the limit with the code; reset by command only; applies only when `scope` allows; resets on a new Session |
| `hooks-cost-justification.test.js` | allow with the line at a line start, deny without; field missing; huge input; catastrophic pattern with the time budget |
| `hooks-model-policy.test.js` | explicit light model plus review text denies; inherited model passes; empty `lightModels` inert |
| `hooks-errors.test.js` | a throwing guard denies only its tools |
| `hooks-no-exec.test.js` | static: `hooks.js` imports no process, `eval` or `Function` facility; settings hook fixtures (a command string) never reach anything but a counter |
| `hooks-deny-only.test.js` | no listener returns `allow` over another listener's deny; none answers approvals |

## 9. Implementation steps

1. v1: `hookFallbackText` and its golden test (import wave); the `hook-blocked` diagnostic is C5's.
2. v1.1: the continuation cache accessor, `decide`, guard, messages, `policy.test.js` (needs C3 `Rule[]`, `matchRule`, the seam `candidate` handle).
3. v2 after a go-ahead: gate config fields, rule compile, guards for 6.3 and 6.4 (stateless), then 6.2 (counter, post-execute listener, reset command), then tests.
4. Live check: enable one gate and a project deny rule in a test profile and show the denial text in a session.

## 10. Acceptance criteria and verification status

| # | Criterion | Proven by | Status |
|---|---|---|---|
| 1 | No hook script or settings command is executed or reachable | `hooks-no-exec.test.js` (and the repository-wide scan of the threat model) | Pending |
| 2 | v1 fallback text is generic and contains no settings content; `{n}` and `{count}` come from the named sources | `hooks-fallback.test.js` | Pending |
| 3 | Project `deny` and `ask` rules restrict only the marked Session with the header cwd, never `allow`; bounded cost (AC-24, AC-25) | `policy.test.js` | Pending; Verify: HP-V7, HP-V8 |
| 4 | Each of the three gates denies exactly the cases of 6.2 to 6.4 and is inert when disabled | the three gate tests | Pending |
| 5 | Invalid or hostile patterns cannot disable other protections or hang | `hooks-gates-defaults.test.js`, `hooks-cost-justification.test.js` | Pending |
| 6 | Denials survive listener order and never bypass approvals | `hooks-deny-only.test.js`, live check | Pending; Verify: HP-V7 |
| 7 | The event mapping table is true on the installed DSH | `Event.listEvents` per event, source read | Verify: HP-V2, HP-V3 |
| 8 | `workflow` is guardable | live check | Verify: HP-V6 |
| 9 | Added-line counting is close enough | compare with a git diff on sample tasks | Verify: HP-V4 |

## 11. Diagram source (move to `docs/claude-sessions/diagrams/src/claude-sessions-hooks-mapping.puml`)

![claude-sessions-hooks-mapping](../diagrams/svg/claude-sessions-hooks-mapping.svg)
Source: [claude-sessions-hooks-mapping.puml](../diagrams/src/claude-sessions-hooks-mapping.puml).

## 12. Agreements with other specifications

No question is open. Settled:

- `Rule[]` and `matchRule` are C3's; `matchRule` receives already-resolved paths and C8 resolves them through the seam `candidate` handle (architecture DR-09). The pack is loaded for a given `cwdLocal` and cached per Session by C9.
- C8's version column reads "v1 text, v1.1 project rules, v2 gates"; the marker has the field `rules` ("on"|"off", session-import 4.1).
- The regex time budget and the deny-message text are covered by the threat model: messages hold only the tool name and a sanitized specifier from the owner's own settings, no transcript text.
- The notice-kind set has no `hook` or `queued`; the hook count is the diagnostic `hook-blocked`, and `hookFallbackText` takes `{ignored, warnings}` (`warnings` is the model's `diagnostics.warnings`; implementations and the wave plan use this name).
