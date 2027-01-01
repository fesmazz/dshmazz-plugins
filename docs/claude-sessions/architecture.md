# Architecture overview: @fesmazz/dsh-claude-sessions

Status: Approved (revision 5). [Docs index](README.md)

`@fesmazz/dsh-claude-sessions` is a DeepSeek Harness (DSH) bundle in `plugins/dsh-claude-sessions/`. It lets a DSH
agent pick up a Claude Code session, including one made in the Claude desktop app, from its on-disk transcript and
continue it with DSH's own model and tools, the way Claude Code would: reconstructed context, restored working
directory and title, project instructions, tool-name mapping, agent and skill definitions, and a hook policy.
It is not a Claude client: it never runs the `claude` binary, never reads Claude credentials, never calls the
Anthropic API and never writes into the Claude store. v1 covers an orchestrator session and its linked sessions (the
linked children are restored as DSH teammates seeded from their own transcripts), the restrict-only project rules and
three opt-in, owner-configured blocking gates, and keeps a small continuation ledger of its own outside the Claude store.
Owner decisions Q1 to Q6 are decided (section 14).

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
| Never write into the Claude store or the user Claude folder (Q2, decided) | Exactly two modules under `src/` import `node:fs`: `store-fs.js` (C1; read-only and rooted) and `ledger-fs.js` (C7; writes only the continuation ledger, outside the store). A static test lists exactly these two and fails if a write API or `mkdir` is reachable from `store-fs.js`, or if `ledger-fs.js` does anything but create its own directory (mode 0700) and the ledger files inside it. |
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

**Recommendation: A.** Owner choice (2026-12-19): the recommendation stands. DSH's own instruction plugin already loads `AGENTS.md` and `CLAUDE.md` from root to cwd, but not `@` imports,
`.claude/rules/`, or the user-global Claude file (D-A 1). The provider therefore delivers only the delta, and renders nothing for
Sessions without the marker. If the provider ever cannot read the marker, fall back to B and record the limitation (`delivery.mode: "notice-only"`).

### D4. UI surface

| Option | Cost | Risk | Reversibility |
|---|---|---|---|
| **A. Tools plus one slash command** sharing one service module (`service.js`); `ask_user_question` acts as the picker. | Low. | Less discoverable than a sidebar action. | High. |
| B. Sidebar picker with a Host Remote service and Client slot. | High. | `@Remote` is a TypeScript decorator; a plain-JS plugin would hand-write internal markers (D-A 6, `Verify`). | Low (internal API). |
| C. Both. | Highest. | Inherits B's risk. | Medium. |

**Recommendation: A in v1.** B is revisited when the DSH Remote contract can be satisfied without imports. Owner choice (2026-12-19): none of Q1 to Q6 changes this decision; the recommendation stands.
Approval consequence: a model-called import goes through the DSH approval path (`ask`) and is denied under approval policy `never`. The same holds for the typed `/claude-sessions import <ref> --yes`: it needs a live preview and asks the approval service too (7.2).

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

Owner decision Q3 (2026-12-19) adds, on top of this restrict-only rule set, three **native, opt-in blocking gates** configured by the owner in plugin config (a stop gate on a measured amount of change, a cost-justification gate on delegation briefs, a model-policy gate on review delegations). They are deny-only listeners driven by config, implemented in code: no hook command from a transcript or a settings file is ever executed.

### D7. Linked sessions in v1

| Option | Cost | Risk | Reversibility |
|---|---|---|---|
| **A. Rebuild the link graph from transcripts, preview the whole tree, import the root, then restore each confirmed child as a continuable DSH teammate seeded from its own transcript** (`SubagentProvider` plus `startActivation`, D-A 3). | High: graph, tree preview, restore path, per-child import. | Fan-out of imports and message amplification; links are only partly resolvable (9 of 14 measured), so some children stay unresolved and are reported, never guessed. | Medium: restoring is a separate, per-call action; the root import works without it. |
| B. Report the graph only; import each linked session by hand as a separate top-level Session. | Low. | The orchestrator cannot message its children. | High. |
| C. Read the desktop registry for exact ids. | Medium. | Not synced; a new file format and trust boundary (Q4). | Low. |

**Owner choice (Q1, 2026-12-19): A**, which is a different outcome from the earlier recommendation (single session in v1). Q4 stands, so no registry is read. Each restored child passes through the same import path and the same trust rules as the root (fenced, never replayed, preview and confirmation, global budget).

## 4. Chosen design

### 4.1 Components

Each has one owner (a file under `src/`) and one responsibility. Dependencies point downward in the layer order of the table.
Specs: P2a = `specs/transcript-format.md`, `transcript-reader.md`, `context-reconstruction.md`, `instructions-and-settings.md`;
P2b = `specs/tool-mapping.md`, `session-import.md`, `linked-sessions.md`, `hooks-policy.md`, `ui.md`; threat model = `threat-model.md`.

| Id | Component | File(s) | Responsibility | Version | Spec |
|---|---|---|---|---|---|
| C1 | Store and reader | `store-fs.js`, `store.js`, `reader.js`, `format.js`, `paths.js`, `text.js`, `steps.js` | **`store-fs.js` is the single read seam** for the Claude store, the user Claude folder and project files, and one of exactly two modules under `src/` that import `node:fs` (the other is C7's `ledger-fs.js`; tests and the fixture generator are outside the check; threat model INV-2). Read-only and rooted: fixed roots `store` and `userClaude`; a `project` root registered after the working directory was mapped and allowed; and a stat and realpath-only `candidate` handle for `mapCwd` and for resolving path arguments. Opens refuse symlinks, FIFOs, devices and hard links and world-writable files. `store-fs.js` never creates anything (no `mkdir`, no write API); the only directory the plugin ever creates is the ledger's own, by `ledger-fs.js` (mode 0700). Reads of the user Claude folder are an allowlist by exact relative name (the instruction, settings `permissions`, agents and skills patterns); everything else is refused, including credential-like names. C3 and C11 read through it. Folder-name mapping; listing by head and tail probe; `probeHeads` and the bounded `relatedIndex` (reverse index of transcripts whose head claims a `local_<id>`) for linked sessions; streamed JSONL with a per-line cap and tolerant parsing; node table; read by offset. L0 leaf modules used by every layer: `format.js` (known line types), `paths.js` (credential-name patterns, segment validators) and `text.js` (`normalizeTitle`, control and bidi stripping, UTF-8-safe truncation: the one definition). | v1 | transcript-reader, transcript-format |
| C2 | Context reconstruction | `context.js` | `selectChain` over the node table returns a `ChainSelection` (its `plan` is the model's `ContextPlan`): stop at the latest compaction; summary, preserved segment, post-summary chain (`Verify` V1). Apply size budget. | v1 | context-reconstruction |
| C5 | Normalizer | `normalize.js`, `model.js`, `fence.js`, `result-parts.js`, `redact.js` | Raw line to `Entry`: classify, merge the lines of one API message by `message.id`, drop, truncate, pair tool calls; convert `tool_reference` and `document` result parts to text (the model has only Text and Image); keep a plain human-looking line without `origin` and `turnOrigin` as a fenced `user-unclassified` notice; check image type (png, jpeg, webp, gif) and magic bytes; mask secret shapes (`redact.js`, `redact.mode` `mask` or `warn`, a fixed pattern table of linear-time patterns with a per-match input cap and a time budget, counts only in diagnostics); count `hook-blocked`; produce and validate `NormalizedSession`; label authority. `fence.js` stays here and is called by C6 for every non-user text; it neutralizes look-alike delimiters (NFKC normalization, zero-width and bidi stripping, a hash-suffixed closing tag). | v1 | transcript-format, context-reconstruction, tool-mapping (`result-parts.js`) |
| C3 | Instructions and settings loader | `instructions.js`, `settings.js`, `agents-skills.js` | `mapCwd` decides the working directory **once, at import** from the recorded cwd, the path map, the user's choice and the allowed roots; the result is written to the Session header and every later consumer takes it from there. `loadPack({cwdLocal, config}, seam)` expands `CLAUDE.md` `@` imports, loads settings permissions as plain data (`deny` and `ask` rules only; ignored keys are counted by a closed name list, never echoed), lists `.claude/agents` and `.claude/skills` as data for display, and exposes the previewed skills per agent (`exposeSkills`). Reads files only through C1's seam. Never renders what `dsh-agent-instructions` already renders. | v1 | instructions-and-settings |
| C4 | Tool mapping | `toolmap.js`, `toolmap-table.js` | Table from every Claude tool seen to a DSH tool, argument map or disposition (`mapCall`, `mapResult`, `classify`, `unavailable`, `toolNotes`, `dshToolFor`, `displayName`); render unavailable-tool notes. | v1 | tool-mapping |
| C6 | Session import | `seed.js`, `import.js` | Model to header and events; pairing and validation; write through `sessionPersistence`; attach to the Workspace; warm the projection cache. Creates no directory: a missing cwd is refused (`cwd-missing`). Imported human prompts are `user/message` events with `source.kind: 'claude-sessions'` in the recall form, never `kind: 'user'`, so they cannot pass for live user authorization. A restored child is seeded by C6 but written by DSH's subagent manager, not through `sessionPersistence`. Runs only inside C11's import gate. | v1 | session-import |
| C7 | Continuation marker, ids and ledger | `continuation.js`, `ledger.js`, `ledger-fs.js` | Deterministic Session id from the transcript id; marker encode and decode (the marker carries `rules`, `role` and the root transcript id of a child, never a cwd) and the confirmed-child list and skill names written in the seed notice (each child entry: transcript uuid, folder key, size, head-hash fingerprint, the chosen cwd and role); "already imported" detection. The **continuation ledger** (Q2): one plugin-owned JSON file outside the Claude store, a derived, rebuildable hint with a closed schema and no content, never read by an import or any authority decision. `ledger-fs.js` is the only effectful ledger module: three functions, and it creates its own directory (mode 0700) and nothing else. Every ledger field comes from a marker, so a rebuild reproduces every entry, children included. | v1 | session-import (4.6) |
| C9 | Instruction delivery | `deliver.js`, `notice-template.js` | Seed notice text; the `agent/created` listener and the `systemPrompt.context` provider gated on the marker; `isContinued(agent)`, `continuation(agent)` and `governedBy(agent)` (the per-Session cache read by C8 and C10; `governedBy` follows the header's `parentSession` chain to a marked root). The marker is read through the supported snapshot accessor of the live Session. The provider text is never run through DSH's `{{variable}}` interpolation (the provider turns interpolation off), and the provider never re-maps the cwd. Every plugin listener on `agent/created` never throws: it wraps its body, counts a diagnostic and degrades closed, so a failure can never fail agent creation on the Host. | v1 | session-import, instructions-and-settings |
| C11 | Tools and slash command | `index.js`, `commands.js`, `service.js`, `copy.js`, `codes.js` | Model-facing tools (`claude_sessions_list`, `_preview`, `_import`, `_links`, `_restore_links`, `_links_read`) and one command over one shared service (`createService(ctx, config)`: `list`, `preview`, `import`); the **import gate** (admission, per-transcript lock, global import budget and reservation) is owned here and is the only caller of C6; user-facing text constants keyed by id (`copy.js`); the registry of error and warning codes that every component registers into (`codes.js`); preview, confirm, errors. The import and restore tool bodies **request approval themselves** through the approval service, bound to the preview token, and fail closed when the service, an answerer or a policy other than `never` is missing; they never rely on a `tools/pre-execute` listener. List numbers `#n` are per listing token, so a model-driven listing cannot confirm a human-driven one. `links_read` is budgeted per turn and per tree. `rebuild` of the ledger is a human-typed command only, with a size and time bound, and is not a model-callable tool. | v1 | ui |
| C12 | Config | `config.js` | `normalizeConfig(raw) -> {config, warnings}`; no schema export without an import; writes nothing. The keys are the single union table in `specs/ui.md` section 5 (namespaced `store.*`, `reader.*`, `limits.*`, `context.*`, `instructions.*`, `roots.*`, `redact.*`, `import.*`, `delivery.*`, `toolMap.*`, `policy.*`, `ui.*`, `links.*`, `hooks.*`); this document references the table and does not copy it. Each key's semantics belongs to one spec. | v1 | ui |
| C8 | Hook policy | `hooks.js` | The manual fallback text for hooks that cannot be ported; restrict-only enforcement of project rules (a `tools/pre-execute` listener: `deny` for deny rules, `ask` for ask rules, an `ask` under approval policy `never` is a deny; plus a `ctx.tools.guard` for denies that must survive listener order; only for a Session that carries the marker and every subagent descendant of it (the header's `parentSession` chain is followed to a marked root, bounded and cached), with the rules of the header cwd, switch `policy.enforceProjectRules`; a final `ctx.tools.guard` denies a call that matched an `ask` rule and has no approval record from this plugin's listener, so an earlier third-party `allow` cannot remove an `ask`; deny and gate messages are fixed plugin text with a rule number, never text from settings or a transcript); and three **native, opt-in blocking gates** configured by the owner (a stop gate, a cost-justification gate, a model-policy gate) as `tools/pre-execute`, `tools/post-execute` and `agent/turn-stopping` listeners driven by plugin config. Gate matching has no regular expressions (a literal `linePrefix` and a list of `reviewWords`, linear time, bounded input); an invalid enabled gate refuses to start and blocks its tools. Every listener never throws. No hook command is ever executed. | v1 | hooks-policy |
| C10 | Linked-session graph | `links.js` | Rebuild the `local_<id>` to uuid graph from transcripts (the two measured forms; unresolved and ambiguous links are reported, never guessed); preview the whole tree; record the confirmed child list (with fingerprints) in the root's seed notice at import; **restore is a separate, later call made inside the continued Session** that opens exactly the confirmed transcript and cwd, re-checks the fingerprint (a larger size with an unchanged head hash is tolerated; any other change refuses that child with `child-changed` and asks for a new preview and confirmation), and restores each confirmed child as a continuable DSH teammate seeded from its own transcript, sequentially, under one gate entry and one reservation covering the whole call; map `SendMessage` and the session tools to `send_message` and graph reads; apply the same trust rules, hook gates and project rules inside every child. A restored child's tool set is restricted to a subset of the root's with `ctx.tools.restrict` on the child's own agent context (allow list computed at restore); if that cannot be applied the child is blocked by a deny-only guard and the restore reports `failed:restrict`. | v1 | linked-sessions |

```text
Layers (may depend on lower only):
  L5 surface        C11, C12
  L4 DSH adapters   C6, C7, C9, C8, C10
  L3 policies       C3, C4   (C3 reads files only through C1's seam)
  L2 model          C5 (model.js is the contract)
  L1 pipeline       C2
  L0 filesystem     C1  (store-fs.js: the only read seam; paths.js, text.js, format.js, steps.js: leaf modules)
                    C7  (ledger-fs.js: the only other node:fs module; writes only the ledger)
```

One recorded exception: `result-parts.js` (C5, L2) imports the pure function `displayName` from `toolmap.js` (C4, L3), so that the name check of T-20 has one definition. There is no cycle, because `toolmap.js` imports only `fence.js` and its table.

![Layers and components](diagrams/svg/claude-sessions-components.svg)
Source: [claude-sessions-components.puml](diagrams/src/claude-sessions-components.puml).

![DSH services each component uses](diagrams/svg/claude-sessions-dsh-services.svg)
Source: [claude-sessions-dsh-services.puml](diagrams/src/claude-sessions-dsh-services.puml).

![Import states](diagrams/svg/claude-sessions-import-states.svg)
Source: [claude-sessions-import-states.puml](diagrams/src/claude-sessions-import-states.puml) (owned by session-import).

![Trust boundaries](diagrams/svg/claude-sessions-trust-boundaries.svg)
Source: [claude-sessions-trust-boundaries.puml](diagrams/src/claude-sessions-trust-boundaries.puml) (owned by the threat model).

### 4.2 Control and data flow (import of a session tree)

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
7. **Link graph and tree preview** (when the root's history mentions linked sessions). C10 builds the graph from the root's `links` with C1's `probeHeads` and `relatedIndex` (bounded, head windows only), resolves `local_<id>` through the two measured forms, and lists each linked session as resolved, ambiguous or unresolved with the reason. The preview covers the whole tree: counts, cwds, the route that will see the text, and one **total** size. A child that cannot be resolved is reported, never guessed; an ambiguous one is restorable only after the user chooses a uuid.
8. **One confirmation, one named list.** The user confirms, through the approval that the import tool body requests itself (the typed `--yes` command goes through the same body), a named list of transcripts with a total size cap. C11's gate takes the locks and one reservation for the whole tree for the preview and the import; a changed transcript or a different list gives `stale-preview`.
9. **Import the root.** C6 builds the root's seed and writes the confirmed child list, with each child's uuid, folder key, size, head-hash fingerprint and chosen cwd, into the root's seed notice. The import writes no child: it does not read or write any child transcript's Session. It ends with `ledger.record` (fail-soft: a failed write is a warning, never an import error).
10. **Restore the children (a separate, later call).** Inside the continued Session the user (or the model, then the user's approval) calls `claude_sessions_restore_links` or `/claude-sessions restore`. One gate entry takes the locks of every child in the call and one reservation for the whole call. For each confirmed id in turn (never in parallel) C10 reads the confirmed entry from the Session (never a fresh resolution of the link), re-checks the fingerprint, builds the child's seed with its own marker (`role: child`, the root transcript id) and its own confirmed cwd, validates it with `ctx.sessions.prepare`, registers a seed provider and calls `startActivation`, so the child becomes a continuable teammate of the root. Children run under the root's model route and default preset; a child's tool set is restricted to a subset of the root's. A failure stops that child only. Each restore ends with `ledger.record`.
11. **Continue.** The user opens the new Session; DSH resumes it. C9's provider reads the marker and delivers the instruction pack for the header cwd (it never re-maps). The orchestrator reaches its restored children with DSH's `send_message`. The plugin never starts the agent itself.

### 4.3 Interfaces between components

All are plain functions over plain data; each is covered by a unit test named in the spec that owns it. **The signatures below are the contract and equal what the specs say** (the earlier shorthand `mapCall(name, input)` and `service.list/preview/import(ctx, request)` are retired). Types and error codes live in the owning spec.

| Interface (owner) | Signature | Rule |
|---|---|---|
| Read seam (C1, transcript-reader) | `createSeam(...)` with roots `store`, `userClaude`, `project`, and the `candidate` handle (stat and realpath only) | The only importer of `node:fs` under `src/`; loaders receive it as a parameter and name a root on each call. |
| Store (C1) | `createStore({seam, config, now}) -> Store`; `Store.list`, `Store.resolve`, `Store.scan(ref, opts) -> TreeIndex`, `Store.readLine(ref, node)`, `Store.probeHeads(refs, opts)`, `Store.relatedIndex(opts)`, `Store.readSidecar` (refused unless `reader.readSidecars`) | Refs are `{folderKey, transcriptId}`, never paths; every call re-checks the allowlist; no absolute path leaves C1. |
| Reconstruction (C2) | `selectChain(tree, opts) -> Result<ChainSelection>`; `ChainSelection = {plan: ContextPlan, picks, warnings}` | Pure and deterministic over the node table. `ContextPlan` is the model field (6.1); `ChainSelection` is the function result. |
| Normalizer (C5) | `buildModel(store, ref, tree, selection, opts) -> Promise<Result<NormalizedSession>>`; `validateModel(model)`; `fence(kind, text, meta)`; `redact(text, mode) -> {text, counts}` | Output passes `validateModel`; no throw on unknown line types; `fence` and `redact` are pure; `fence` is called by C6. |
| Instructions (C3) | `mapCwd({recorded, relocated, pathMap, allowedRoots, userChoice, fallbackCwd, userDir, storeRoot}, seam) -> Result<CwdPlan>` (once, at import); `loadPack({cwdLocal, config}, seam) -> Promise<Result<InstructionPack>>`; `exposeSkills(agent, entries, cwdLocal)` (the previewed skills, `{name, source, relPath}` each, are listed in the seed notice); `matchPermissions(rules, call, ctx)` and `matchRule(rule, call, ctx)` (pure; callers pass the lexical and the real form of each path) | `InstructionPack = {cwdLocal, projectRoot, sections[{origin, kind, relPath, text, bytes, truncated}], skippedDsh[], permissions{deny, ask, allowIgnored}, ignored[{source, key, reason, count?}], agents[], skills[], warnings[{code, count}]}`; plain data; no event, matcher or command text anywhere; `cwdLocal` comes from the Session header. |
| Tool map (C4) | `mapCall(use, ctx) -> CallMapping`; `mapResult(mapping, blocks, isError, config) -> ResultMapping`; `classify(name)`; `unavailable(stats, opts) -> text`; `toolNotes(stats)`; `dshToolFor(claudeTool)`; `displayName(name, n)` | Pure; never throws; never executes; `dshToolFor` is display data and never grants authority. |
| Seed and import (C6) | `toSeed(model, {sessionId, cwdLocal, pack, toolInfo, images, nowMs, config}) -> {header, events, stats}`, and `toSeedWithBreaks`, which is the same and lets the event loop go on; `validateSeed`; `importSession(ctx, services, request, {signal}) -> Result` (the request names the root `ref`, and for a tree the confirmed `children`, `map` and `cwds`; restore is a separate call through C10) | Events contiguous from seq 0, balanced, lossless JSON, turns closed; `importSession` is called only by `service.import` inside the gate. |
| Marker (C7) | `sessionIdFor(transcriptId, n)`; `markerOf(model, {importedAtMs, rules}) -> {v, transcript, importedAtMs, schema, mode, entries, dropped, bytes, stable, rules, role, root}`; `markerLine`; `readMarker(text)`; `readLinked(text)`; `readSkillEntries(text)` | The marker carries counts, a `rules` switch (`on` or `off`), `role` (`root` or `child`) and, for a child, the root transcript id; no content and no cwd; a missing `rules` reads as `on`. `readLinked` returns the confirmed child list written in the seed notice, each entry `{name, uuid, folderKey, bytes, head, cwd, role}`, and drops and counts an entry that fails validation. |
| Ledger (C7) | `ledgerPathFor(config, env)`; `parseLedger(text, {maxEntries})`; `ledgerEntryOf(marker, sessionId)`; `verifyEntry(entry, {stat, readMarker})`; in `ledger-fs.js` only `readLedger(path)`, `writeLedgerAtomic(path, text)`, `setAside(path)` | A derived hint with a closed schema and no content. `importSession` hands `recordContinuation` exactly `ledgerEntryOf(marker, sessionId)`; it and the gate never read the ledger; the list view and the preview verify every claim against the Session. |
| Links (C10) | `buildGraph(rootModel, {probeHeads, relatedIndex, maxNodes, maxDepth, signal}) -> LinkGraph`; restore through the `claude_sessions_restore_links` tool and `/claude-sessions restore` | Pure graph builder over injected reader functions; restore is a separate, later, sequential call inside the continued Session that never resolves a link again. |
| Hooks (C8) | the `tools/pre-execute` listener, the `ctx.tools.guard` (rule denies, gate denies and the final guard for `ask` rules), the `tools/post-execute` counter and the `agent/turn-stopping` listener, all registered in `apply` as early as possible | Deny-only; driven by config; fixed message text with a rule number; no command is executed; no listener throws. |
| Delivery (C9) | `noticeText(model, info)`; `rulesText()`; `registerDelivery(ctx, services) -> disposer`; `isContinued(agent) -> Marker or undefined`; `governedBy(agent)`; `continuation(agent) -> {text, marker, rules, cwdLocal, projectRoot}`; `governedBy` may add `sources`, the entries it joined, the root's first | `isContinued`, `governedBy` and `continuation` live here because they read a live Session (through the supported snapshot accessor); C8 and C10 call them. The continuation context is registered with interpolation off. |
| Service (C11) | `createService(ctx, config) -> {list(request), preview(request), import(request)}` | The one module behind the tools and the command; `import` is the only caller of C6 `importSession`. |
| Config (C12) | `normalizeConfig(raw) -> {config, warnings}` | Never throws; frozen result; unknown keys warn. |

DSH services used (all through `ctx`, D-S 1, D-A 3 to 7), all in v1: `sessionPersistence`, `workspaceRegistry`, `sessions` (`prepare` for validation), `sessionProjectionCache`
(optional, fail-soft), `attachments` (`saveImage`), `systemPrompt` (`context` and the guide `section`), `skills` (per agent: `agent.ctx.skills.register` at `agent/created`, only for Sessions that carry the marker and only when `skills.expose` is not `off`; no global provider),
`tools` (`register`, `get`, `guard`, `restrict`, and the `tools/pre-execute` event), `commands`, `approval`, the events `agent/created`, `tools/post-execute` and `agent/turn-stopping`, and `subagents` (a seed provider registered for restored children and `startActivation`; D-A 3). The import and restore tool bodies call the `approval` service themselves, bound to the preview token, and fail closed; a `tools/pre-execute` listener is never relied on for approval (the first listener that does not call `next()` decides, so an earlier third-party `allow` would remove a later `ask`). Gates that ask use the `ask` decision and, for an `ask` rule, a final guard.
Not used: `connection` (no HTTP route) and `configEditor` (the plugin writes no settings). Compatibility rule: `apply` checks every required service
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
8. **Listeners never throw.** Every plugin listener and guard, above all those that run for agents that are not ours (`agent/created`, `tools/pre-execute`, `tools/post-execute`, `agent/turn-stopping`), wraps its body, counts a diagnostic and degrades closed; a plugin failure never fails agent creation or a tool call on the Host.
9. **Fixed messages.** Deny, gate and restriction messages are fixed plugin text (with a rule number where one applies); no text from a repository setting, a transcript or an instruction file is ever echoed in them.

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
  links          LinkRef[]       link evidence found in the active context; input to the graph builder C10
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
  titleSource    "custom-title" | "agent-name" | "last-prompt" | "none"      "last-prompt" is not produced any more: the text of a prompt is never a title (AC-16)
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
6. All numbers are safe integers (C5 writes any other number of a tool input as text); all text is valid UTF-16 without lone surrogates and without NUL.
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
- Notices are fenced quotes; `</system-reminder>` and the fence delimiter inside text are escaped (precedent: D-A 1). Imported human prompts are `user/message` events with `source.kind: 'claude-sessions'` and `form: 'recall'`, never `kind: 'user'`, so they do not read as live user authorization (`Verify` SI-V17, TV10). The fence neutralizes look-alike delimiters (NFKC normalization, zero-width and bidi stripping, a hash-suffixed closing tag). Assistant text and tool-result text replay in their own roles as history and are documented as such, never in the user role. Default `import.noticeKinds` is `["peer-message", "user-unclassified"]`; `system-reminder` and `other` are dropped and counted. Secret shapes are masked by default before any text reaches the Session (OD-2); images need an allowed type and matching magic bytes and are off by default (OD-3); reasoning blocks are off by default.
- Imported history never creates, approves or answers an approval, and never changes tool policy (D6).

### 7.2 Who may trigger what

- Listing, preview and the graph report are read-only and may be called by the model. Import writes Sessions and so requires explicit user confirmation, by one of two ways to ask, which end in the same approval. One confirmation covers a **named list** of transcripts (the root and the chosen children) with a total size cap; restoring an id that is not on the confirmed list needs its own confirmation:
  (a) the model-called import tool requests approval itself, inside its body, through the approval service, bound to an unexpired preview token (never through a `tools/pre-execute` listener, which an earlier third-party `allow` could pre-empt); a missing service, answerer or agent, or approval policy `never` (D-A 4), denies the import: fail closed. (b) The typed `/claude-sessions import <ref> --yes` proves no human, because every plugin and SDK client can run a command and the handler does not learn who did. It only says that the preview was seen: it needs a live preview of the command channel with the same options and then asks the approval service exactly as (a). DSH can ask only during a turn, so with an idle agent the command is refused (`approval-denied`) and the preview stays valid. Subagent callers are refused.
- Access is limited to the owner principal for any HTTP route; v1 registers none.
- Linked sessions are data, not peers: ids, names and messages found in a transcript never choose a route, preset, tool set or permission for a restored child; the child's tool set is a subset of the root's, enforced with `restrict` on the child's own agent context and failing closed; hook gates and project rules apply to every subagent descendant of a marked Session, including children, and the global import budget applies to every restore call; the ledger is never an authority (it feeds only the list and the preview, each claim verified against the Session).
- Write boundary: nothing is written into the Claude store or the user Claude folder. The only files the plugin writes are the continuation ledger and its own directory (mode 0700), in the DSH data area: mode 600, atomic, bounded, closed schema, outside every repository; `ledger-fs.js` creates that directory and nothing else and has no path to any other file.
- Reads of the Claude store, the user Claude folder and project files are allowlisted and go only through C1's `store-fs.js` (INV-2: with C7's `ledger-fs.js` it is one of exactly two `src/` modules that import `node:fs`), rooted at `store`, `userClaude`, `project` (registered after the cwd was mapped and allowed) and the stat-only `candidate` handle: transcripts under the configured store, instruction files by exact name (`CLAUDE.md`, `AGENTS.md`, `settings.json`
  and `settings.local.json` reading only the `permissions` key, `agents/*.md`, `skills/*/SKILL.md`), and nothing named like a credential file. Tool-result sidecar files are not read in v1 by default (`reader.readSidecars` is false; OD-6).
- Path escape: every `@import` resolves with symlinks and must stay inside the project root or its ancestors up to the first allowed root, or the user Claude folder; import targets are limited to `.md`, `.markdown` and `.txt`; hidden directories are refused.
- Working directory: decided once at import. The mapped directory must exist, resolve through `realpath` and lie under an allowed root (`roots.allowedCwd`, default empty) or be an explicit user choice in the preview (counted as a root for that one import). `/`, the user's home and the user Claude folder are always refused. The plugin creates no directory (`cwd-missing` is refused; there is no `createMissingCwd`).

## 8. State ownership

One owner per stateful concept. Searches ran on 2026-12-19 on the development box (`rg` is not installed; `grep -r` was used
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
| Continuation record (that a transcript was continued in DSH) | The seed notice and marker in the Session log: the Session is the source of truth | C6 writes the notice and marker at import (children: at restore); C9 and C10 read them; the plugin also produces a "continuation summary" text for the user to record elsewhere | D-S 4: `appendPluginRecord` is reserved for DSH experimental packages, so it is not used. `grep -rliE "continuation\|continued-in\|importedFrom" node_modules/@deepseek-ai/*/src`: unrelated hits (cordis events, instruction refresh, loop internals); no DSH concept of a continued foreign session. | none |
| Continuation ledger (reverse index: which DSH Sessions continue a transcript, for "continued in DSH" in the list) | C7 (`ledger.js`, `ledger-fs.js`): one JSON file `<DSH data root>/claude-sessions/ledger.json`, mode 600, in a directory that `ledger-fs.js` creates (mode 0700), closed schema, no content; every field comes from a Session marker (which carries `role` and, for a child, the root transcript id) | C6 and C10 `record` at the end of an import or restore (fail-soft); list and preview read it and verify every claim against the Session; a human-typed `rebuild` command rewrites it from the Session markers, so children are reproduced too | `grep -rliE "ledger" node_modules/@deepseek-ai/*/src` (2026-12-19): 46 files in 18 packages, client UI bookkeeping (plugin manager, settings, session manager rows), inspectors and telemetry; none records transcript-to-Session continuations. `grep -rn "ledger" plugins --include=*.js`: no hit in the sibling plugins. `dsh-delegation-models/src/state.js` is a profile-directory JSON file with atomic writes, a different concept. D-A 7: no per-plugin data API (TV9). | **Not a second owner of the continuation record.** The record's owner stays the Session marker. The ledger is a derived index: every field is copied from a marker, it is rebuildable from the markers alone (`rebuild`, deleting the file loses nothing), no import, gate, rule or approval reads it (an enforced test), and it adds only a reverse lookup that would otherwise cost a scan of every Session log. If it is wrong or lost, only the list hint changes. No owner decision needed beyond Q2, which chose it. |
| Confirmed child list and previewed skills | The seed notice lines `claude-sessions-linked` and `claude-sessions-skills` in the Session log; each child entry holds the transcript uuid, folder key, size, head-hash fingerprint, the chosen cwd and role | Written once by C6 at import; read by `readLinked` and `readSkillEntries` in C10 and C9; a restore uses exactly these entries and never resolves a link again | D-S 4: no per-session plugin storage in DSH; the seed notice is the durable place. | none |
| Approval records for the final `ask`-rule guard, listing tokens and preview tokens | C8 holds the approval records of its own listener; C11 holds listing and preview tokens (all in memory, per call or per Session, derived) | C8's listener writes a record when it asks and an answer allows; the final guard reads it; C11 `#n` references carry the listing id | `ctx.tools.guard` and the approval service (D-A 4) keep no such record; `dsh-delegation-models/index.js` keeps per-Session maps; same pattern, different concept. | none |
| Teammate (child) Sessions and their names | `dsh-subagent` (logs, descriptor, name catalog); the name is a pure function of `(nameHint, localId)` | C10 registers a seed provider and calls `startActivation`; DSH owns resume and messaging | D-A 3 (`dsh-subagent/src/types.ts:226-233,363`; the fork provider is the precedent); no other plugin starts teammates. | none |
| Hook gate counters and per-child message counters | C8 and C10, in memory per Session (derived; reset by a human command or restart) | `tools/post-execute` increments; the guard reads | `dsh-delegation-models/index.js` keeps per-Session state in module Maps; same pattern, different concept. | none |
| Linked-session graph | C10, derived on demand from transcripts | C10 builds in memory; continuable children are DSH subagent Sessions owned by `dsh-subagent` | D-A 3: `dsh-agent-team` adds only a shared task board; no graph. The desktop registry is the real owner of the mapping and is not synced (VF, Q4). | none |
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
| Shared data has one source of truth; sync and conflict rules | The transcript stays the source and no copy of it is persisted; the Session marker is the source for continuations and the ledger is a derived hint. The two-way sync is newer-wins: nothing is written into the Claude store (Q2) so no race is created by us; live transcripts are read as a snapshot and marked unstable if they change. |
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
| Import gate busy or over budget | C11 | `busy` (retry later) or `too-large` (fewer linked sessions or a higher `import.budgetBytes`); nothing written. |
| Provider rejects foreign names or blocks | D5 (rewritten or textual) | Tool traffic never reaches the provider with foreign names. |
| Marker unreadable by the context provider | C9 | Seed-notice-only delivery (D3 fallback) and a visible warning in the notice. |
| DSH version mismatch | `apply` | Tools answer `unsupported-dsh`; no store access. |
| Plugin unloaded mid-import | `ctx` effect disposal, `AbortSignal` | Abort before `create`, or leave the Session for deletion. |
| Linked session unresolved or ambiguous | C10 | Reported with the reason (`transcript-not-synced`, `registry-only`, resumed chain with a conflicting claim); never guessed; an ambiguous child is restorable only after the user chooses a uuid. |
| Tree over the total size cap, or the global budget used up | C11 gate | `too-large` or `busy` before the first line of any transcript is read; nothing written. |
| One child fails while restoring | C10 | That child stops with `failed:<code>`; the rest continue; the root Session stays valid; restoring is idempotent by teammate name. |
| Ledger unwritable, corrupt or untrusted | C7 | Import and restore still succeed (`ledger-write-failed`); a corrupt or untrusted file is set aside as `ledger.json.corrupt`, the list falls back to a Session `stat` per row, and `rebuild` recreates the ledger from the markers. |
| Gate configuration invalid or a pattern too complex | C8 | The enabled gate refuses to start and blocks its tools with a report (fail closed); the other gates and the project rules keep working; no pattern from a transcript is ever compiled. |
| Marker unreadable or degraded in a Session that carries a marker line | C9, C8 | No continuation text is delivered, but the rules and gates keep protecting the Session and a persistent warning is shown. |
| A confirmed child changed before restore | C10 | `child-changed`: that child is refused until a new preview and confirmation; a larger size with an unchanged head hash is tolerated; a newer transcript claiming the same id never replaces the confirmed one. |
| A restored child's tool restriction cannot be applied | C10 | The child is blocked by a deny-only guard, the restore reports `failed:restrict`, and the root is unaffected. |
| A plugin listener fails | every listener | The failure is wrapped, counted as a diagnostic and degrades closed; agent creation and other plugins are never failed by it. |
| Approval service, answerer or agent missing, or policy `never` | C11 import and restore (tool and command) | `approval-denied`, for the tool and for the typed command with `--yes`; nothing can be imported; list and preview still work. |

## 11. Validation plan

All checks run without a live harness and without real data.

| Check | Command | Done when |
|---|---|---|
| Unit and golden tests | `cd plugins/dsh-claude-sessions && node --test` | All pass; each acceptance criterion names its test file. |
| Synthetic fixture generator | `node test/fixtures/make-transcript.js --out <tmp>` (part of P2a spec) | Produces transcripts with every line type, drift variants, compaction with preserved segment, an interrupted tail, oversized and bad lines; contains no real text. |
| Model contract | `test/model-contract.test.js` | Invariants 6.2 hold for generated models; old-version fixtures still accepted. |
| Hostile input | `test/hostile-*.test.js` | Path traversal in `@import`, cycles, symlink escape, huge line, deep JSON, NUL and bidi text, injected instructions in notices: none changes policy, role, or tool calls. |
| No replay | `test/no-replay.test.js` | A seed containing every mapped tool call produces no `tool/call` that is not followed by its recorded result; the plugin registers no listener that executes history. |
| Read-only store | `test/store-readonly.test.js` | Static check: exactly two modules under `src/` import `node:fs` (`store-fs.js` and `ledger-fs.js`); `store-fs.js` references no write API or `mkdir`; runtime check with a write-path spy over `node:fs` and `node:fs/promises`: no write or open-for-write on any seam root, and no write outside the ledger directory (which `ledger-fs.js` creates, mode 0700), across list, scan, import, restore. An optional stronger check runs the suite under Node's permission model (`TV11`). |
| Ledger | `test/ledger-file.test.js`, `ledger-path.test.js`, `ledger-hint.test.js`, `ledger-rebuild.test.js` | Mode 600 in a 0700 directory, atomic, refused inside the store, the user Claude folder or any repository; a forged, stale or corrupt ledger changes no import; the file holds only the closed schema; deleting it and rebuilding from fake Session markers gives the same entries. |
| Linked sessions | `test/links-*.test.js` | Both id forms, resumed (duplicate id) children, cycles and forged text produce the expected graph; a hint inside a tool result creates no link; the tree preview, the one confirmation and the total cap hold; restore is sequential, idempotent and never starts a child outside the confirmed list. |
| Hook gates and project rules | `test/policy.test.js`, `policy-descendants.test.js`, `hooks-gates-defaults.test.js`, `hooks-pattern-limits.test.js` | Deny rules block and ask rules ask only in a marked Session and its subagent descendants; an unmarked Session with no marked ancestor is unaffected; an earlier allowing listener cannot remove an `ask` (final guard); gates deny only and match without regular expressions in bounded time; an invalid enabled gate refuses to start; messages are fixed text; no hook command text from a transcript or settings file is stored or executed. |
| Approval and listeners | `test/import-approval-bypass.test.js`, `marker-failclosed.test.js` | Import and restore request approval in the tool body and fail closed; an earlier allowing listener removes nothing; an unreadable marker keeps the rules and gates protecting the Session; no listener throws. |
| Prompt text and delivery | `test/delivery-interpolation.test.js`, `seed-recall.test.js`, `fence-lookalike.test.js`, `redact-limits.test.js` | `{{x}}` and `${{ secrets.X }}` in an instruction file reach the prompt verbatim; imported human prompts are recall-form `claude-sessions` messages, never `kind: 'user'`; look-alike delimiters are neutralized; redaction is linear-time under adversarial input. |
| Linked-child binding | `test/links-confirmed-binding.test.js` | Restore uses exactly the confirmed transcript, cwd and fingerprint; a planted newer transcript never replaces a confirmed child. |
| No credential access | `test/allowlist.test.js` | Reads of the user Claude folder are an allowlist by exact relative name; everything else, credential-like names included, is refused in every loader; a path-escape fixture (`..`, symlink, hard link, FIFO) is refused. |
| No process | `test/no-spawn.test.js` | Static import check over `src/` (no `child_process`, `worker_threads` or `cluster`) plus a spy on `child_process` during every flow; acceptance wording: no `claude` process is created by or beneath the DSH process tree. |
| Session validity | `test/seed.test.js` | `toSeed` output satisfies the D-S 2 rules (contiguous seq, closed turns, pairing, non-empty ids, lossless JSON); with a fake `sessions.prepare` mirroring `Session.create`. |
| Scale | `node test/scale.js` (manual, synthetic 450 MB file) | Peak memory stays within the stated bound; scan time recorded; longest block of the Host during a preview, a links report, an import and a restore. |
| Live evidence | Install in a test profile, run list/preview/import on a synthetic transcript, open the Session | The Session shows the title, cwd and summary; a prompt reaches the model. Marked unverified if no live harness is available. |

Hosted CI is not needed: Linux local runs cover everything above.

## 12. Migration and rollout

Not a migration of existing data: a new plugin. All of it is v1 (owner decisions Q1 and Q3). Order, each step independently testable:

1. **Contract wave.** `model.js`, `fence.js`, the fixture generator and `model-contract.test.js` (small, serialized; later work depends on it).
2. **Reader wave (parallel).** C1 + C2 + C5; C3 + C4 (they consume only the model).
3. **Import wave.** C6, C7 (marker, ids, ledger), C9 against fakes for DSH services, then one live check.
4. **Tree wave.** C10 (graph, tree preview, restore as a separate later call) and C8 (project rules and the three gates) against fakes, then a live check with synthetic parent and child transcripts.
5. **Surface wave.** C11, C12, changelog, root README row.
6. **Independent security review passes**, one per package or group as scheduled in [plan.md](plan.md) section 9, run inside DSH on the premium tier (owner decision, 2026-12-20), then the review loop, before the owner's publication decision.

Rollback: uninstall the bundle; imported Sessions and restored teammates remain normal DSH Sessions and can be deleted from DSH; the ledger is a hint and can be deleted. The wave plan is [plan.md](plan.md); it elaborates this section and changes no design decision.

## 13. Decision records to write

The repository has no decisions folder yet; these are drafted for `docs/claude-sessions/decisions.md` (or the repository's chosen format).

| Id | Decision | Consequences |
|---|---|---|
| DR-01 | Continue by importing a stored DSH Session in lite form (summary checkpoint plus active tail). | Reproducible, resumable, bounded memory; no compaction card in the UI; pre-summary history is not in the Session and the notice says so. Faithful form is a later opt-in. |
| DR-02 | The normalized model is an in-memory, versioned contract; no persisted copy or index in v1. | No second copy of private text; re-scan cost per import; a derived offsets-only cache allowed later without a contract change. |
| DR-03 | Instructions are delivered by a seed notice plus a marker-gated `systemPrompt.context` provider that supplements `dsh-agent-instructions` (never duplicates it). | Survives resume and compaction; reads the marker through `AssembleContext.agent` (V3 cleared); fallback is notice-only. |
| DR-04 | v1 surface is tools plus one slash command over one service; no Host Remote or Client slot. The typed command with `--yes` is the confirmation path under approval policy `never`. **Corrected on 2026-12-31:** this last sentence does not hold. Any plugin or SDK client can run a command and the handler does not learn who did, so a typed `--yes` proves no human: the command asks the approval service as the tool does, and under the policy `never` nothing can be imported. | Pure JavaScript, no internal-marker hack; less discoverable; picker revisited later; the threat model must accept the command path (ui.md question 3). |
| DR-05 | Strictly read-only access to the Claude store and no write-back (Q2, decided); the continuation is recorded in the Session marker and in a derived ledger outside the store. | No sync race; no "already continued elsewhere" marker on the Claude side; the ledger is an extra file the plugin writes (DR-13). |
| DR-06 | Imported permissions can only restrict; hook entries and `env` from settings are never executed, stored or echoed. Agent and skill frontmatter (`tools`, `model`, `hooks`, `allowed-tools`) is display data only. | A cloned repository cannot grant authority; Claude `allow` rules do not carry over. |
| DR-07 | History tool calls are rewritten to DSH names or fenced as text, and are never executed. | Pairing stays valid; the model sees mapped names; unmapped tools are explained, not offered. |
| DR-08 | The deterministic session id `claude-<transcriptId>` carries the link; no second registry. | Idempotency without state; a store-wide id check before `create` is mandatory (V6, SI-V7). |
| DR-09 | `store-fs.js` is the single read seam (roots `store`, `userClaude`, `project`, and a stat-only `candidate` handle) and, with C7's `ledger-fs.js`, one of exactly two `src/` modules importing `node:fs`; no directory is created except the ledger's own 0700 directory by `ledger-fs.js`. | One place to enforce the allowlist and test read-only behaviour (INV-2); C3 and C11 depend on C1 for file access; the static check lists exactly the two importers. |
| DR-10 | The working directory is decided once, at import, and lives in the Session header; later consumers never re-map. Allowed roots are explicit (`roots.allowedCwd`, default empty). | A resumed Session resolves the same tree as the import; each import needs an explicit choice until roots are configured (OD-1). |
| DR-11 | Secret shapes are masked by default and images and reasoning are off by default; sidecars are not read. | Less disclosure to the model provider; possible loss of useful text; all four are config switches (OD-2, OD-3, OD-6). |
| DR-12 | Linked children are restored as continuable DSH teammates seeded from their own transcripts; the graph is rebuilt from transcripts only; unresolved links are reported, never guessed; one confirmation covers a named list under a total size cap and one tree reservation (Q1, Q4). | The orchestrator can message its children with `send_message`; fan-out is bounded; part of the graph stays unresolved without the desktop registry. |
| DR-13 | A continuation ledger outside the Claude store: one plugin-owned JSON file, closed schema, no content, mode 600, atomic, derived from and rebuildable from the Session markers, written only by `ledger-fs.js`, never an authority (Q2). | Fast "continued in DSH" listing without scanning every Session; a second `node:fs` module with a fixed path; a lost or forged ledger changes only a hint. |
| DR-14 | The blocking hook gates are native, opt-in listeners driven by plugin config; no hook command is ever executed (Q3). | The owner's gates work in DSH without running foreign scripts; rule semantics are the plugin's, not Claude's. |

## 14. Owner decisions (all decided 2026-12-19)

### Decided on 2026-12-19

| Id | Question | Decision | Effect on the design |
|---|---|---|---|
| Q1 | v1 scope | Decided 2026-12-19: v1 covers the orchestrator session and its linked sessions (the recommendation was a single session). | C10 (graph, tree preview, restore of children as DSH teammates) is v1; D7; one confirmation covers a named list with a total size cap; the global budget and the trust rules apply inside every child. |
| Q2 | Write-back to the transcript | Decided 2026-12-19: never write into the Claude store; keep a continuation ledger outside it. | The store stays read-only. The ledger (C7, `ledger-fs.js`) is a derived, rebuildable hint with a closed schema, mode 600, outside every repository; it is a second `node:fs` module with a fixed path (DR-13) and a new row in section 8 State ownership. |
| Q3 | Hook emulation | Decided 2026-12-19: emulate the blocking hooks in v1 (the recommendation was v2). | C8 is v1: restrict-only project rules plus three generic, opt-in gates (a stop gate on a measured amount of change, a cost-justification gate on delegation briefs, a model-policy gate on review delegations), native listeners driven by plugin config; no hook command is ever executed (DR-14). |
| Q4 | Desktop registry | Decided 2026-12-19: transcripts only, as recommended. | No registry is read; part of the link graph stays unresolved and is reported (V11). |
| Q5 | Tools without an equivalent | Decided 2026-12-19: disable and explain, as recommended. | Desktop-only tools (archive, stop, set model, usage and similar) stay unsupported with an explanation in the continued session's notice. |
| Q6 | Independent security pass | Decided: the specification security pass ran inside DSH at the highest available effort; package-level security passes run inside DSH on the premium tier (owner, 2026-12-20), one per package or group as scheduled in plan.md section 9. | Model-tier choices are kept in the owner's project records, not in this public repository. |

### Decided 2026-12-19

OD-1 to OD-8 are decided with their recommended defaults (owner, 2026-12-19). The table below keeps each default and its alternative.

| Id | Question | Recommended default | Cost of the alternative |
|---|---|---|---|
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
| V6 | architecture | Duplicate session id in two project directories makes listing throw (`dsh-session-persistence-jsonl/src/index.ts:1163`) and `create` itself rejects an existing id store-wide (`:360-380,483-498`). **Cleared by reading** together with SI-V7. | Cleared (read). |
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
| SI-V7 | session-import | `persistence.stat` and `create` share one store-wide lookup, and `create` throws `SessionAlreadyExistsError` for an existing id. **Cleared by reading** (`dsh-session-persistence-jsonl/src/index.ts:360-380,483-498`); the result shape of `stat` is an implementation detail. | Cleared (read). |
| SI-V8 | session-import | How to ask Workspace membership. | Read: `dsh-workspace` API. |
| SI-V9 | session-import | Reading the marker back through `open(id, 'read')` to report entries added since import. | Live: open a stored Session for read from the plugin. |
| SI-V10 | session-import | No Session removal API found (= V8); orphan answered with `verified: false`. | Read and live as V8. |
| SI-V11 | session-import | Absence of a Session size limit is not proof (= V5). | Live scale import. |
| SI-V12 | session-import | Token estimate `ceil(utf8Bytes / 3.5)` against the DeepSeek tokenizer. | Live: compare the estimate with the provider's reported usage on a synthetic import and adjust the divisor. |
| SI-V13 | session-import (also ui) | The `order` numbering scale of `systemPrompt.context` entries. | Read: `dsh-system-prompt` source; live position check. |
| SI-V14 | session-import (also threat model) | The marker is read through `agent.session.snapshotEvents(0, 16)` (`dsh-session/src/index.ts:759`) from plain JS on the live session; `eventAt` is deprecated for new calls. | Live: call it from the plugin on a resumed synthetic Session; else the descriptor fallback in session-import 6. |
| SI-V16 | session-import (also TV9) | A plugin-owned file directly under the DSH data root (`$DSH_HOME`) is the right place for the ledger; there is no per-plugin data API. | Read: the DSH data-root conventions in the installed docs; live: create the directory and file with the stated modes under a test profile. |
| SI-V17 | session-import (also TV10) | DSH's persisted-schema reader and its automatic reviewer treat `form: 'recall'` messages with an unknown source kind as history, not as live user authorization. | Read the reviewer's mapping of source kinds; live: import a synthetic prompt and confirm it is not offered as a user instruction. |
| SI-V18 | session-import | The approval service called from a tool body with the plugin's own text returns `allowed-once` only for a human answer, and `unavailable` when no answerer exists. | Read `dsh-user-approval`; live under policies `ask` and `never`. |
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
| LS-V3 | linked-sessions | `startActivation` without an initial prompt and the `SubagentProvider` registration call from plain JS. | Read `dsh-subagent` source; live: restore a synthetic child. |
| LS-V4 | linked-sessions (= V11) | Location of the desktop registry. | Owner. |
| LS-V5 | linked-sessions | `restrict` on the child's agent context from this call site. | Live: restore a synthetic child and call a tool outside the root's set. |
| LS-V6 | linked-sessions | Whether a subagent child's seed events are readable through `snapshotEvents` at positions below 16, so `isContinued` works for a child; otherwise the marker is read from the descriptor the provider attaches. | Live: restore a synthetic child and call `isContinued`. |
| LS-V8 | linked-sessions | The reader's `Store.probeHeads` returns the head-hash fingerprint (SHA-256, first 32 hex characters of the head window) used to bind a confirmed child. | Unit test over fixtures; live restore after the transcript grows. |
| LS-V7 | linked-sessions (also tool-mapping) | Input keys of `start_session` and `hand_off_to_session`. | Census: `scripts/tool-key-census.js` over a local corpus. |
| HP-V1 | hooks-policy | Keys inside hook attachment lines (transcript-format owns the key list). | Census. |
| HP-V2 | hooks-policy | Which hook events occur in the corpus. | Census of `hook_*` attachment names. |
| HP-V3 | hooks-policy | No DSH event confirmed for compaction-style hook points. | Read: `Event.listEvents`. |
| HP-V4 | hooks-policy | Argument fields available to the listener (`exec.arguments`). | Read: `dsh-tools` contracts; live. |
| HP-V5 | hooks-policy | Re-deriving the stop-gate counter from the log after a restart. | Design choice recorded when adopted; test if adopted. |
| HP-V6 | hooks-policy | Whether a `workflow` script can be guarded like a brief. | Live: run the gate against a synthetic workflow call. |
| HP-V7 | hooks-policy | `ctx.tools.guard` signature and scope. | Read: `dsh-tools/src/index.ts:384-398` (D-A 4); live. |
| HP-V9 | hooks-policy (also session-import 6.1) | Ancestry: the header's `parentSession` and a Session lookup by id from plain JS, so a subagent descendant resolves to its marked root. | Live: a delegation from a marked synthetic Session; read the session header accessors. |
| HP-V8 | hooks-policy (= SI-V15) | Header cwd from the live session for the cache key. | As SI-V15. |
| UI-V1 | ui (= V4) | Hand-written Remote markers from plain JS. | As V4. |
| UI-V2 | ui | Option count and label limits of `ask_user_question` in the Web GUI. | Live. |
| UI-V3 | ui | A command handler is reachable only by human input. | Read in the published source: no DSH tool runs a command, but plugins and SDK clients can. No safety rests on it any more, because the command asks the approval service; live check open. |
| UI-V4 | ui | Config reload behaviour for a plugin without a declared schema. | Live. |
| UI-V5 | ui | Subagent caller detection from `exec.agent.session`. | Live. |
| UI-V6 | ui | Whether tool output can follow the session locale. | Read; live. |
| UI-V7 | ui | The Cordis form for optional injection in plain JS. | Read: dsh-doc `host-plugin.md`. |
| UI-V8 | ui | Reading the provider and model route from `ctx` at call time. | Live. |
| UI-V10 | ui | Import and restore tool bodies reach the approval service and fail closed as specified (an earlier allowing listener removes nothing). | Live under policies `ask` and `never`; `import-approval-bypass.test.js`. |
| UI-V9 | ui | Name of `context.budgetBytes` for the `window` mapping; the union table now names it. | Cleared when ui section 5 and context-reconstruction use the same key (they do as of this revision); retire after review. |
| TV1 | threat model | A file written into the synced store would propagate and be loaded by Claude Code (inferred, must not be tested). | Not clearable by test (INV-3); stays an accepted inference. |
| TV2 | threat model | Claude Code `@import` rules (depth 5, code spans, file types) from public documentation. | Read the documentation version; `Verify (docs)` marks in instructions-and-settings. |
| TV3 | threat model | `O_NOFOLLOW` and `O_NONBLOCK` behaviour of Node `fs.open` on the host. | Live: `hostile-store.test.js` on the host platform. |
| TV4 | threat model | Whether `JSON.parse` messages quote input depends on the Node major version. | The leak test is version-independent; record the Node version. |
| TV5 | threat model | `ctx.fs` or `node:fs` as the read seam. | Decision recorded: `store-fs.js` over `node:fs` (DR-09); retire. |
| TV6 | threat model | Names of Claude credential files were not read from a primary source. | Owner confirms the list; denylist uses general patterns meanwhile. |
| TV7 | threat model | File modes of DSH Session logs and the attachment store. | Read the storage backends; live `stat`. |
| TV8 | threat model | Read in the pipeline: the first `tools/pre-execute` listener that does not call `next()` decides, so an earlier third-party `allow` removes a later `ask`; hence tool bodies approve themselves and a final guard covers `ask` rules. Open: whether any listener order can weaken a `guard`. | Live with two listeners of opposite decisions. |
| TV9 | threat model (also SI-V16) | A plugin-owned file directly under the DSH data root (mode 0700 here) is the right place for the ledger; the convention is unverified. | As SI-V16. |
| TV10 | threat model (also SI-V17) | DSH's persisted message schema and automatic reviewer treat `source.kind: 'claude-sessions'` with `form: 'recall'` as history, not live user authorization. | As SI-V17. |
| TV11 | threat model | The Node permission model (`--permission` with `--allow-fs-read` and `--allow-fs-write`, no child process, no worker) is available and refuses writes on the Node version of the build and release machines; not re-verified for the Host's version. | Run the static and runtime checks under `--permission` on each build machine and record the Node version. |
| TV12 | threat model | `ctx.tools.restrict` can be applied to a restored child's agent context from the plugin; restore refuses if it cannot. | Live: restore a synthetic child and call a tool outside the root's set (LS-V5). |
| TV13 | threat model | DSH's session-log telemetry export, session-log export and live-share packages were not inspected; whether they carry imported text beyond the Session log is unknown. | Read those packages; record the result or accept the risk. |
| (unnumbered) | transcript-format | 26 `Verify` marks on observed-once format facts. | Census and the synthetic generator; each is tied to an acceptance row in that spec. A request to number them is open. |
| (unnumbered) | transcript-reader | 19 marks (non-ASCII folder mapping, scale defaults, sync location, `O_NOFOLLOW`). | `node test/scale.js`, live host checks. |
| (unnumbered) | context-reconstruction | 17 marks (fork types, field orders, wording). | Census and acceptance rows. |
| (unnumbered) | instructions-and-settings | 23 marks, mostly `Verify (docs)` on Claude Code documentation. | Read the documentation version; record it. |

## 16. Where to go next

- [Docs index](README.md): every planned document, owner packet, status.
- Component and format specs: `specs/` (P2a, P2b).
- Threat model: `threat-model.md`.
- [Implementation plan in waves](plan.md) (rebuilt for the v1 scope of section 14).
- Diagram sources and renders: [diagrams/src/](diagrams/src/) and [diagrams/svg/](diagrams/svg/) (every diagram, light and dark).
