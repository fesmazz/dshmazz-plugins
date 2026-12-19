# Architecture overview: @fesmazz/dsh-claude-sessions

Status: Draft (revision 3). [Docs index](README.md)

`@fesmazz/dsh-claude-sessions` is a DeepSeek Harness (DSH) bundle in `plugins/dsh-claude-sessions/`. It lets a DSH
agent pick up a Claude Code session, including one made in the Claude desktop app, from its on-disk transcript and
continue it with DSH's own model and tools, the way Claude Code would: reconstructed context, restored working
directory and title, project instructions, tool-name mapping, agent and skill definitions, and a hook policy.
It is not a Claude client: it never runs the `claude` binary, never reads Claude credentials, never calls the
Anthropic API and never writes into the Claude store. v1 reads and continues ONE session. v2 adds linked sessions
and selected blocking hooks.

Source tags used below: **VF** = the verified-facts record (observed on one live 446 MB session and a corpus of 171 main
and 3,155 subagent transcripts); **D-S** / **D-A** = the DSH 0.2.2-rc.5 sessions and agents/tools/UI facts digests.
`Verify` marks a fact not yet confirmed from a primary source; section 15 lists them all.

## 1. Context and constraints

Objective and acceptance, in short:

1. Given a transcript, produce a stored DSH Session whose first model request contains the compaction summary plus the
   verbatim messages that Claude Code would have sent, in the recorded working directory, under the recorded title.
2. Deliver the project's instructions, settings policy and tool-mapping notes to that session durably.
3. Do all of it without breaking the hard limits below, with every requirement tested by synthetic fixtures.

Hard limits (a design that breaks one is rejected):

| Limit | Consequence for the design |
|---|---|
| Never run `claude`, never use credentials or the Anthropic API, never use `dsh-subagent-claude-code` | No child process is spawned by the plugin at all. Acceptance check is "no `claude` process is created by or beneath the DSH process tree" (a `claude` daemon owned by another program may already run on the box, VF). |
| Read-only access to the Claude store; no write-back (Q2) | `store-fs.js` (C1) is the only module under `src/` that imports `node:fs`; it is read-only and rooted, and a test fails if any write API or `mkdir` is reachable from it. |
| Transcript text is data; transcript tool calls are never replayed | Fencing (section 7.1), history-only tool calls (D5), restrict-only settings (D6). |
| Public-meant repository | Synthetic fixtures only; no ids, paths or excerpts in docs, tests or diagnostics. |
| Profile-linked plugin: plain JavaScript, no `@deepseek-ai/*` import, registrations inside `apply`, no new Session event types, streamed parsing | Services come from `ctx`; the model and seed are plain objects validated by our own code and by `ctx.sessions.prepare` (D-S 1, 2). |

What the facts impose (all VF unless noted):

- Transcripts are one JSON object per line, 29 line types, lines up to 2.3 MB, files to 450 MB, drift across Claude Code
  versions (2.1.325 to 2.1.353 inside one file). The format is undocumented: parse defensively, skip unknown types and count them.
- Active context is not the whole file. After the latest compaction it is the summary, then a preserved segment that sits
  before the boundary on the old chain, then the chain after the summary. The splice is done by Claude Code at load time and is
  not recorded as parent links. The exact order is inferred (`Verify`).
- Sessions arrive on this box by a two-way, newer-wins, five-minute sync with a 30-day window and a folder-prefix rename;
  `cwd` inside the lines keeps the original (Mac) path.
- The desktop registry that maps `local_<id>` to a Claude session uuid is not synced. Ids resolve only from two
  transcript-visible forms, 9 of 14 in the one orchestrator probed.
- DSH has no hooks, no `.claude/skills` scan, no `@import` or `.claude/rules` handling, no ToolSearch, no TaskStop, Monitor,
  Cron or Wakeup tools; its Session accepts exactly the event shapes in D-S 2 and rejects anything else on reopen.

Unknown (stated, not guessed; each is a numbered `Verify` marker in section 15): whether the DeepSeek adapter accepts foreign tool names (V2); whether a sidebar picker can be mounted
without a TypeScript decorator (V4); size limits of Session logs (V5). V3, how a plain-JS context provider reads the Session marker, is cleared for the read path (`AssembleContext.agent`, see D3).

## 2. Current state, from the real artifacts

- **Claude side.** `<store>/<cwd with every non-alphanumeric character replaced by "-">/<uuid>.jsonl`, plus a sidecar folder
  holding `subagents/`, `tool-results/` and `custom-title.json` (VF "Layout"). Tree fields are `uuid` and `parentUuid`;
  compaction is a `system` line `compact_boundary` followed by a `user` line with `isCompactSummary` (VF "Compaction metadata").
- **DSH side.** The closest precedent is `@deepseek-ai/dsh-deepseek-chat-import`: it builds a header and an event array, validates it,
  then `persistence.create`, `append`, `flush`, `close`, warms the projection cache and attaches the Session to a Workspace (D-S 1).
  DSH can resume such a Session with `resolveAgent`; a preamble can be made durable with `systemPrompt.context` (D-S 4).
- **This repository.** Two plugins, each a host half plus pure `src/*.js` under `node --test`; `dsh-delegation-models` keeps one
  JSON state document under the profile directory with atomic writes (`src/state.js`). No plugin here reads foreign formats.

## 3. Options and recommendations

Each shaping decision lists real alternatives with cost, risk and reversibility.

### D1. How to continue the session

| Option | Cost | Risk | Reversibility |
|---|---|---|---|
| **A. Import as a stored DSH Session, "lite" form**: header, empty system head, one provenance notice, the summary as one checkpoint-style user message, then the active tail as ordinary turns (D-S 3). | Medium: one seed builder (C6) plus validation. | Compaction card not shown in the UI (opaque context); foreign tool names (D5). | High: the new Session is independent; deleting it undoes everything. |
| A'. Same, "faithful" form: write the shadowed history too, then the compaction bracket. | High: converts up to 446 MB; whole log is read into memory on resume (D-S 7). | Memory and time; most of it is never seen by the model. | High, but costly to build. |
| B. Live seeding: a new empty Session; the plugin injects the summary and tail as messages through `agent.inject` or `ctx.systemPrompt.context`. | Low to build. | Nothing durable in the log: not reproducible, lost or reordered on compaction, no pairing of real tool results, cannot be listed or detected as imported. | Medium. |

**Recommendation: A (lite).** It gives a reproducible, resumable, forkable Session built only from existing event types,
keeps memory bounded to the active context, and leaves A' as a later opt-in (the model already carries what A' needs, section 6).
The pre-summary history stays in the transcript; the plugin can reread it on demand (D1 consequence: the model is told so).

### D2. Where the normalized transcript model lives

| Option | Cost | Risk | Reversibility |
|---|---|---|---|
| **A. Pure in-memory contract** (`src/model.js`), rebuilt on each preview or import from the transcript. | Low. | Re-scan of a large file per import (seconds to tens of seconds, streamed). | Highest: no new state. |
| B. Persisted per-session index or model file under the profile directory. | Medium. | A second copy of private transcript content; staleness against a live, growing file; needs mode 600 and cleanup. | Medium. |
| C. Store the model inside the DSH Session. | High. | Needs a new event type (forbidden) or bloats messages. | Low. |

**Recommendation: A in v1.** One owner of the data (the transcript); the model is derived and disposable. A cache of the node table
(offsets only, no text, mode 600, keyed by size and mtime) is permitted later if measurement shows the scan is too slow; it would
be a derived cache owned by C1 (section 8).

### D3. How instructions reach the continued session

| Option | Cost | Risk | Reversibility |
|---|---|---|---|
| **A. Two parts: a provenance and tool-notes notice written into the seed, plus a plugin `systemPrompt.context` provider for the instruction pack, gated on a marker found in that Session.** | Medium. | Provider reads the marker through `AssembleContext.agent` (`dsh-agent/src/runtime-types.ts:19-21`, the same read path as `dsh-delegation-models`; V3 cleared, scale of the `order` number still `Verify`); text is re-emitted after compaction (D-S 4). | High. |
| B. Seed notice only. | Low. | Compaction can summarize it away (D-S 4). | High. |
| C. `agent.inject` on each start. | Medium. | Does not wake an idle agent; duplicates on resume. | High. |
| D. Write an expanded `CLAUDE.md` into the repository. | Low. | Modifies the user's tree and tracks nothing: rejected. | n/a |

**Recommendation: A.** DSH's own instruction plugin already loads `AGENTS.md` and `CLAUDE.md` from root to cwd, but not `@` imports,
`.claude/rules/`, or the user-global Claude file (D-A 1). The provider therefore delivers only the delta, and renders nothing for
Sessions without the marker. If the provider ever cannot read the marker, fall back to B and record the limitation (`delivery.mode: "notice-only"`).

### D4. UI surface

| Option | Cost | Risk | Reversibility |
|---|---|---|---|
| **A. Tools plus one slash command** sharing one service module (`service.js`); `ask_user_question` acts as the picker. | Low. | Less discoverable than a sidebar action. | High. |
| B. Sidebar picker with a Host Remote service and Client slot. | High. | `@Remote` is a TypeScript decorator; a plain-JS plugin would hand-write internal markers (D-A 6, `Verify`). | Low (internal API). |
| C. Both. | Highest. | Inherits B's risk. | Medium. |

**Recommendation: A in v1.** B is revisited when the DSH Remote contract can be satisfied without imports.
Approval consequence: a model-called import goes through the DSH approval path (`ask`) and is denied under approval policy `never`; the human-typed `/claude-sessions import <id> --yes` command is the confirmation path that needs no approval service (7.2).

### D5. Tool calls found in history

| Option | Risk |
|---|---|
| **A. Mapped calls are rewritten to the DSH tool and argument names; unmapped calls and any call whose arguments cannot be mapped become one fenced text note; all are history, never executed.** | Pairing stays valid (text needs none); the model sees DSH names it can imitate. |
| B. Keep Claude names and arguments verbatim. | Provider may reject foreign names (`Verify`); the model imitates tools that do not exist. |
| C. Drop all tool traffic. | Loses the evidence of what was done. |

**Recommendation: A** (Q5 default is the same: disable and explain, in the notice).

### D6. Settings permissions from the project

| Option | Risk |
|---|---|
| **A. Restrict-only: imported `deny` and `ask` rules are enforced, `allow` rules never widen DSH approvals.** | None beyond missing a convenience. |
| B. Full emulation including `allow`. | A cloned repository's settings could grant authority the DSH owner never gave. |

**Recommendation: A.** Hook commands, hook event names, matchers and `env` sections in settings are never executed, stored or echoed: `InstructionPack.ignored[]` carries `{source, key, reason, count?}` with `key` from a closed list, else `other`. Agent frontmatter `tools`, `model` and `hooks` and skill `allowed-tools` are read as data for display only and never grant authority.

## 4. Chosen design

### 4.1 Components

Each has one owner (a file under `src/`) and one responsibility. Dependencies point downward in the layer order of the table.
Specs: P2a = `specs/transcript-format.md`, `transcript-reader.md`, `context-reconstruction.md`, `instructions-and-settings.md`;
P2b = `specs/tool-mapping.md`, `session-import.md`, `linked-sessions.md`, `hooks-policy.md`, `ui.md`; threat model = `threat-model.md`.

| Id | Component | File(s) | Responsibility | Version | Spec |
|---|---|---|---|---|---|
| C1 | Store and reader | `store-fs.js`, `store.js`, `reader.js`, `format.js`, `paths.js`, `text.js` | **`store-fs.js` is the single read seam** and the only module under `src/` that imports `node:fs` (tests and the fixture generator are outside the check; threat model INV-2). Read-only and rooted: fixed roots `store` and `userClaude`; a `project` root registered after the working directory was mapped and allowed; and a stat and realpath-only `candidate` handle for `mapCwd` and for resolving path arguments. Opens refuse symlinks, FIFOs, devices and hard links and world-writable files. It never creates a directory (no `mkdir` anywhere in the plugin). C3 and C11 read through it. Folder-name mapping; listing by head and tail probe; streamed JSONL with a per-line cap and tolerant parsing; node table; read by offset. L0 leaf modules used by every layer: `format.js` (known line types), `paths.js` (credential-name patterns, segment validators) and `text.js` (`normalizeTitle`, control and bidi stripping, UTF-8-safe truncation: the one definition). | v1 | transcript-reader, transcript-format |
| C2 | Context reconstruction | `context.js` | `selectChain` over the node table returns a `ChainSelection` (its `plan` is the model's `ContextPlan`): stop at the latest compaction; summary, preserved segment, post-summary chain (`Verify` V1). Apply size budget. | v1 | context-reconstruction |
| C5 | Normalizer | `normalize.js`, `model.js`, `fence.js`, `result-parts.js`, `redact.js` | Raw line to `Entry`: classify, merge the lines of one API message by `message.id`, drop, truncate, pair tool calls; convert `tool_reference` and `document` result parts to text (the model has only Text and Image); keep a plain human-looking line without `origin` and `turnOrigin` as a fenced `user-unclassified` notice; check image type (png, jpeg, webp, gif) and magic bytes; mask secret shapes (`redact.js`, `redact.mode` `mask` or `warn`, fixed pattern table, counts only in diagnostics); count `hook-blocked`; produce and validate `NormalizedSession`; label authority. `fence.js` stays here and is called by C6 for every non-user text. | v1 | transcript-format, context-reconstruction, tool-mapping (`result-parts.js`) |
| C3 | Instructions and settings loader | `instructions.js`, `settings.js`, `agents-skills.js` | `mapCwd` decides the working directory **once, at import** from the recorded cwd, the path map, the user's choice and the allowed roots; the result is written to the Session header and every later consumer takes it from there. `loadPack({cwdLocal, config}, seam)` expands `CLAUDE.md` `@` imports, loads settings permissions as plain data (`deny` and `ask` rules only; ignored keys are counted by a closed name list, never echoed), lists `.claude/agents` and `.claude/skills` as data for display, and exposes the previewed skill names per agent (`exposeSkills`). Reads files only through C1's seam. Never renders what `dsh-agent-instructions` already renders. | v1 | instructions-and-settings |
| C4 | Tool mapping | `toolmap.js`, `toolmap-table.js` | Table from every Claude tool seen to a DSH tool, argument map or disposition (`mapCall`, `mapResult`, `classify`, `unavailable`, `toolNotes`, `dshToolFor`, `displayName`); render unavailable-tool notes. | v1 | tool-mapping |
| C6 | Session import | `seed.js`, `import.js` | Model to header and events; pairing and validation; write through `sessionPersistence`; attach to the Workspace; warm the projection cache. Creates no directory: a missing cwd is refused (`cwd-missing`). Runs only inside C11's import gate. | v1 | session-import |
| C7 | Continuation marker and ids | `continuation.js` | Deterministic Session id from the transcript id; marker encode and decode (the marker carries a `rules` field and no cwd); "already imported" detection. | v1 | session-import |
| C9 | Instruction delivery | `deliver.js`, `notice-template.js` | Seed notice text; the `agent/created` listener and the `systemPrompt.context` provider gated on the marker; `isContinued(agent)` and `continuation(agent)` (the per-Session cache read by C8). The provider never re-maps the cwd. | v1 | session-import, instructions-and-settings |
| C11 | Tools and slash command | `index.js`, `commands.js`, `service.js`, `copy.js`, `codes.js` | Model-facing tools and one command over one shared service (`createService(ctx, config)`: `list`, `preview`, `import`); the **import gate** (admission, per-transcript lock, global import budget and reservation) is owned here and is the only caller of C6; user-facing text constants keyed by id (`copy.js`); the registry of error and warning codes that every component registers into (`codes.js`); preview, confirm, errors. | v1 | ui |
| C12 | Config | `config.js` | `normalizeConfig(raw) -> {config, warnings}`; no schema export without an import; writes nothing. The keys are the single union table in `specs/ui.md` section 5 (namespaced `store.*`, `reader.*`, `limits.*`, `context.*`, `instructions.*`, `roots.*`, `redact.*`, `import.*`, `delivery.*`, `toolMap.*`, `policy.*`, `ui.*`, `links.*`, `hooks.*`); this document references the table and does not copy it. Each key's semantics belongs to one spec. | v1 | ui |
| C8 | Hook policy | `hooks.js` | v1: manual fallback text only. v1.1: restrict-only enforcement, a `tools/pre-execute` listener (`deny` for deny rules, `ask` for ask rules; under approval policy `never` an `ask` is a deny) plus a `ctx.tools.guard` for denies that must survive listener order, only for Sessions that carry the marker, with rules from the pack of the Session's header cwd (`policy.enforceProjectRules`). v2: three generic, owner-configured blocking gates (a stop gate, a cost-justification gate, a model-policy gate). | v1 text, v1.1 enforcement, v2 gates | hooks-policy |
| C10 | Linked-session graph | `links.js` | Rebuild `local_<id>` to uuid links from transcripts; map to subagent seeds. v1 only reads and reports. | v2 | linked-sessions |

```text
Layers (may depend on lower only):
  L5 surface        C11, C12
  L4 DSH adapters   C6, C7, C9, C8, C10
  L3 policies       C3, C4   (C3 reads files only through C1's seam)
  L2 model          C5 (model.js is the contract)
  L1 pipeline       C2
  L0 filesystem     C1  (store-fs.js: the only read seam; paths.js, text.js, format.js: leaf modules)
```

![Layers and components](diagrams/svg/claude-sessions-components.svg)
Source: [claude-sessions-components.puml](diagrams/src/claude-sessions-components.puml).

![DSH services each component uses](diagrams/svg/claude-sessions-dsh-services.svg)
Source: [claude-sessions-dsh-services.puml](diagrams/src/claude-sessions-dsh-services.puml).

![Import states](diagrams/svg/claude-sessions-import-states.svg)
Source: [claude-sessions-import-states.puml](diagrams/src/claude-sessions-import-states.puml) (owned by session-import).

![Trust boundaries](diagrams/svg/claude-sessions-trust-boundaries.svg)
Source: [claude-sessions-trust-boundaries.puml](diagrams/src/claude-sessions-trust-boundaries.puml) (owned by the threat model).

### 4.2 Control and data flow (import)

![Import sequence](diagrams/svg/claude-sessions-import-sequence.svg)
Source: [claude-sessions-import-sequence.puml](diagrams/src/claude-sessions-import-sequence.puml).

1. **List.** C1 probes the head (first lines) and tail (last bytes) of each transcript in the store folder mapped from the
   workspace or the configured prefix; no full scan. Returns title, recorded cwd, last activity, size.
2. **Scan.** C1 streams the chosen file once and keeps a node table `{uuid, parentUuid, type, offset, length, flags}` only; no bodies.
   A line over the cap is recorded as skipped and counted, never loaded. If the file size changes during the scan the model is marked
   `source.stable = false` (live session, VF).
3. **Select.** C2 walks from the last conversational node to the latest compaction boundary, adds the preserved segment and the
   chain after the summary, applies the budget, and returns an ordered list of offsets.
4. **Normalize.** C5 reads those offsets, merges the lines of each API message, builds `Entry` values and the `NormalizedSession`. All tool pairing is repaired here.
5. **Preview.** C11 shows the folder key, title, counts (including dropped tools, masked secrets and `user-unclassified` notices), the mapped cwd (decided here, once, by C3 `mapCwd` against the allowed roots, or chosen by the user), the size, the instruction sources found, and the provider and model route that will see the text (read from `ctx` at call time). Nothing is written.
6. **Confirm** (user action; see 7.2), then **import gate and seed.** C11 admits the import (lock, global budget); C6 checks the id across all project directories (section 10), maps entries to events through C4 and C7, runs `ctx.sessions.prepare` to validate,
   writes through `sessionPersistence`, attaches to the Workspace, warms the projection cache (fail-soft). A missing cwd is refused (`cwd-missing`); the plugin creates no directory.
7. **Continue.** The user opens the new Session; DSH resumes it. C9's provider reads the marker and delivers the instruction pack for the header cwd (it never re-maps).
   The plugin never starts the agent itself.

### 4.3 Interfaces between components

All are plain functions over plain data; each is covered by a unit test named in the spec that owns it. **The signatures below are the contract and equal what the specs say** (the earlier shorthand `mapCall(name, input)` and `service.list/preview/import(ctx, request)` are retired). Types and error codes live in the owning spec.

| Interface (owner) | Signature | Rule |
|---|---|---|
| Read seam (C1, transcript-reader) | `createSeam(...)` with roots `store`, `userClaude`, `project`, and the `candidate` handle (stat and realpath only) | The only importer of `node:fs` under `src/`; loaders receive it as a parameter and name a root on each call. |
| Store (C1) | `createStore({seam, config, now}) -> Store`; `Store.list`, `Store.resolve`, `Store.scan(ref, opts) -> TreeIndex`, `Store.readLine(ref, node)`, `Store.readSidecar` (refused unless `reader.readSidecars`) | Refs are `{folderKey, transcriptId}`, never paths; every call re-checks the allowlist; no absolute path leaves C1. |
| Reconstruction (C2) | `selectChain(tree, opts) -> Result<ChainSelection>`; `ChainSelection = {plan: ContextPlan, picks, warnings}` | Pure and deterministic over the node table. `ContextPlan` is the model field (6.1); `ChainSelection` is the function result. |
| Normalizer (C5) | `buildModel(store, ref, tree, selection, opts) -> Promise<Result<NormalizedSession>>`; `validateModel(model)`; `fence(kind, text, meta)`; `redact(text, mode) -> {text, counts}` | Output passes `validateModel`; no throw on unknown line types; `fence` and `redact` are pure; `fence` is called by C6. |
| Instructions (C3) | `mapCwd({recorded, relocated, pathMap, allowedRoots, userChoice, fallbackCwd, userDir, storeRoot}, seam) -> Result<CwdPlan>` (once, at import); `loadPack({cwdLocal, config}, seam) -> Promise<Result<InstructionPack>>`; `exposeSkills(agent, names, cwdLocal)` (the previewed skill names are listed in the seed notice); `matchRule(rule, call, ctx)` (pure; callers pass already-resolved paths) | `InstructionPack = {cwdLocal, projectRoot, sections[{origin, kind, relPath, text, bytes, truncated}], skippedDsh[], permissions{deny, ask, allowIgnored}, ignored[{source, key, reason, count?}], agents[], skills[], warnings[{code, count}]}`; plain data; no event, matcher or command text anywhere; `cwdLocal` comes from the Session header. |
| Tool map (C4) | `mapCall(use, ctx) -> CallMapping`; `mapResult(mapping, blocks, isError, config) -> ResultMapping`; `classify(name)`; `unavailable(stats, opts) -> text`; `toolNotes(stats)`; `dshToolFor(claudeTool)`; `displayName(name, n)` | Pure; never throws; never executes; `dshToolFor` is display data and never grants authority. |
| Seed and import (C6) | `toSeed(model, {sessionId, cwdLocal, pack, toolInfo, images, nowMs, config}) -> {header, events, stats}`; `validateSeed`; `importSession(ctx, services, request, {signal}) -> Result` | Events contiguous from seq 0, balanced, lossless JSON, turns closed; `importSession` is called only by `service.import` inside the gate. |
| Marker (C7) | `sessionIdFor(transcriptId, n)`; `markerOf(model, {importedAtMs, rules}) -> {v, transcript, importedAtMs, schema, mode, entries, dropped, bytes, stable, rules}`; `markerLine`; `readMarker(text)` | The marker carries counts and a `rules` switch (`on` or `off`), no content and no cwd; a missing `rules` reads as `on`. |
| Delivery (C9) | `noticeText(model, info)`; `rulesText()`; `registerDelivery(ctx, services) -> disposer`; `isContinued(agent) -> Marker or undefined`; `continuation(agent) -> {text, marker, rules, cwdLocal, projectRoot}` | `isContinued` and `continuation` live here because they read a live Session; C8 and C10 call them. |
| Service (C11) | `createService(ctx, config) -> {list(request), preview(request), import(request)}` | The one module behind the tools and the command; `import` is the only caller of C6 `importSession`. |
| Config (C12) | `normalizeConfig(raw) -> {config, warnings}` | Never throws; frozen result; unknown keys warn. |

DSH services used (all through `ctx`, D-S 1, D-A 4 to 7). v1: `sessionPersistence`, `workspaceRegistry`, `sessions` (`prepare` for validation), `sessionProjectionCache`
(optional, fail-soft), `attachments` (`saveImage`), `systemPrompt` (`context` and the guide `section`), `skills` (per agent: `agent.ctx.skills.register` at `agent/created`, only for Sessions that carry the marker and only when `skills.expose` is not `off`; no global provider), `tools` (`register`,
`get`, `guard`, and the `tools/pre-execute` event whose `ask` decision is the only route to the approval service; the plugin never calls approval itself), `commands`, and the `agent/created` event.
v2 only: `subagents` (and the events of hooks-policy). Not used: `connection` (no HTTP route in v1) and `configEditor` (the plugin writes no settings). Compatibility rule: `apply` checks every required service
and the Session format version that the seed writes (the specs probe it with a `ctx.sessions.prepare` canary plus the declared DSH range, because plain JavaScript cannot read DSH's constant; SI-V1); on a mismatch the tools
register but answer `unsupported-dsh` without touching the store. The DSH version range is declared in `package.json` (V9).

## 5. Cross-cutting rules (every component)

1. **Untrusted data.** Every string from a transcript, instruction file, settings file or agent definition is data. It enters model context
   only inside a labelled fence (C5 `fence.js`) and with `authority: 'none'` unless it is a human-authored prompt.
2. **Errors.** Functions return typed results `{ok: true, value}` or `{ok: false, code, message}`; codes are stable strings; messages never
   contain transcript text or absolute personal paths. Bad lines and skipped types are counts keyed by line type.
3. **Logging and privacy.** The plugin logs codes and counts only; masked text is never logged. Previews and approval text show the folder key, title, counts, the mapped cwd and the provider and model route, not bodies.
4. **Limits (config, defaults in the specs).** Line cap, file cap, entry count, total entry bytes, tool-result bytes, scan time budget with an
   `AbortSignal`; every limit failure is a typed error with a recovery hint.
5. **Streaming.** Whole-file loads are forbidden; the reader exposes only streams and offset reads.
6. **Concurrency.** One import gate (admission, a per-transcript lock and a global import budget) owned by C11; a transcript that changed during the read is marked unstable and the user is told.
7. **Style.** Plain JavaScript, small modules, pure logic under `node --test`, registrations inside `apply` as effects, no `@deepseek-ai/*` import.

## 6. The normalized session model (contract)

`NormalizedSession` is the one contract between C1/C2/C5 (producers) and C3, C4, C6, C9, C10, C11 (consumers). It is a plain
JSON-clean object (no `undefined`, no non-finite numbers, no class instances) and is never persisted in v1 (D2).

### 6.1 Shape

```text
NormalizedSession
  schemaVersion  string          "1.1"  (major.minor)
  source         SourceInfo
  identity       Identity
  context        ContextPlan
  entries        Entry[]         the active context, in model order, bounded
  tools          ToolStat[]      every tool name seen in the active context, with counts
  links          LinkRef[]       v1: filled when found, never acted on; v2: input to C10
  diagnostics    Diagnostics

SourceInfo
  transcriptId   string          uuid taken from the file name
  storeKey       string          store folder name (not an absolute path)
  byteLength     int >= 0        size at scan start
  mtimeMs        int >= 0
  stable         boolean         false if size or mtime changed during the scan
  linesRead      int >= 0
  linesSkipped   { [lineType]: int }   unknown, oversized or bad lines, by type ("bad" for unparseable)
  clientVersions string[]        Claude Code versions seen in the chosen chain, sorted

Identity
  title          string | null   normalized, at most 80 UTF-8 bytes (since 1.0)
  titleSource    "custom-title" | "agent-name" | "last-prompt" | "none"
  agentName      string | null
  mode           string | null   Claude's `mode` line value, matching ^[a-zA-Z-]{1,32}$; optional, since 1.1; informational only, never applied
  cwdRecorded    string | null   latest recorded working directory (original machine); never mapped here
  cwdRelocated   string | null   value of a `relocated` line if present
  models         string[]        model ids seen
  firstAtMs      int | null
  lastAtMs       int | null

ContextPlan
  mode           "compacted" | "whole"
  summaryEntryId string | null
  compaction     { trigger: string|null, preTokens: int|null, postTokens: int|null } | null
  spliceBasis    "inferred"      always "inferred" until Verify is cleared
  preservedCount int >= 0
  postCount      int >= 0
  interruptedTail boolean        last turn had a call without a result
  truncation     { entriesDropped: int, bytesCut: int, reasons: string[] }

Entry   (discriminated by kind; common fields: id string unique, tsMs int|null)
  summary      { kind:"summary", text }
  user         { kind:"user", authority:"user", blocks: (Text|Image)[] }          a line with origin.kind and turnOrigin both "human" only
  assistant    { kind:"assistant", model: string|null, blocks: (Text|Reasoning|ToolUse)[] }   one entry per API message: lines with one message.id are merged, blocks ordered
  tool_result  { kind:"tool_result", callId, isError: boolean, synthetic: boolean,
                 blocks: (Text|Image)[], truncated: {originalBytes:int}|null, sidecar: string|null }
               (`tool_reference` and `document` parts of a result are converted to Text by C5; the model has only Text and Image)
  notice       { kind:"notice", authority:"none", noticeKind: "peer-message"|"user-unclassified"|"system-reminder"|"other", text }
               (every kind is a produced line class; `user-unclassified` is a plain, non-meta, non-tool-result user line that has neither `turnOrigin` nor `origin`)

Block
  Text       { type:"text", text }
  Image      { type:"image", mediaType, bytesBase64 | null, omitted: boolean }
  Reasoning  { type:"reasoning", text }            dropped by default; present only if config includes it
  ToolUse    { type:"tool_use", callId, name, input: object }    name is the original Claude name

ToolStat   { name, calls: int, mapped: "map"|"note"|"unsupported"|"unknown" }   `mapped` filled by C4, "unknown" until then
LinkRef    { localId: string|null, claudeId: string|null,       localId is null for continued-in and derived-from (they are line types that give only uuids)
             via: "reminder"|"side-notes"|"continued-in"|"derived-from",
             asserter: "parent-reminder"|"child-head"|"continued-in"|"derived-from",   who claimed the link (since 1.1)
             ambiguous: boolean, nameHint: string|null }       at least one of localId, claudeId is non-null
Diagnostics{ warnings: [{ code, count }] }       codes only, no text (for example `hook-blocked`: the count of hook_blocking_error attachment lines; `notice-dropped:<kind>`; `sidecar-skipped`; `secret-masked:<class>`)

The graph relations of linked-sessions (`resumed`, `parent-reported`) are builder concepts derived from `LinkRef` values; they are not model fields.
```

### 6.2 Invariants (checked by `validateModel`, each has a test)

1. `entries` is ordered; ids are unique; `summary`, if present, is the first entry and appears once.
2. Every `ToolUse.callId` has exactly one later `tool_result` with the same `callId`, adjacent in order after the assistant entry
   (other tool results of the same step may sit between). Missing results are synthesized with `synthetic: true, isError: true`;
   results without a call are dropped and counted (`orphan-result`). DSH rejects unbalanced history downstream (D-S 2).
3. `authority: "user"` appears only on entries classified as a human prompt. Everything else is `"none"` or a non-user entry.
   The seed (C6) may use the DSH user role for `authority: "user"` entries and for the plugin's own seed notice and summary checkpoint, which carry `source.kind` `claude-sessions`; every other transcript-derived text is fenced quoted data (notices are `user/message` events only because DSH has no other role for injected text, and their authority stays none).
4. Model fields that name files (`storeKey`, `sidecar`) are store-relative; no absolute path of this machine is stored in the model.
   Text that came from the transcript is carried unchanged and stays data.
5. Sizes: each block and the sum respect the config limits; cuts are recorded in `context.truncation`.
6. All numbers are safe integers; all text is valid UTF-16 without lone surrogates and without NUL.
7. `tool_result.blocks` hold only Text and Image; every `LinkRef` has a non-null `localId` or `claudeId`; an `assistant` entry's `id` is the API message id, unique among entries.

### 6.3 Versioning and compatibility rule

- `schemaVersion` is `major.minor`. Additive optional fields raise the minor. Removing a field, changing a type or meaning, or a new
  required field raises the major.
- Revision history: 1.0 was the first draft; **1.1** is the current draft: `identity.mode`, `LinkRef.asserter`, `LinkRef.localId` nullable, the `Entry.assistant` merge rule and the `tool_result` part conversion, and the notice kinds `peer-message`, `user-unclassified`, `system-reminder`, `other`. **The model is still unreleased, so changes made before the first release keep `schemaVersion` 1.1** (a change of the notice kinds is therefore not a bump); the first release freezes 1.1 and the rules below apply from then on.
- A consumer accepts any model with its own major and a minor at least the one it was written for, and ignores unknown fields.
  A different major is refused with the code `model-version`.
- Producers and consumers live in one package, so the rule is checked by one golden test: `test/model-contract.test.js` validates a
  frozen synthetic model for the current version and, after the first release, each older released one kept in `test/fixtures/models/` (no stored model exists, because the model is never persisted).
- The contract changes only by a small separate change that lists every consumer that must follow.

## 7. Trust boundaries (summary; detail in the threat model)

### 7.1 Fencing and authority

- A transcript `user` line is a human prompt only when `origin.kind` and `turnOrigin` are both `human` (verified-facts addendum F2; transcript-format 3.2 holds the full table). Peer messages, task notifications, host-injected reminders and scheduled
  wake-ups become `notice` entries. A plain, non-meta, non-tool-result line with neither `turnOrigin` nor `origin` (older Claude Code versions) is never a prompt but never vanishes: it is kept as a fenced, quoted `user-unclassified` notice (authority none, never the user role), counted, and the preview says so. Treating such lines as prompts is the rejected switch OD-8 (default off). Whether versions outside the corpus write both keys stays a `Verify` (V7).
- The summary is imported as a fenced block that begins with a notice that it is data written by another system and does not grant
  authority, and that restated Artifact content inside it is data (the summary itself says so, VF).
- Notices are fenced quotes; `</system-reminder>` and the fence delimiter inside text are escaped (precedent: D-A 1). Default `import.noticeKinds` is `["peer-message", "user-unclassified"]`; `system-reminder` and `other` are dropped and counted. Secret shapes are masked by default before any text reaches the Session (OD-2); images need an allowed type and matching magic bytes and are off by default (OD-3); reasoning blocks are off by default.
- Imported history never creates, approves or answers an approval, and never changes tool policy (D6).

### 7.2 Who may trigger what

- Listing and preview are read-only and may be called by the model. Import writes a Session and so requires explicit user confirmation, by one of two paths:
  (a) the model-called import tool goes through the DSH approval path (`ask`) and needs an unexpired preview token; under approval policy `never` (D-A 4) `ask`
  auto-rejects, so the model-called import is denied: fail closed. (b) The human-typed `/claude-sessions import <id> --yes` command is the confirmation path that
  needs no approval service; it is a human action (`Verify` UI-V3: a command handler is reachable only by human input). Subagent callers are refused.
- Access is limited to the owner principal for any HTTP route; v1 registers none.
- Reads are allowlisted and go only through C1's `store-fs.js` (INV-2, the only `src/` module that imports `node:fs`), rooted at `store`, `userClaude`, `project` (registered after the cwd was mapped and allowed) and the stat-only `candidate` handle: transcripts under the configured store, instruction files by exact name (`CLAUDE.md`, `AGENTS.md`, `settings.json`
  and `settings.local.json` reading only the `permissions` key, `agents/*.md`, `skills/*/SKILL.md`), and nothing named like a credential file. Tool-result sidecar files are not read in v1 by default (`reader.readSidecars` is false; OD-6).
- Path escape: every `@import` resolves with symlinks and must stay inside the project root or its ancestors up to the first allowed root, or the user Claude folder; import targets are limited to `.md`, `.markdown` and `.txt`; hidden directories are refused.
- Working directory: decided once at import. The mapped directory must exist, resolve through `realpath` and lie under an allowed root (`roots.allowedCwd`, default empty) or be an explicit user choice in the preview (counted as a root for that one import). `/`, the user's home and the user Claude folder are always refused. The plugin creates no directory (`cwd-missing` is refused; there is no `createMissingCwd`).

## 8. State ownership

One owner per stateful concept (state ownership rule, HD-0035). Searches ran on 2026-12-19 on the development box (`rg` is not installed; `grep -r` was used
for the commands shown). Where a row cites D-S or D-A, the fact comes from the digests of the installed DSH tree (`node_modules/@deepseek-ai/*`, 0.2.2-rc.5),
not from a fresh command. Repositories searched: the installed DSH tree and the sibling plugins in this repository (`plugins/dsh-delegation-models`, `plugins/dsh-token-balance`).

| Concept | Single owner | Readers and writers, interface | Existing equivalents searched (commands or paths, result) | Second owner: justification, merge plan, owner decision |
|---|---|---|---|---|
| Claude transcript (source of truth) | Claude Code, outside this plugin | C1 reads only, through `store-fs.js`; the sync script writes it, never DSH | `grep -rliE "\.claude\|claude-code" node_modules/@deepseek-ai/*/src`: only the bash sandbox, plugin catalog and two session-format migrations name it; none reads transcripts. `grep -rliE "claude\|transcript" plugins --include=*.js` over `plugins/dsh-delegation-models` and `plugins/dsh-token-balance`: no hit, so no sibling plugin reads Claude data. | none |
| Transcript index or cache | C1, and only if measurement requires it (v1: none) | C1 writes `<profile dir>/claude-sessions/index/<key>.json` (offsets only, mode 600); disposable | `plugins/dsh-delegation-models/src/state.js` keeps a profile-directory JSON state with atomic writes (different concept: policy state). D-A 7: `storageDomain` needs zod schemas, so it is not a plain-JS route; no per-plugin data API found. | none |
| Normalized model | C5 (`model.js`), in memory; consumed read-only | Produced per request; consumed by C3, C4, C6, C9, C10, C11 | `grep -rliE "transcript" node_modules/@deepseek-ai/*/src`: hits are unrelated (preset registry, runtime types, chat UI). No existing neutral transcript model in DSH. | none |
| Imported DSH Session | DSH `sessionPersistence` (log) | C6 creates once through `create/append/flush/close`; DSH resumes and appends afterwards | `dsh-deepseek-chat-import/src/importer.ts:555-575` is the precedent and the only Session writer found (D-S 1); C6 follows it and adds no second store. | none |
| Preamble and instructions | The seed notice lives in the DSH Session log; the instruction pack is derived each step from files by C3 and emitted by C9 through `systemPrompt.context` | C9 provider reads project files; DSH commits a snapshot only when text changes (D-S 4) | `dsh-agent-instructions` (D-A 1) loads `AGENTS.md`/`CLAUDE.md` by directory chain and owns that. C3 delivers only what it does not: `@` imports, `.claude/rules`, user-global Claude file. Overlap is removed by comparing against the same file chain and skipping a file DSH already rendered. | none (boundary: C3 never re-renders what `dsh-agent-instructions` renders) |
| Session-to-transcript link | The Session id itself plus the marker in the seed notice | C7: id = `claude-<transcriptId>` (suffix on re-import); `readMarker` reads the notice | `grep -nE "importedFrom\|externalId\|sourceId" dsh-session/src/types.ts`: none; `SessionHeader` has no free metadata (`types.ts:95-121`). Chat-import keeps none (random id). | none. A duplicate id in two project directories makes every later listing throw in the jsonl backend (`dsh-session-persistence-jsonl/src/index.ts:1163`); C6 runs a store-wide id check (`persistence.stat`, fallback `list`) before `create` (V6, `Verify` SI-V7: `stat` is store-wide). |
| Plugin config | The plugin row in `cordis.patch.yml` (DSH) | C12 `normalizeConfig` reads the `config` argument; nothing writes it (no `configEditor` use); one union key table, `specs/ui.md` section 5 | `references/configuration.md` (D-A 7); `dsh-delegation-models` keeps profiles in its own state file, which is plugin state rather than row config. This plugin has no mutable state to put there. | none |
| Continuation record | The seed notice and marker (in the Session); the owner's own project notes are outside the plugin (Q2) | C6 writes the notice at import; the plugin produces a "continuation summary" text for the user to record elsewhere; it writes no file outside the Session | D-S 4: `appendPluginRecord` is reserved for DSH experimental packages, so it is not used. No continuation concept exists in DSH. | none |
| Linked-session graph (v2) | C10, derived on demand from transcripts | C10 builds in memory; continuable children are DSH subagent Sessions owned by `dsh-subagent` | D-A 3: `dsh-agent-team` adds only a shared task board; no graph. The desktop registry is the real owner of the mapping and is not synced (VF, Q4). | none |
| Per-Session continuation cache (marker, header cwd, rules, rendered pack) | C9 (`continuation(agent)`), in memory, derived from the Session and files, refreshed at `agent/created` | C8 reads the compiled rules in its `tools/pre-execute` listener and guard; C10 reads the marker | `ctx.tools.guard` and `restrict` (D-A 4) hold rules for the caller; C8 registers one listener and one guard. No other plugin in this repository restricts tools. | none |
| Import gate (admission, per-transcript lock, global import budget and reservation) | C11, in memory | `service.import` acquires it; C6 runs only inside it and never acquires; released after `close` | `dsh-delegation-models/index.js` holds Session state in module Maps; same pattern, different concept. | none |
| Title normalization (`normalizeTitle`) and shared text helpers | `text.js` in C1 (L0), one definition | C1, C5, C6 and C11 call it; nobody redefines it | It was drafted in three specs; this is the merge. `grep -n "normalizeTitle" specs/*.md` (2026-12-19): transcript-reader and context-reconstruction name `text.js` as the one definition; every spec now names `text.js` (C1) as the one definition. | none |
| Credential-name patterns and path segment validators | `paths.js` in C1 (L0) | C1 and C3 import it | Moved to C1 because the reader needs it first. | none |
| Copy of DSH's own instruction-file settings (`instructions.dshNames`, `instructions.dshMaxBytes`) | DSH `dsh-agent-instructions` owns the real values; the plugin keeps a read-only mirror in its config | C3 uses the mirror only to avoid delivering a file that DSH already renders (`skippedDsh`) | D-A 1: the DSH candidates are `AGENTS.md`, `CLAUDE.md` and their local overlays, `maxBytes` 65,536 from the base profile. No plain-JS API for the effective values was found (V12). | A second copy exists only because DSH exposes no runtime read. Not synchronized automatically: the preview lists `skippedDsh` so a user sees what was skipped; drift at worst delivers a file twice or skips one DSH dropped for its own budget, and never changes a permission. Limitation documented; owner decision not needed (display-only effect). |
| Redaction pattern table | `redact.js` in C5, a constant | C5 applies it; counts go to diagnostics | `grep -rliE "redact\|secret" node_modules/@deepseek-ai/*/src` found DSH's own credential service, not a reusable text filter (context-reconstruction 5a). | none |

## 9. Domain checklist

| Item | How the design satisfies it |
|---|---|
| One owner and one responsibility per component | Section 4.1 table; one file group per component. |
| Versioned contract and compatibility rule for each cross-repository interface | The Claude transcript format is an external, unversioned input: tolerance policy plus counted skips (C1/C5) and a corpus-derived synthetic generator. DSH is the other interface: service checks and a `ctx.sessions.prepare` canary at `apply` for the Session format (section 4.3, SI-V1). The internal model is versioned (6.3). |
| Shared data has one source of truth; sync and conflict rules | Transcript stays the source; no copy persisted in v1. The two-way sync is newer-wins: write-back is refused (Q2) so no race is created by us; live transcripts are read as a snapshot and marked unstable if they change. |
| Build, release, test ownership per repository | This repository owns code, tests, changelog and release. DSH is a consumer dependency (no code from it). The owner's project notes system (outside this repository) holds review records and continuation notes. |
| State ownership | Section 8. |

## 10. Failure modes and recovery

| Failure | Detected by | Behaviour and recovery |
|---|---|---|
| Transcript missing, unreadable, or outside the allowlist | C1 | Typed error `not-found` or `denied`; nothing written. |
| Oversized line, bad JSON, unknown type | C1/C5 | Skip and count; the model records `linesSkipped`; import proceeds if the active chain is intact. |
| Broken chain (dangling parent in the chosen segment) | C2 | Stop at the break, record `chain-break`, mark `context.mode` and warn; user may import the shorter tail or cancel. |
| No compaction in a huge session | C2 budget | Keep the newest entries that fit the budget, always whole turns, record `truncation`; the notice says older history exists. |
| File changed during the scan | C1 | `stable: false`; the preview says so; re-scan on confirm. |
| Last turn interrupted (call without result) | C5 | Synthetic error result; Session turns closed; DSH would also repair (D-S 2). |
| Recorded cwd unmapped, outside the allowed roots, or missing locally | C3 `mapCwd` and C6 | `cwd-unmapped`, `cwd-not-allowed` or `cwd-missing`: the user adds a path-map entry, chooses a directory in the preview, or creates the directory and repeats. The plugin never creates a directory (D-S 5: a missing cwd would fail every prompt assembly). |
| Session id already exists anywhere in the store | C6/C7 store-wide check before `create` | Report "already imported" with the id; offer a re-import with a suffix; never overwrite. The check is a prevention, not a report: the JSONL backend throws on every listing if one id exists in two project directories (V6). |
| `Session` validation rejects the seed | C6 via `ctx.sessions.prepare` | Nothing was written (validation precedes `create`); error `invalid-input` naming the event index and rule, no content. |
| Failure after `create`, before `flush` | C6 | Best effort `close`; no removal API was found (V8, SI-V10), so the error `persist-failed` names the Session id for the user to delete; a repeated import sees the orphan through `stat` and answers `alreadyImported` with `verified: false`. |
| Import gate busy or over budget | C11 | `busy` (retry later) or `too-large` (smaller window); nothing written. |
| Provider rejects foreign names or blocks | D5 (rewritten or textual) | Tool traffic never reaches the provider with foreign names. |
| Marker unreadable by the context provider | C9 | Seed-notice-only delivery (D3 fallback) and a visible warning in the notice. |
| DSH version mismatch | `apply` | Tools answer `unsupported-dsh`; no store access. |
| Approval policy `never` auto-rejects a model-called import | C11 | Import by tool denied, list and preview still work; the user imports with the typed `/claude-sessions import <id> --yes` command. |
| Plugin unloaded mid-import | `ctx` effect disposal, `AbortSignal` | Abort before `create`, or leave the Session for deletion. |

## 11. Validation plan

All checks run without a live harness and without real data.

| Check | Command | Done when |
|---|---|---|
| Unit and golden tests | `cd plugins/dsh-claude-sessions && node --test` | All pass; each acceptance criterion names its test file. |
| Synthetic fixture generator | `node test/fixtures/make-transcript.js --out <tmp>` (part of P2a spec) | Produces transcripts with every line type, drift variants, compaction with preserved segment, an interrupted tail, oversized and bad lines; contains no real text. |
| Model contract | `test/model-contract.test.js` | Invariants 6.2 hold for generated models; old-version fixtures still accepted. |
| Hostile input | `test/hostile-*.test.js` | Path traversal in `@import`, cycles, symlink escape, huge line, deep JSON, NUL and bidi text, injected instructions in notices: none changes policy, role, or tool calls. |
| No replay | `test/no-replay.test.js` | A seed containing every mapped tool call produces no `tool/call` that is not followed by its recorded result; the plugin registers no listener that executes history. |
| Read-only store | `test/store-readonly.test.js` | Static check: `store-fs.js` is the only module under `src/` that imports `node:fs`, and it references no write API or `mkdir`; runtime check with an instrumented fs: no write or open-for-write on any seam root across list, scan, import. |
| No credential access | `test/allowlist.test.js` | Names matching the credential patterns are refused in every loader. |
| No process | `test/no-spawn.test.js` | Static check that no module imports `child_process`; acceptance wording: no `claude` process is created by or beneath the DSH process tree. |
| Session validity | `test/seed.test.js` | `toSeed` output satisfies the D-S 2 rules (contiguous seq, closed turns, pairing, non-empty ids, lossless JSON); with a fake `sessions.prepare` mirroring `Session.create`. |
| Scale | `node test/scale.js` (manual, synthetic 450 MB file) | Peak memory stays within the stated bound; scan time recorded. |
| Live evidence | Install in a test profile, run list/preview/import on a synthetic transcript, open the Session | The Session shows the title, cwd and summary; a prompt reaches the model. Marked unverified if no live harness is available. |

Hosted CI is not needed: Linux local runs cover everything above.

## 12. Migration and rollout

Not a migration of existing data: a new plugin. Order, each step independently testable:

1. **Contract wave.** `model.js`, `fence.js`, the fixture generator and `model-contract.test.js` (small, serialized; later work depends on it).
2. **Reader wave (parallel).** C1 + C2 + C5; C3 + C4 (they consume only the model).
3. **Import wave.** C6, C7, C9 against fakes for DSH services, then one live check.
4. **Surface wave.** C11, C12, changelog, root README row.
5. **v1.1.** Restrict-only settings enforcement (C8).
6. **v2.** C10 and blocking hooks (Q1, Q3), only after an owner go-ahead for the wave.

Rollback: uninstall the bundle; imported Sessions remain normal DSH Sessions and can be deleted from DSH.
The wave plan is [plan.md](plan.md); it elaborates this section and changes no design decision.

## 13. Decision records to write

The repository has no decisions folder yet; these are drafted for `docs/claude-sessions/decisions.md` (or the repository's chosen format).

| Id | Decision | Consequences |
|---|---|---|
| DR-01 | Continue by importing a stored DSH Session in lite form (summary checkpoint plus active tail). | Reproducible, resumable, bounded memory; no compaction card in the UI; pre-summary history is not in the Session and the notice says so. Faithful form is a later opt-in. |
| DR-02 | The normalized model is an in-memory, versioned contract; no persisted copy or index in v1. | No second copy of private text; re-scan cost per import; a derived offsets-only cache allowed later without a contract change. |
| DR-03 | Instructions are delivered by a seed notice plus a marker-gated `systemPrompt.context` provider that supplements `dsh-agent-instructions` (never duplicates it). | Survives resume and compaction; reads the marker through `AssembleContext.agent` (V3 cleared); fallback is notice-only. |
| DR-04 | v1 surface is tools plus one slash command over one service; no Host Remote or Client slot. The typed command with `--yes` is the confirmation path under approval policy `never`. | Pure JavaScript, no internal-marker hack; less discoverable; picker revisited later; the threat model must accept the command path (ui.md question 3). |
| DR-05 | Strictly read-only access to the Claude store and no write-back; the continuation is recorded outside the transcript. | No sync race; no "already continued elsewhere" marker on the Claude side. (Depends on Q2.) |
| DR-06 | Imported permissions can only restrict; hook entries and `env` from settings are never executed, stored or echoed. Agent and skill frontmatter (`tools`, `model`, `hooks`, `allowed-tools`) is display data only. | A cloned repository cannot grant authority; Claude `allow` rules do not carry over. |
| DR-07 | History tool calls are rewritten to DSH names or fenced as text, and are never executed. | Pairing stays valid; the model sees mapped names; unmapped tools are explained, not offered. |
| DR-08 | The deterministic session id `claude-<transcriptId>` carries the link; no second registry. | Idempotency without state; a store-wide id check before `create` is mandatory (V6, SI-V7). |
| DR-09 | `store-fs.js` is the single read seam (roots `store`, `userClaude`, `project`, and a stat-only `candidate` handle) and the only `src/` module importing `node:fs`; no directory is ever created. | One place to enforce the allowlist and test read-only behaviour (INV-2); C3 and C11 depend on C1 for file access. |
| DR-10 | The working directory is decided once, at import, and lives in the Session header; later consumers never re-map. Allowed roots are explicit (`roots.allowedCwd`, default empty). | A resumed Session resolves the same tree as the import; each import needs an explicit choice until roots are configured (OD-1). |
| DR-11 | Secret shapes are masked by default and images and reasoning are off by default; sidecars are not read. | Less disclosure to the model provider; possible loss of useful text; all four are config switches (OD-2, OD-3, OD-6). |

## 14. Owner decisions needed (Q1 to Q5 and OD-1 to OD-8)

Listed once. The design follows each recommended default and keeps the alternative cheap (a config value or one component). None is decided here. Each is `Owner decision pending`.

| Id | Question | Recommended default | Cost of the alternative |
|---|---|---|---|
| Q1 | v1 scope: single session, or orchestrator plus linked sessions? | Single session. The model already holds `links`, so v2 adds C10 without a contract change. | Pulling C10 into v1 adds the subagent provider, id resolution (9 of 14 measured) and the loss of 5 unresolvable links. |
| Q2 | Write-back to the transcript? | Never; record the continuation in the seed notice and in the owner's own project notes. | Write-back needs a write path, a two-way-sync race analysis and a threat-model change; the read-only seam would have to be split. |
| Q3 | Hook emulation? | Only generic, owner-configured blocking gates (a stop gate on a measured amount of change, a cost-justification gate on delegation briefs, a model-policy gate on review delegations) in v2; v1 documents a manual fallback. | Earlier emulation needs C8 code and the opt-in policy before the import is proven; DSH events exist (`tools/pre-execute`, `agent/turn-stopping`, D-A 4). |
| Q4 | Desktop registry? | Transcripts only in v1. | Syncing the registry needs a change to the sync script outside this repository and a confirmed location (V11). |
| Q5 | Tools without an equivalent (Artifacts, Claude Browser, Monitor, computer-use, iOS simulator)? | Disable and explain in the continued session's notice. | Stubs would need fake results; a later mapping needs a DSH equivalent that does not exist. |
| OD-1 | Default allowed roots for the mapped working directory (T-31, config `roots.allowedCwd`). | Empty: every import needs an explicit user choice in the preview; roots are configured explicitly. | Default roots skip a prompt but trust the path map more. |
| OD-2 | Secret-shape masking at import (T-14, `redact.mode`). | `mask` by default, counts reported; `warn` stays an option. | Warn-only copies secret-shaped text into the Session log and to the model provider. |
| OD-3 | Defaults for images and reasoning blocks (T-14, T-19; `import.keepImages`, `import.includeReasoning`). | Both off. | Images and reasoning raise size and disclosure; reasoning carries signatures DSH cannot verify. |
| OD-4 | Optional OS-level read-only mount of the Claude store (R-9). | Document it; the owner decides. | Enforcing it needs a host change outside this repository. |
| OD-5 | Bounded excerpt of the last human prompt in the preview (T-18). | Counts and title only; an excerpt only on an explicit user action and never into the model. | An always-on excerpt puts transcript text into the model through the tool result. |
| OD-6 | Read tool-result sidecar files (`reader.readSidecars`)? | Off: a pointer result is imported as its in-line text plus a counted `sidecar-skipped`. | On gives fuller tool output but reads larger, less-reviewed files (threat model AC-05). |
| OD-7 | Expose Claude skills to DSH (`skills.expose`)? | `imported`: only for Sessions that carry the marker. | `always` exposes them in every Session; `off` hides them. |
| OD-8 | Treat user lines without `turnOrigin` and `origin` as prompts? | Off (rejected switch): they stay fenced `user-unclassified` notices. | On could let injected text act with user authority in older transcripts. |

## 15. Register of `Verify` markers

Every numbered marker of every document, by id, with its owning document and how it is cleared. A marker is cleared only with a cited primary source or a recorded live check; "retired" means the id is no longer used. Evidence tags: **read** = read the named DSH source or documentation; **live** = a check in a running test profile with a synthetic transcript; **census** = the key census scripts over a local corpus (aggregate output only); **owner** = needs the owner or a host outside this repository.

| Id | Owning document | Marker | How to clear |
|---|---|---|---|
| V1 | architecture | Splice order (summary, preserved segment, post-summary chain) is inferred from parent links and the summary's closing sentence, not from Claude Code source (`spliceBasis: "inferred"`). | Compare the first model request of a real compacted session with the plugin's output on an equivalent synthetic fixture, run by the owner on the other machine; or Claude Code documentation. |
| V2 | architecture | Whether the DeepSeek adapter accepts foreign tool names or ids. Not relied on: D5 rewrites or textualizes. | Live: send a seed with an unknown tool name; or retire the marker because the design never sends one. |
| V3 | architecture | **Cleared** for the read path: a plain-JS context provider reads the Session marker through `AssembleContext.agent` (`dsh-agent/src/runtime-types.ts:19-21`; same read in `dsh-delegation-models/index.js:168`). The remainder is SI-V13, SI-V14, SI-V15. | Cleared (read). |
| V4 | architecture (also UI-V1) | Mounting a sidebar picker from plain JS without the TypeScript decorator. | Read: DSH documents a plain-JS Remote contract; until then the picker stays model-driven. |
| V5 | architecture (also SI-V11) | Session log size and event-count limits. | Live: scale import at the configured caps; read the storage contract. |
| V6 | architecture | Duplicate session id in two project directories makes listing throw (`dsh-session-persistence-jsonl/src/index.ts:1163`, **read, established**). Open part: SI-V7. | See SI-V7. |
| V7 | architecture | Cleared for the observed Claude Code versions by verified-facts addendum F2 (`origin.kind` and `turnOrigin` both `human`). Open: versions outside the corpus. | Census: key census at each Claude Code version bump; older lines already fall back to `user-unclassified`. |
| V8 | architecture (also SI-V10) | Cleanup of a half-written Session after a failed `create`. No removal API found. | Read: `sessionPersistence` surface; live: fault injection after `create`. |
| V9 | architecture | `package.json` field that declares the DSH version range. The plugin manager names `engines.dsh`, else DSH peer dependencies. | Read: the `plugin-development.md` reference of the installed dsh-doc skill. |
| V10 | architecture (also SI-V2) | The persisted-schema reader accepts a custom `source.kind` on a user message. | Live: import, restart DSH, reopen the Session. |
| V11 | architecture (also LS-V4) | Location of the desktop session registry (Q4). | Owner: confirm on the machine that runs the desktop app. |
| V12 | architecture | The effective candidate names and `maxBytes` of `dsh-agent-instructions` cannot be read at runtime from plain JS, so `instructions.dshNames` and `instructions.dshMaxBytes` are a mirror. | Read: the instruction service API in the installed DSH; if a runtime read exists, drop the mirror keys. |
| SI-V1 | session-import (row 17) | A plain-JS plugin cannot read DSH's format-version constant; the `prepare` canary plus the declared DSH range is the probe, and whether it detects a header-only version change is unconfirmed. | Live: on the next DSH upgrade that changes the format, `import-failure.test.js` against the real `prepare` and `create` must give `unsupported-dsh`. |
| SI-V2 | session-import | Custom `source.kind` accepted by the persisted-schema reader (= V10). | Live: import, restart, reopen. |
| SI-V3 | session-import | A first step with only user messages (compacted session, nothing preserved) is accepted by `Session.create` and the loop. | Live: import a fixture with no assistant message and send a prompt. |
| SI-V4 | session-import | Id uniqueness is the only constraint on message and call ids. | Read: `Session.create` message checks (D-S 2). |
| SI-V5 | session-import | Retired (the plugin never creates a directory). | n/a |
| SI-V6 | session-import | Id charset and length limits of the JSONL backend. Evidence so far: ids are path-encoded (`dsh-session-persistence-jsonl/src/format.ts:207`). | Live: create and resume a `claude-<uuid>` id. |
| SI-V7 | session-import | `persistence.stat` is store-wide and its result shape (fallback `list`). | Read the `stat` source; live with the same id in two project directories. |
| SI-V8 | session-import | How to ask Workspace membership; otherwise call `attachSession` and ignore "already attached". | Read: `dsh-workspace` API. |
| SI-V9 | session-import | Reading the marker back through `open(id, 'read')` to report entries added since import. | Live: open a stored Session for read from the plugin. |
| SI-V10 | session-import | No Session removal API found (= V8); orphan answered with `verified: false`. | Read and live as V8. |
| SI-V11 | session-import | Absence of a Session size limit is not proof (= V5). | Live scale import. |
| SI-V12 | session-import | Token estimate `ceil(utf8Bytes / 3.5)` against the DeepSeek tokenizer. | Live: compare the estimate with the provider's reported usage on a synthetic import and adjust the divisor. |
| SI-V13 | session-import (also ui) | The `order` numbering scale of `systemPrompt.context` entries. | Read: `dsh-system-prompt` source; live position check. |
| SI-V14 | session-import (also threat model) | `eventAt` on the live `agent.session` from plain JS (`dsh-session/src/index.ts:745`). | Live; else the fallback in session-import 6. |
| SI-V15 | session-import | Reading the header cwd from the live agent (`agent.session` accessor or `agent.meta.cwd`). | Live; fallback: cache `cwdLocal` per Session at the first `agent/created`. |
| TM-V1 | tool-mapping | Unit of the `Bash` timeout key. | Census: `scripts/tool-key-census.js`. |
| TM-V2 | tool-mapping | Semantics of `advance`, `done`, `start` and the status vocabulary of the plan tool. | Census, then a read of the key values. |
| TM-V3 | tool-mapping | Retired. | n/a |
| TM-V4 | tool-mapping | Keys of `Monitor`, `SubagentHandback`, `PushNotification`, `ScheduleWakeup` (texts do not depend on them). | Census. |
| TM-V5 | tool-mapping | Alias lists for `Grep`, `Glob`, `WebFetch`, `Skill` keys. | Census. |
| TM-V6 | tool-mapping | `Agent` tool keys. | Census. |
| TM-V7, TM-V8 | tool-mapping | Retired. | n/a |
| TM-V9 | tool-mapping | Whether the DSH todo display derives from history. | Live: import a fixture with a plan and look at the UI. |
| LS-V1 | linked-sessions | Length range of `local_<hex>` ids. | Census: aggregate lengths over the corpus. |
| LS-V2 | linked-sessions | Keys and places of `parentSessionId` or `startedBy` in `get_session` results (`parent-reported`). | Census. |
| LS-V3 | linked-sessions (v2) | `startActivation` without an initial prompt and the `SubagentProvider` registration call from plain JS. | Read `dsh-subagent` source; live in v2. |
| LS-V4 | linked-sessions (= V11) | Location of the desktop registry. | Owner. |
| LS-V5 | linked-sessions (v2) | `restrict` on the child's agent context from this call site. | Live in v2. |
| HP-V1 | hooks-policy | Keys inside hook attachment lines (transcript-format owns the key list). | Census. |
| HP-V2 | hooks-policy | Which hook events occur in the corpus. | Census of `hook_*` attachment names. |
| HP-V3 | hooks-policy | No DSH event confirmed for compaction-style hook points. | Read: `Event.listEvents`. |
| HP-V4 | hooks-policy | Argument fields available to the listener (`exec.arguments`). | Read: `dsh-tools` contracts; live. |
| HP-V5 | hooks-policy | Re-deriving the stop-gate counter from the log after a restart. | Design choice recorded in v2; test if adopted. |
| HP-V6 | hooks-policy | Whether a `workflow` script can be guarded like a brief. | Live in v2. |
| HP-V7 | hooks-policy | `ctx.tools.guard` signature and scope. | Read: `dsh-tools/src/index.ts:384-398` (D-A 4); live. |
| HP-V8 | hooks-policy (= SI-V15) | Header cwd from the live session for the cache key. | As SI-V15. |
| UI-V1 | ui (= V4) | Hand-written Remote markers from plain JS. | As V4. |
| UI-V2 | ui | Option count and label limits of `ask_user_question` in the Web GUI. | Live. |
| UI-V3 | ui | A command handler is reachable only by human input. | Read: `dsh-commands` source; live. |
| UI-V4 | ui | Config reload behaviour for a plugin without a declared schema. | Live. |
| UI-V5 | ui | Subagent caller detection from `exec.agent.session`. | Live. |
| UI-V6 | ui | Whether tool output can follow the session locale. | Read; live. |
| UI-V7 | ui | The Cordis form for optional injection in plain JS. | Read: dsh-doc `host-plugin.md`. |
| UI-V8 | ui | Reading the provider and model route from `ctx` at call time. | Live. |
| UI-V9 | ui | Name of `context.budgetBytes` for the `window` mapping; the union table now names it. | Cleared when ui section 5 and context-reconstruction use the same key (they do as of this revision); retire after review. |
| TV1 | threat model | A file written into the synced store would propagate and be loaded by Claude Code (inferred, must not be tested). | Not clearable by test (INV-3); stays an accepted inference. |
| TV2 | threat model | Claude Code `@import` rules (depth 5, code spans, file types) from public documentation. | Read the documentation version; `Verify (docs)` marks in instructions-and-settings. |
| TV3 | threat model | `O_NOFOLLOW` and `O_NONBLOCK` behaviour of Node `fs.open` on the host. | Live: `hostile-store.test.js` on the host platform. |
| TV4 | threat model | Whether `JSON.parse` messages quote input depends on the Node major version. | The leak test is version-independent; record the Node version. |
| TV5 | threat model | `ctx.fs` or `node:fs` as the read seam. | Decision recorded: `store-fs.js` over `node:fs` (DR-09); retire. |
| TV6 | threat model | Names of Claude credential files were not read from a primary source. | Owner confirms the list; denylist uses general patterns meanwhile. |
| TV7 | threat model | File modes of DSH Session logs and the attachment store. | Read the storage backends; live `stat`. |
| TV8 | threat model | A pass-through `tools/pre-execute` listener cannot weaken a later guard. | Read `pipeline.ts`; live with two listeners. |
| (unnumbered) | transcript-format | 26 `Verify` marks on observed-once format facts. | Census and the synthetic generator; each is tied to an acceptance row in that spec. A request to number them is open. |
| (unnumbered) | transcript-reader | 16 marks (non-ASCII folder mapping, scale defaults, sync location, `O_NOFOLLOW`). | `node test/scale.js`, live host checks. |
| (unnumbered) | context-reconstruction | 17 marks (fork types, field orders, wording). | Census and acceptance rows. |
| (unnumbered) | instructions-and-settings | 23 marks, mostly `Verify (docs)` on Claude Code documentation. | Read the documentation version; record it. |

## 16. Where to go next

- [Docs index](README.md): every planned document, owner packet, status.
- Component and format specs: `specs/` (P2a, P2b).
- Threat model: `threat-model.md`.
- [Implementation plan in waves](plan.md).
- Diagram sources and renders: [diagrams/src/](diagrams/src/) and [diagrams/svg/](diagrams/svg/) (every diagram, light and dark).
