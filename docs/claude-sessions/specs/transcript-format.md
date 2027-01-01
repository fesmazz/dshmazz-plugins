# Claude Code transcript format (as accepted by the plugin)

Status: Approved. [Docs index](../README.md) · [Architecture](../architecture.md) · Next: [transcript-reader.md](transcript-reader.md), [context-reconstruction.md](context-reconstruction.md)

| | |
|---|---|
| Primary sources | None published. The format is undocumented. Every statement marked **observed** comes from the verified-facts record (**VF**): aggregates and key names measured on one live orchestrator session (about 446 MB, 176k lines) and a corpus of 171 main and 3,155 subagent transcripts (5.7 GB), 2026-12-19, plus the addendum of the same day (key sets, enums and counts of the same orchestrator session, written "observed in one orchestrator session" below). No transcript text, id or path is quoted here. Statements marked `Verify` are inferred or not yet measured, or are observed in one session only and not yet generalised across Claude Code versions (2.1.325 to 2.1.353 occur in one file). |
| Used by | [transcript-reader.md](transcript-reader.md) (C1), [context-reconstruction.md](context-reconstruction.md) (C2, C5), tool-mapping and session-import (P2b), the synthetic fixture generator |
| Scope | What the plugin **accepts** from a transcript store, read-only. The plugin never emits or writes this format (decided: the plugin never writes into the Claude store; its continuation ledger lives outside it, session-import 4.6). It implements only the parts needed to rebuild the active context; anything else is skipped and counted. |

## 1. Model

### 1.1 Store layout (observed)

```text
<store>/<folder>/<uuid>.jsonl                 main transcript, one JSON object per line
<store>/<folder>/<uuid>/subagents/agent-<id>.jsonl      subagent transcript
<store>/<folder>/<uuid>/subagents/agent-<id>.meta.json  keys: agentType, description, toolUseId, spawnDepth, model, effort,
                                                         finished, parentAgentId, worktree fields
<store>/<folder>/<uuid>/subagents/*.prefix.json         (purpose not needed)
<store>/<folder>/<uuid>/model-calls/                    (directory; not needed)
<store>/<folder>/<uuid>/tool-results/*.txt              large tool outputs saved beside the transcript
<store>/<folder>/<uuid>/custom-title.json               user-chosen title
```

- `<folder>` is the working directory with every non-alphanumeric character replaced by `-` (observed). The mapping is lossy and is never inverted
  (reader spec 2.2). Whether a non-ASCII letter counts as alphanumeric, and how an astral character maps, is `Verify`.
- `<uuid>` is lower-case hex in the 8-4-4-4-12 form (the plugin accepts that pattern only).
- A synced copy may have a renamed folder prefix (VF: prefix rename), so the folder name is a locator, not evidence of the original path.
  Evidence of the original working directory is the `cwd` recorded inside lines (observed in one orchestrator session: key `cwd` on `user`, `assistant`, `attachment` and `system` lines) and the `relocated` line (1.3).
- v1 reads `<uuid>.jsonl` (the root session and each restored linked session, every one as its own transcript), `custom-title.json` and, only when enabled, `tool-results/*.txt`. `subagents/` holds Claude Code's own Agent-tool subagent transcripts: it is listed (counts) but not parsed; the desktop app's linked sessions are separate top-level transcripts, not these files.

### 1.2 Lines

One JSON object per line, UTF-8, separated by `\n`. Observed: every line parsed (0 bad lines in the probed session); a line is up to 2.3 MB (the architecture
brief says 2.4 MB; the reader caps at 4 MiB); the probed file grew while being probed (live session), so a trailing line may be incomplete.

Common keys (observed unless marked):

| Key | Meaning | Status |
|---|---|---|
| `type` | line type string (below) | observed |
| `uuid`, `parentUuid` | tree node id and parent id; `parentUuid` is `null` on roots and on `compact_boundary` | observed |
| `logicalParentUuid` | on a `compact_boundary`, the pre-compaction tail | observed |
| `isSidechain` | `false` on all 15.6k user lines of the probed session; sidechains live in `subagents/` files | observed |
| `isCompactSummary` | `true` on the summary `user` line | observed |
| `isMeta` | injected lines (peer messages and scheduled wake-ups carry it) | observed in one orchestrator session (key present on `user` and `system` lines) |
| `timestamp` | line time | key observed in one orchestrator session; ISO 8601 text format `Verify` |
| `cwd` | working directory at that line | observed in one orchestrator session |
| `version` | Claude Code version, 2.1.325 to 2.1.353 inside one file | observed |
| `sessionId` | session uuid | observed (also `session_id` on some `attachment` and `assistant` lines) |
| `message` | for `user` and `assistant`: `{role, content, id (assistant), model, ...}` | key observed; inner keys `Verify` except `id`, which the merge rule relies on (4, observed) |
| `isVisibleInTranscriptOnly` | on the summary line, with string content | observed in one orchestrator session |
| `isApiErrorMessage` | on failed assistant lines | observed in one orchestrator session |
| `origin`, `turnOrigin`, `promptSource` | who produced a `user` line (3.2) | observed in one orchestrator session; absent on older lines |

### 1.3 Line types

Observed in one orchestrator session: **29** line types, with the key sets below (union over the session; every line also has `type`; the key sets match the earlier brief). Counts of lines per
type are in the verified-facts record and are not repeated. Treatments are the plugin's decisions, not facts.

| `type` | Observed keys (besides `type`) | Plugin treatment |
|---|---|---|
| `user` | 63 keys incl. `uuid`, `parentUuid`, `message`, `isMeta`, `isSidechain`, `isCompactSummary`, `isVisibleInTranscriptOnly`, `origin`, `turnOrigin`, `promptSource`, `permissionMode`, `imagePasteIds`, `sourceToolAssistantUUID`, `sourceToolUseID`, `toolUseResult`, `timestamp`, `cwd`, `version`, `sessionId`, `userType`, `entrypoint`, `mergedSendUuids`, `hostSaysNotTyped`, `wakeupSource` | kept and classified (3.2) |
| `assistant` | `uuid`, `parentUuid`, `message`, `isSidechain`, `isApiErrorMessage`, `apiBlockIndex`, `requestId`, `error`, `apiError*`, `timestamp`, `cwd`, `version`, `sessionId`, `effort`, `requestedModel`, plus about 25 diagnostic keys | kept; one line per content block (4) |
| `system` | `subtype`, `uuid`, `parentUuid`, `logicalParentUuid`, `compactMetadata`, `isMeta`, `isSidechain`, `content`, `level`, `hookCount`, `hookInfos`, `hookErrors`, `timestamp`, `cwd`, `sessionId`, `retryAttempt`, `maxRetries`, `stopReason`, `toolUseID`, ... | `compact_boundary` used; every other subtype dropped (`stop_hook_summary`, `informational`, `api_error` seen) |
| `attachment` | `attachment` (object with `type`), `uuid`, `parentUuid`, `isSidechain`, `cwd`, `sessionId`, `timestamp`, `version`, `rendered`, `renderedRole`, `renderedInHumanTurn`, `renderedBesideToolResult`, `slug`, `userType`, `entrypoint`, `gitBranch`, `dataFlowOn`, `session_id` | dropped by default, counted by `attachment.type`; `environment` may carry a link hint (3.5) |
| `queue-operation` | `operation`, `content`, `commandUuid`, `deliveryId`, `reason`, `sessionId`, `timestamp` | dropped; scanned for link hints |
| `custom-title` | `customTitle`, `sessionId` | metadata: title |
| `agent-name` | `agentName`, `sessionId` | metadata: agent name |
| `last-prompt` | `lastPrompt`, `leafUuid`, `sessionId` | metadata; its text is a prompt, so it is never shown and never a title |
| `relocated` | `relocatedCwd`, `sessionId` | metadata: relocated working directory |
| `mode` | `mode` (value `normal` observed), `sessionId` | metadata (diagnostic) |
| `permission-mode` | `permissionMode` (`bypassPermissions`, `auto` observed), `sessionId` | metadata (diagnostic; never applied) |
| `continued-in` | `continuedInSessionId`, `sessionId`, `timestamp` | link hint (`via: "continued-in"`) |
| `derived-from` | `sessions`, `v`, `sessionId` | link hint (`via: "derived-from"`; element shape `Verify`) |
| `api-request`, `api-request-shape`, `api-request-blob`, `api-request-route` | hashes, digests and routing keys of wire requests (`api-request-route` names a `credential` key: its value is never read) | dropped, counted |
| `file-history-snapshot`, `file-history-delta` | `snapshot`, `messageId`, `backup`, `trackingPath`, `snapshotMessageId` | dropped, counted |
| `tools-used` | `tools` | dropped, counted |
| `cost-state` | `modelUsage`, `totalCostUSD`, `totalDuration`, ... | dropped, counted |
| `call-started` | `name`, `input`, `toolUseId`, `promptUuid`, `lastRowUuid` | dropped, counted |
| `bridge-session` | `bridgeSessionId`, `lastSequenceNum`, `ownerAccountUuid`, `ownerOrganizationUuid` | dropped; account ids are never read into any value |
| `atis-latch`, `artifact-comment-monitor`, `artifact-autoreact-ledger`, `frame-link`, `data-flow-incomplete`, `data-flow-records` | app-internal records (artifact, frame and data-flow bookkeeping) | dropped, counted |

That is 29 names. The plugin keeps them in one module `src/format.js` as `KNOWN_TYPES` with a `treatment` (`conversation`, `metadata`, `link`, `drop`) and, per type, the key names it reads; the generator, the reader and the tests import it.
A type not in the table (a later Claude Code version) is skip and count (3.3). Generalisation of the key sets across Claude Code versions is `Verify` (the table is from one session whose lines span 2.1.325 to 2.1.353).

### 1.4 Message content blocks

Observed block types in main transcripts: `text`, `thinking` (with a `signature`), `tool_use`, `tool_result`, `image`.
Observed inside `tool_result` content: parts `text`, `image`, `tool_reference`, `document`. `content` as a bare string rather than an array is accepted: the compaction summary has string content (observed in one orchestrator session); the injected reminders of 3.2 also have string content.

| Block | Keys the plugin reads | Notes |
|---|---|---|
| `text` | `text` | |
| `thinking` | `thinking` or `text` (`Verify`), `signature` | dropped by default; the signature is never read |
| `tool_use` | `id`, `name`, `input` (object) | the name can be any string, including MCP names (about 60 MCP tools seen) and synthetic names such as `bash` or `*_placeholder` (observed): unknown names must not fail the parse |
| `tool_result` | `tool_use_id`, `content`, `is_error` | `content` parts as above; key names `Verify` (the lines' sibling keys `sourceToolUseID` and `sourceToolAssistantUUID` are observed) |
| `image` | `source {type, media_type, data}` | `Verify` shape |

`input` key drift is observed (Edit: `old_string`/`new_string` or `old_text`; Write: `content`/`file_text`/`file_content`/`path`; Bash `timeout` or
`timeout_ms`; `SendMessage` keys `to,message,summary` or `to,content,message,recipient,...`). The reader passes `input` through unchanged. Argument mapping is
the tool-mapping spec's job.

### 1.5 Tree

- Nodes are lines with a `uuid`; the edge is `parentUuid`. Observed: 0 dangling parents in the probed file.
- A naive walk from the last message to the root crosses all 8 older compactions through `logicalParentUuid` (6,894 steps); a walk that stops at the latest
  summary takes 175 steps (observed). Hence the rule in context-reconstruction 2: stop at the latest compaction.
- Branching, observed in one orchestrator session: 785 parents have more than one child, and **every one is an assistant line with its tool-result `user` lines** (parallel tool calls: each result is its own child and only one of them continues the chain). No rewind or regenerate fork was seen; resumed or forked sessions are separate files (`continued-in`, `derived-from`). Consequence: a walk from the leaf to the root visits one result per parallel call, so the reconstruction must also collect the sibling results (context-reconstruction 2, step 2a). Generalisation to other Claude Code versions is `Verify`.
- `isSidechain` is not used to choose a branch: it was `false` on every user line (observed).

### 1.6 Compaction

- Each `isCompactSummary` user line (64 observed in one orchestrator session; it also has `isVisibleInTranscriptOnly` and string content) is preceded in the file by a `system` line with
  `subtype: compact_boundary` (observed). The last compaction in the probed session was automatic.
- `compactMetadata` on the boundary (observed names): `trigger`, `preTokens`, `postTokens` (last one about 55k of about 367k), `durationMs`,
  `preservedSegment {headUuid, anchorUuid, tailUuid}`, `preservedMessages {anchorUuid, uuids, allUuids}`, a discovered-tool list, running-turn fields.
- For the last compaction (observed): `anchorUuid` is the summary line; the preserved segment (head to tail; 395 uuids including attachments, 197 user and assistant) sits in
  the file **before** the boundary on the old chain; the tail has no children; the summary's only child starts the post-compaction chain. The splice order is not
  stored as parent links. **Verify (V1):** the exact splice order is inferred from these links and from the summary's closing sentence, not from Claude Code source.
- Boundary `parentUuid` is `null`; `logicalParentUuid` points at the pre-compaction tail (observed). The last summary's parent is an **attachment** line, not the boundary, and the summary has exactly one child (observed in one orchestrator session).
- The 64 summary lines against 8 older compactions crossed by the naive walk (1.5) are not reconciled (`Verify`): other summaries may sit on older branches or sessions; the rule "latest summary on the leaf's chain" does not depend on it.
- The summary text (observed shape, not quoted): it opens with a notice that restated Artifact content is data, then states that the session continues from a
  previous conversation, then nine numbered sections, and it ends by saying that the messages after the summary are the most recent messages from before
  compaction, kept verbatim, and that the summary was written without seeing them.

### 1.7 Injected context and cross-session text (observed)

- Linked-session ids are `local_<hex>`. Peer messages arrive as `<cross-session-message from="local_<id>" from-name="...">` inside `queue-operation` and
  `user` lines; child reports are wrapped as quoted child output (data, not instructions). A "Linked sessions now (status, not an instruction): ..." reminder is
  injected repeatedly. The parent's reminder "session you started (local_x) finished a turn ... Its Claude Code session is <uuid>" maps a local id to a uuid
  (5 of 171 transcripts). The exact reminder wording is `Verify` (paraphrased in VF).
- `list_events` output carries a notice that its content is verbatim from another session and is quoted data (observed).

### 1.8 Version drift

Claude Code versions 2.1.325 to 2.1.353 occur inside one file (observed). Drift appears as tool `input` key aliases (1.4), different `SendMessage` shapes,
and new line or attachment types. Policy: never branch on the version number; branch on key presence, and treat every absent key as optional.

## 2. What the project emits

Nothing. The format is read-only input. No writer, no repair, no `truncate`. The reader spec's seam tests make sure of it.

## 3. What the project accepts

### 3.1 Line acceptance

| Condition | Result |
|---|---|
| Empty or whitespace-only line | ignored, counted as `blank` |
| Not valid JSON, or a JSON value that is not an object, or parsing throws (including a stack overflow from deep nesting) | skipped, counted as `bad` |
| Longer than the line cap (reader default 4 MiB) | skipped without being held in memory, counted as `oversize`; its node has no ids (reader spec 3.1) |
| `type` missing, not a string, longer than 40 characters, not matching `^[A-Za-z0-9_.:-]+$`, or one of `__proto__`, `constructor`, `prototype` | skipped, counted under `other` |
| `type` not in `KNOWN_TYPES` | skipped, counted under that type name |
| Known type | parsed by its reader function; unknown **keys** are ignored |
| `uuid` or `parentUuid` present but not a string of 1 to 64 characters from `[A-Za-z0-9._:-]` | the id is treated as absent; counted `bad-id` |

The counts live in `Map`s while scanning and are copied to `source.linesSkipped` at the model boundary, with at most 64 distinct keys (the rest fold into
`other`). Counting uses only sanitized names, never raw text.

### 3.2 Classifying a `user` line

Measured discriminators (observed in one orchestrator session, addendum F2), among `user` lines that are neither tool results nor compaction summaries:

| Class | Observed marks | Plugin class |
|---|---|---|
| Human prompt | `origin.kind == "human"` **and** `turnOrigin == "human"` (429 lines; `promptSource` `sdk` on 427, `typed` on 2) | `prompt` |
| Peer (cross-session) message | `turnOrigin == "peer"`, `origin.kind == "peer"` (keys among `from`, `fromMode`, `fromSession`, `hopChain`, `msg_id`, `name`, `verifiedLocal`, `verifiedPeerPid`, `body`, `hostInjected`, `handback*`), always `isMeta`, `promptSource == "system"` | `peer-message` notice |
| Task notification | `origin.kind == "task-notification"` (keys `producer`, `runId`), `turnOrigin == "task_notification"`, `promptSource == "system"` | `other` notice |
| App-injected reminder | `turnOrigin == "host_synthetic"`, no `origin`, `promptSource == "sdk"`, string content starting with a system-reminder tag (about 2.4k lines); `hostSaysNotTyped` on 47 | `system-reminder` notice |
| Scheduled wake-up | `turnOrigin == "scheduled"`, `isMeta`, `promptSource == "system"` | `other` notice |
| Slash-command echo | string content starting with a command-name tag (17 lines) | `other` notice |
| No `turnOrigin` and no `origin`, plain text, not meta | 101 lines of this shape: older Claude Code versions or hook-injected; cannot be told apart | `user-unclassified` notice: kept as a fenced quoted notice, never the user role |
| Compaction summary | `isCompactSummary` and `isVisibleInTranscriptOnly`, string content (64) | `summary` |

Ordered rules; the first match wins. Notice kinds this table produces: `peer-message`, `system-reminder`, `user-unclassified`, `other`; no line class produces a `hook` or `queued` notice, so the model has none. Only rule 5 yields a user-role message (architecture 6.2 invariant 3); every other class that is kept is a `notice` entry.

1. `isCompactSummary === true` → `summary`.
2. `content` has any `tool_result` block → `tool_result` (callId from `tool_use_id`).
3. `isSidechain === true` → `sidechain`: dropped.
4. `turnOrigin == "peer"` or `origin.kind == "peer"` → `peer-message`; `turnOrigin == "host_synthetic"` → `system-reminder`; `turnOrigin` in (`task_notification`, `scheduled`) or `origin.kind == "task-notification"` → `other`. (Peer and scheduled lines carry `isMeta`, observed; task-notification and `host_synthetic` lines are not observed to. All four are checked **before** the meta drop because they are conversation context; whether they reach the Session is the `import.noticeKinds` choice of context-reconstruction 3: by default only `peer-message` and `user-unclassified` do.)
5. `origin.kind == "human"` and `turnOrigin == "human"` and none of `hostSaysNotTyped`, `mayNotBeTyped`, `textNotTyped`, `mayBeFromLink`, `fromConnector` is `true` (observed key names; their meaning is assumed from the names, so the test is conservative) and `isMeta` is not `true`, and `content` is a string or contains only `text` and `image` blocks → `prompt` (`authority: "user"`). A human line with other block types is an `other` notice.
6. `isMeta === true` (any other meta line) → `meta`: dropped.
7. A line **without** `turnOrigin` and `origin` whose content is a string or only `text` blocks, that is not `isMeta` and does not begin with a command-name tag → `user-unclassified` notice (counted `user-unclassified`; the preview says "N earlier prompts are shown as quoted text, not as your prompts"). Human turns of older versions are never lost this way.
8. Anything else (slash-command echoes, other shapes) → `other` notice.

Consequences: a transcript from a Claude Code version that predates `turnOrigin` yields no human prompts, but its human turns are kept as fenced quoted `user-unclassified` notices (safe, and nothing vanishes; the continued model sees quotes instead of user turns). **Verify:** whether `origin`/`turnOrigin` are written by every version from 2.1.325 to 2.1.353 and by the CLI as well as the desktop app (observed `entrypoint`: `claude-desktop` 57,316 lines, `cli` 22; `clientPlatform` `desktop_app` or `android`). A cheap alternative, not adopted: a config switch that classifies lines without both keys as prompts when they contain only plain text; it trades authority safety for fidelity. OD-8, default off; the design follows the default.

### 3.3 Unknown-type policy

Skip and count. A skipped line is never an error. The scan result lists `linesSkipped` so the preview can show "12 lines of 3 unknown types skipped". A transcript
where all lines are skipped yields the error `no-conversation` (reconstruction spec 7).

### 3.4 Sidecars

- `custom-title.json`: a JSON file ≤ 4 KiB with one key, `customTitle` (observed in one orchestrator session; the same fact is also a `custom-title` line `{customTitle}`). The plugin reads that key only. Invalid, missing or non-string → ignored.
- `tool-results/<name>.txt`: **not opened in v1 by default** (config `reader.readSidecars`, default `false`; OD-6, decided 2026-12-19: off, threat model AC-05). When the switch is on, it is opened only when a `tool_result` text points to it. Some `tool_result` texts mention that folder (135 files in the probed session) but the exact pointer format, and whether the full output is absent from the line, are **not measured: `Verify`**. Sidecar files are optional, read-only, size-capped and untrusted data. The reader finds a
  file name with `^[A-Za-z0-9._-]{1,128}\.txt$` after the segment `tool-results/` and nothing else. Only that name pattern can be opened; absolute paths in the text are ignored.
- With the switch off, a pointer result is imported as its in-line text and counted `sidecar-skipped` (context-reconstruction 4). With it on, a missing sidecar is `sidecar-missing`, a warning, not an error.
- `subagents/*`: not opened in v1; a directory listing may report a count.

### 3.5 Link hints

Hints are evidence of a link, so they are taken only from line classes that Claude Code injects, **never** from the text of a `tool_result`, an `assistant` line, a human `prompt` or a `user-unclassified` line (a tool result can contain any text, including a forged reminder). Candidate lines, after `classifyUser` (3.2) and only if their decoded text contains `local_`:

- `user` lines of class `peer-message`, `system-reminder` or `other` (task notifications, scheduled wake-ups);
- `attachment` lines of `attachment.type` `environment`;
- the first `queue-operation` line of a file.

Fixed, anchored patterns (reader 3.3):

- `local_[0-9a-f]{6,64}` ids;
- a uuid in the same sentence as the reminder phrase (`Verify` exact phrase);
- a `side-session-notes` path segment followed by a `local_<id>` directory name (observed form; the path itself is never stored, only the id);
- the lines `continued-in` (`continuedInSessionId`) and `derived-from` (`sessions`): uuids of other Claude sessions (observed key names; the element shape of `sessions` is `Verify`). These are whole line types, not text patterns.

Hints become `LinkRef` values (`via: "reminder" | "side-notes" | "continued-in" | "derived-from"`; `asserter` as in the architecture) in the model. The reader never follows a hint itself: the graph builder (linked-sessions) resolves ids through the reader's related index (transcript-reader 2.5), which takes only ids from a hint, matched by pattern, never a path. Test: `link-hints.test.js`, including a hint text placed inside a `tool_result` that must create no `LinkRef`.

### 3.6 Hostile input

Everything here is untrusted data (hard limit). The parser must survive and never act on: NUL bytes, lone surrogates, bidi controls, deep JSON nesting,
`__proto__` or `constructor` keys (read with `Map`/own-property checks only), 2.4 MB lines, 100,000 duplicate uuids, a chain cycle, a `parentUuid` pointing to itself, and a
tool call whose name or arguments look like a command. Tool calls found in a transcript are never replayed or executed.

## 4. Edge cases and recovery

| Case | Behaviour |
|---|---|
| Trailing line without `\n` (live write) | not parsed; scan stops before it and reports `resume.offset` at its start |
| File shrinks or head changes between scans (sync overwrote it) | resume refused with `stale-index`; full re-scan |
| Assistant message split over several lines | Observed in one orchestrator session: Claude Code writes one `assistant` line per content block; 5,711 of 13,074 distinct `message.id` values appear on more than one line (the lines carry `apiBlockIndex`). Lines on the chain that share `message.id` are merged into one entry in chain order (context-reconstruction 4) |
| Parallel tool calls | The assistant line has several tool-result child lines; only one continues the chain; siblings are collected (1.5) |
| Duplicate `uuid` | the later line wins in the index; both stay in file order; counted `dup-uuid` (`Verify`: Claude Code rewriting a line) |
| Unknown future summary format | no `isCompactSummary` found → whole-chain mode with a size-budget cut |
| Sidecar folder absent | no title file, no tool-result files; warnings only |
| Mixed Claude Code versions | no special handling (1.8) |

## 5. Tests and ordered steps

Fixtures come from the synthetic generator ([context-reconstruction.md](context-reconstruction.md) section 9); no real data.

Ordered implementation steps (each leaves `node --test` green):

1. `src/format.js`: `KNOWN_TYPES`, key readers, id and type sanitizers. Test `test/format.test.js`.
2. `classifyUser` per 3.2 with a table-driven test over every class of the table and each demoting flag. Test `test/classify.test.js`.
3. `parseCompactMetadata`: tolerant reader for the observed key names, caps array sizes at 5,000. Test `test/compact-metadata.test.js`.
4. Link-hint patterns of 3.5. Test `test/link-hints.test.js`.
5. Sidecar name and `custom-title.json` readers of 3.4. Test `test/sidecars.test.js`.

## 6. Acceptance criteria and verification status

| # | Criterion | Proven by | Status |
|---|---|---|---|
| 1 | The format layer (`src/format.js`) imports no module and performs no I/O: it is pure over parsed values | `test/format.test.js` (static check of its import list, which also forbids `process.getBuiltinModule`, `process.binding`, `module.createRequire`, `process.dlopen` and non-literal `import()`/`require()`; file access is proven by the reader's seam tests) | Passing |
| 2 | Every line class of 3.1 gives the stated result and count | `test/format.test.js` | Passing |
| 3 | A `type` of `__proto__`, `constructor` or 10,000 distinct names cannot add a key to any object or more than 64 count keys | `test/hostile-format.test.js` | Passing |
| 4 | `classifyUser` returns `prompt` only under rule 5 (both `origin.kind` and `turnOrigin` human, no demoting flag), the stated notice class for every other row of 3.2, and `user-unclassified` (plain text, non-meta) or `other` for lines without `turnOrigin` and `origin`; a spoofed `from="lead"` stays a `peer-message` notice (AC-12) | `test/classify.test.js` | Passing |
| 5 | An unknown key set or unknown block type in a known line never throws | `test/format.test.js` (property case with random key names, fixed seed) | Passing |
| 6 | `parseCompactMetadata` reads every observed key and survives missing, extra and 1 MB arrays | `test/compact-metadata.test.js` | Passing |
| 7 | `tool-results` pointer names accept only `^[A-Za-z0-9._-]{1,128}\.txt$`; nothing under `tool-results/` is opened while `reader.readSidecars` is `false` (AC-05) | `test/sidecars.test.js` (names); the instrumented seam case is row 2 of transcript-reader | Passing |
| 8 | Link hints store ids only, never a path, and are taken only from the injected line classes of 3.5: a hint inside a `tool_result`, assistant text, a prompt or a `user-unclassified` line creates no `LinkRef` | `test/link-hints.test.js` | Passing |
| 9 | `KNOWN_TYPES` holds exactly the 29 names of 1.3 with their treatments; the generator emits each with its observed key set; every other name is skipped and counted | `test/format.test.js` | Passing |
| 10 | The observed discriminators separate human prompts from peer, task-notification, host-synthetic, scheduled, slash-echo and unmarked lines in the synthetic fixtures | `test/classify.test.js` | Passing |
| 11 | The key sets, discriminators, branching shape, per-block assistant lines, `relocatedCwd` and `customTitle` hold for Claude Code versions other than those in the probed session, for the CLI as well as the desktop app, and `origin`/`turnOrigin` exist on all versions from 2.1.325 to 2.1.353 | A sanitized key-and-enum probe on a second session of a different version and entrypoint | Verify |
| 12 | The tool-result pointer format and whether the line holds the full output; `derived-from.sessions` element shape; timestamp text format; inner keys of `thinking`, `tool_result` and `image` blocks; why 64 summaries against 8 compactions crossed (1.6); duplicate-uuid behaviour; V1 splice order | Sanitized shape probes; V1 by review of the structure of one real compaction | Verify |

## 7. Config keys

None owned here: the limits and switches that act on this format live in [transcript-reader.md](transcript-reader.md) (`store.*`, `reader.*`, `limits.*`) and [context-reconstruction.md](context-reconstruction.md) (`context.*`, `redact.*`). `OD-8` (prompt classification switch, default off) is recorded in 3.2 and adds no key in v1.

## 8. State ownership

State ownership: none — this document defines a static input description. The only stateful artifact it names, `KNOWN_TYPES` in `src/format.js`, is code
constants owned by that module (architecture 8, "Normalized model" row: C5 owns the derived model; the transcript itself is owned by Claude Code and read-only here). Searches for an existing
neutral transcript model or a Claude parser: `grep -rliE "transcript|claude" node_modules/@deepseek-ai/*/src` on the installed DSH 0.2.2-rc.5 tree (hits unrelated, per architecture 8) and `grep -rliE "claude|transcript" plugins --include=*.js` over the sibling plugins `plugins/dsh-delegation-models` and `plugins/dsh-token-balance` (no hit, 2026-12-19).

## 9. Verification status

| Item | Source | Status |
|---|---|---|
| Layout, one object per line, 0 bad lines | VF | observed |
| 29 line types and their key sets | addendum F1 | observed in one orchestrator session; Verify across versions and entrypoints |
| Human-prompt discriminators and injected classes | addendum F2 | observed in one orchestrator session; Verify across versions (older lines lack `turnOrigin`: classified not human) |
| `relocatedCwd`, `customTitle` (line and sidecar), per-block assistant lines merged by `message.id`, parallel-call branching only, summary parent is an attachment | addendum F3 | observed in one orchestrator session |
| 64 summary lines; boundary before each | VF, addendum F2 | observed (reconciliation with 8 older compactions: Verify) |
| Preserved segment and anchor for the last compaction; boundary parent null | VF | observed |
| Splice order (V1) | links plus the summary's closing sentence | Verify |
| Tool inventory and input key drift | VF | observed |
| Peer message wrapper, linked-session reminders | VF | observed (wording Verify) |
| Tool-result sidecar pointer format | not measured | Verify |
