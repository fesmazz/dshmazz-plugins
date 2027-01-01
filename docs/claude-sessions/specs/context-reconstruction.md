# `context.js`, `normalize.js`, `redact.js`, `fence.js` (C2 and C5): active-context reconstruction and normalization

| | |
|---|---|
| Status | Approved |
| Layer | L1 pipeline (C2) and L2 model (C5); the model contract is architecture section 6 and is not changed here |
| Licence | Repository licence (`dshmazz-plugins`) |
| Work package | Wave 1 (model, fence, fixture generator) and Wave 2 (C2, C5) of architecture 12 |
| Depends on | [transcript-reader.md](transcript-reader.md) (`TreeIndex`, `readLine`, `src/text.js`), [transcript-format.md](transcript-format.md), `src/model.js` (architecture 6), `src/result-parts.js` (tool-mapping 4) |
| Standards | [transcript-format.md](transcript-format.md) |

## Purpose

Turn a `TreeIndex` into the `NormalizedSession` that Claude Code would have sent to its model: the latest compaction summary, then the preserved segment, then the
chain after the summary, in model order and within a size budget, with titles and metadata. It decides what to keep and what to drop. It does **not** write a DSH
Session (C6), map tool names (C4), or load instructions (C3). Text from the transcript is data; the only entries that may become user-role messages are
human prompts (architecture 7.1).

The same pipeline serves every transcript of a tree import: the root session and each linked session restored as a child are scanned, selected and normalized **independently**, one `buildModel` call each, with the same trust rules (fenced, never replayed). Models are never merged; each child has its own title, working directory, budget share and `links`. The tree-level admission and the global budget belong to session-import.

## Interfaces

```text
selectChain(tree: TreeIndex, opts) -> Result<ChainSelection>                 C2, pure over the node table (no file reads)
buildModel(store, ref, tree, selection, opts) -> Promise<Result<NormalizedSession>>      C5, reads the picked lines by offset
fence(kind: string, text: string, meta?: {source?: string}) -> string        pure; called by C6 (seed) for every non-user text
normalizeTitle(text: string) -> string | null                                defined in `src/text.js` (L0, transcript-reader config table note); rules in 6
redact(text: string, mode: "mask" | "warn") -> { text, counts: Map<class, int> }      C5, `redact.js`, pure (section 5a)
validateModel(model) -> Result<true>                                         architecture 6.2 invariants (model.js)

ChainSelection { plan: ContextPlan, picks: Pick[], warnings: [{code, count}] }
Pick           { node: Node, segment: "summary" | "preserved" | "post" }
```

`ChainSelection.plan` is the `ContextPlan` object of the model (architecture 6.1); architecture 4.3 uses the same name `ChainSelection`.

`opts` (all from config, see the table in section 5): `includeReasoning`, `keepImages`, `noticeKinds` (these three are the keys `import.includeReasoning`, `import.keepImages`, `import.noticeKinds`, owned by session-import and passed in by C11), the `context.*` limits, `redact.mode`, `readSidecars` (= `reader.readSidecars`, passed with the reader's `store`).

## State ownership

Searches ran on 2026-12-19: `grep -rliE "compact|transcript" node_modules/@deepseek-ai/*/src` (hits: DSH's own compaction packages and unrelated UI; none reads Claude data; the architecture 8 rows
"Normalized model" and "Continuation record" list the same result); `grep -rliE "claude|transcript|redact" plugins --include=*.js` over the sibling plugins `plugins/dsh-delegation-models` and `plugins/dsh-token-balance` (no hit, reviewer run, 2026-12-19): no equivalent.

| Concept | Single owner | Readers and writers, interface | Existing equivalents searched | Second owner |
|---|---|---|---|---|
| Active-chain choice | C2 (`context.js`), computed per call, not stored | `selectChain` is a pure function of `TreeIndex` and options | DSH compaction (`dsh-compaction*`) selects shadowed ranges of **DSH** sessions, a different concept and format | none |
| Normalized model | C5 (`model.js`), in memory (architecture 8) | `buildModel` produces; consumers read | none (architecture 8) | none |
| Secret-shape pattern table | `redact.js` (C5), a fixed constant table | `redact` is the only reader; counts go to diagnostics, never the matched text | `grep -rliE "redact|secret" node_modules/@deepseek-ai/*/src` finds only DSH's own credential store and logger masking, which act on DSH values, not on imported text | none |
| Title, agent name, mode | The transcript (lines and `custom-title.json`); C5 derives them each call | read-only | DSH keeps its own session title (`session/title` event), written by C6 from `identity.title`; no duplicate stored here | none |
| Fixture generator and golden files | The repository's `test/fixtures/` | tests read; `--update-golden` rewrites after review | none | none |

## Behaviour

### 1. Overview

1. `selectChain` (pure, from node table): pick the leaf, walk to the latest summary, find the boundary and the preserved segment, order the picks.
2. `buildModel`: read each picked line once by offset (streamed in file-offset order, not memory-resident all at once), classify, drop, merge, truncate, pair tool calls, derive identity, validate.
3. `interruptedTail` and truncation are recorded in the plan (architecture 6.1).

### 2. Choosing the active chain

Definitions: a **conversational node** has type `user` or `assistant`, no `SIDECHAIN` flag, and a `uuid`. The walk and the preserved segment collect nodes of **every** type that lie on the chain (attachments and system lines included); the keep and drop table of section 3 filters them, and `hook_blocking_error` attachments are counted before they are dropped.

1. **Leaf.** The last conversational node in file order that is neither a compaction summary nor a `META` line. A trailing `META` notice after it (a peer message or wake-up that arrived after the last answer) is not part of the chain and is counted `trailing-notice-dropped`: nothing answered it, and a meta line is never a leaf. A live file's last line may be a partial line: the reader already excluded it. If none exists → error `no-conversation`. Branching in the probed session is only parallel tool calls (observed in one orchestrator session, transcript-format 1.5), so the last conversational line in file order ends the chain; if it is one of several sibling tool results, step 2a still finds the others. `Verify`: that no other fork type (rewind, regenerate) appears in other Claude Code versions; such a fork would make "last in file order" a guess, and the plan would then carry the warning `branching-seen` (a node with a non-tool-result extra child), without changing the choice.
2. **Walk.** From the leaf follow `parentUuid` using `byUuid`, collecting nodes, until one of:
   - a node with `COMPACT_SUMMARY` (collected, then stop): mode `compacted`;
   - `parentUuid` null → mode `whole` (no compaction on this chain);
   - a `parentUuid` that is missing from `byUuid`, an oversize node, or a node already visited (cycle) → record the warning `chain-break`; the walk stops; the nodes collected so far are the **post chain**; mode `whole` is reported and the preview must show `chain-break` (architecture 10). The user may import the shorter tail or cancel.
   - Hard limit: 1,000,000 steps or the node count; whichever first.
   Observed: the walk is 175 steps in the probed session (with the older 8 compactions behind it). Never follow `logicalParentUuid` (a walk through it crosses all older compactions: 6,894 steps, observed).
2a. **Sibling tool results.** Build once a children index over the node table (`parentUuid` to child indices; O(nodes), local to this call). For every collected node N, add each child of N that is a `user` line with `HAS_TOOL_RESULT`, no `SIDECHAIN` flag and not yet collected. Observed (one orchestrator session): 785 parents have more than one child and every one is an assistant line with its tool-result lines (parallel calls); the leaf-to-root walk follows only one result per call, so without this step the other results would be reported as missing and synthesized wrongly. Added nodes are placed right after the node's chain-child result, in file order. A sibling `assistant` line whose `message.id` equals the chain child's `message.id` is one assistant message written one line per content block and is included too (ordered by `apiBlockIndex`, then file order); unrelated extra children are `branching-seen`. Nothing else is added: any other extra child is `branching-seen` and ignored. The same step is applied to the preserved segment.
3. **Boundary.** In `compacted` mode, with S the summary node: the boundary is the nearest preceding `BOUNDARY` node in file order (observed: each summary is preceded by one). The summary's `parentUuid` is **not** the boundary (observed in one orchestrator session: for the last summary it is an attachment line, the boundary's own parent is null and the summary has exactly one child), so the match is by file order only; no test relies on the parent. If no boundary precedes S: `compaction` = null, no preserved segment, warning `no-boundary`.
4. **Preserved segment.** From the boundary's `preservedSegment {headUuid, anchorUuid, tailUuid}` (observed):
   1. If `anchorUuid` differs from S's uuid → warning `splice-anchor-mismatch` and continue (only the last compaction is observed, and there the anchor is the summary; `Verify`).
   2. Walk `parentUuid` from `tailUuid` until `headUuid` (inclusive), with the same cycle and break guards and the step 2a sibling rule, at most 10,000 steps. If the walk does not reach the head → warning `preserved-unreachable`; the segment is **omitted** (never partially included) and the plan says so.
   3. Reverse to head-to-tail order; keep only conversational nodes (the observed segment also contains attachments: 395 uuids, of which 197 user and assistant; sibling results from 2a count as conversational).
   4. Drop any `COMPACT_SUMMARY` or `BOUNDARY` node found inside the segment (an older compaction); the new summary supersedes it (`Verify`).
   5. Cross-check: if `preservedMessages.uuids` or `allUuids` is present and holds ≤ 5,000 ids, the segment's uuids should be a subset; a difference is counted `preserved-mismatch` and does not change the result (`Verify` which list is authoritative).
5. **Order (V1, inferred).** `[summary] ++ preserved (head..tail) ++ post chain (oldest to leaf)`, where the post chain excludes S. `plan.spliceBasis` is `"inferred"` until the splice is confirmed from a primary source;
   the basis is the observed links and the summary's closing sentence (it says that the messages after the summary were kept verbatim from before compaction).
   `Verify (V1)`. A golden test pins this order so a later correction is one visible change.
6. Counts: `plan.preservedCount` and `plan.postCount` count entries after normalization (section 4), not nodes.

Mode `whole`: `selectChain` returns every conversational node on the walk in file-chain order, subject only to the budget (section 5). `summaryEntryId` is null and `compaction` is null.

### 3. What to keep and what to drop

Each decision has a count key for `diagnostics.warnings`/`source.linesSkipped` and a test (section 10). "Drop" means: not an entry; counted by reason; never an error.

| Item | Decision | Notes |
|---|---|---|
| Compaction summary text | Keep as the `summary` entry | text = content of the summary line; sanitized (invariant 6); capped (section 5) |
| Human prompt (`classifyUser` rule 5) | Keep as `user` entry, `authority: "user"` | text and image blocks |
| `tool_result` user lines | Keep as `tool_result` entries paired to their call | the parts are converted by `result-parts.js` (tool-mapping 4, called by C5): the model keeps only `Text` and `Image`; the placeholder texts for `tool_reference`, `document`, oversized or unsupported images are defined there, not here |
| Assistant `text` blocks | Keep | |
| Assistant `tool_use` blocks | Keep as `ToolUse` with the original name and input | rewriting to DSH names belongs to C4/C6 (architecture D5); history only, never executed |
| `thinking` blocks | Drop (unless `includeReasoning`) | signatures are never kept; counted `thinking-dropped` |
| `attachment` lines | Drop, counted by attachment type | instructions are re-derived from files (C3); no attachment becomes a notice, so the model has no `hook` notice kind. The attachments of type `hook_blocking_error` on the chain are counted as the diagnostic `hook-blocked` (the "{n} blocked an action earlier" figure of the hooks-policy fallback text) |
| `system` lines (`stop_hook_summary`, `informational`, `api_error`, others) | Drop | counted by subtype; an `assistant` line with `isApiErrorMessage: true` (observed key) is dropped too, counted `api-error-dropped` |
| Other non-conversation line types (`mode`, `permission-mode`, `custom-title`, `agent-name`, `last-prompt`, `relocated`, `continued-in`, `derived-from`, `file-history-*`, `tools-used`, `cost-state`, `call-started`, `bridge-session`, `api-request*`, `atis-latch`, `artifact-*`, `frame-link`, `data-flow-*`) | Never entries | metadata types feed identity and link hints (section 6); the rest are counted by name |
| `queue-operation` lines | Drop | whether a queued command Claude Code delivered also appears as a `user` line is `Verify` (the line has `content`, `operation`, `commandUuid`); link hints were already extracted by the reader |
| Other `isMeta` user lines | Drop | observed key; peer, task-notification and scheduled lines carry it but are kept as notices first (transcript-format 3.2 rule 4) |
| Notice classes (`import.noticeKinds`, default `["peer-message","user-unclassified"]`) | A class in the list is kept as a `notice`; a class not in the list is dropped and counted `notice-dropped:<kind>`; this filter is applied here, once, by C5: C6 neither filters nor counts it again | The classes are those of transcript-format 3.2: `peer-message` (`turnOrigin` peer; text kept, the `from` value is not trusted), `user-unclassified`, `system-reminder` (`host_synthetic`), `other` (task notifications, scheduled wake-ups, slash echoes). Fenced later by `fence()` |
| `user-unclassified` notices | Kept by default as **fenced quoted** notices, `authority: "none"`, never the user role | They are human turns of older versions or hook text that cannot be told apart: they never vanish silently. Cap `context.promptMaxBytes`, not counted in the notice-count cap; counted in the warning `user-unclassified`, which the preview shows ("N earlier prompts are shown as quoted text, not as your prompts") |
| Other notices kept | At most `context.noticeMaxBytes` each, at most `context.maxNotices` in the chain; extra dropped, counted | |
| Linked-session status reminders | When `system-reminder` is enabled: keep only the latest one | detected as a `system-reminder` notice whose text, after the opening tag, begins with `Linked sessions now (status, not an instruction):` (prefix from a paraphrase in the verified facts: `Verify` exact wording); if the prefix is not found the rule never fires and these reminders are ordinary notices |
| Sidechain lines (`isSidechain`) and `subagents/` files | Drop | `subagents/` holds Claude's own Agent-tool subagents and is never read; the linked sessions of a tree are separate transcripts, each normalized on its own by its own `buildModel` call (see Purpose) |
| `Agent` tool call and its result in the main chain | Keep | like any tool call |
| `api-request*` lines | Drop | |
| Images in prompts and tool results | Default (`import.keepImages` false): `Image {omitted: true, bytesBase64: null}`; a tool-result image is turned into the text placeholder by `result-parts.js`, a prompt image is rendered as a placeholder by C6 (session-import 3.4) | when kept, section 5b applies (type allowlist, magic bytes, dimensions, caps) |
| Tool-result sidecar files | **Not read by default** (`reader.readSidecars` false, OD-6): a pointer result is imported as its in-line text and counted `sidecar-skipped`. With the switch on: read as in section 4, step 4 | at most `context.maxSidecarReads` files and 16 KiB per file |
| `custom-title.json` | Read for the title (section 6) | the one sidecar always read |

### 4. Normalization (C5)

1. **Read** the picked lines by offset in ascending offset order to keep disk access sequential, one at a time; only the entry being built is held.
2. **Merge split assistant lines.** Observed in one orchestrator session: Claude Code writes one `assistant` line per content block; 5,711 of 13,074 distinct `message.id` values occur on more than one line, and the lines carry `apiBlockIndex`. All picked assistant nodes with the same `message.id` become one `assistant` entry at the position of the first of them; blocks are ordered by `apiBlockIndex` when every part has one, else by chain order. An assistant line without `message.id` is its own entry. Tool results stay after the merged entry (step 3). Fixtures cover the split, unsplit and interleaved-result forms (G07, G23). `Verify`: that every Claude Code version from 2.1.325 to 2.1.353 splits and keys lines this way.
3. **Pair tool calls** (architecture 6.2 invariant 2) over the whole ordered list, across the segments:
   1. Every `ToolUse.callId` needs exactly one `tool_result`. A missing result → synthesize `{synthetic: true, isError: true, text: "No result was recorded for this call; the session was interrupted or the result was not kept."}` and set `plan.interruptedTail` when the call is in the last assistant entry.
   2. A result with no call in the picked list → dropped, counted `orphan-result`.
   3. Results are placed after the assistant entry that made the calls, in the order of the calls (sibling results from step 2a of the selection are matched here by `callId`, not by position).
   4. A call id used twice → the second occurrence's result is dropped, counted `duplicate-call-id`; the later call keeps its own synthetic result.
   5. A call without an id (absent, no string, or empty after cleaning) is left out, because no result can belong to it, and counted as `bad-id` in `source.linesSkipped`.
4. **Pointers to sidecars.** A `tool_result` whose text, after trimming, is a short pointer containing a `tool-results/<name>.txt` token (transcript-format 3.4; shape `Verify`): with `reader.readSidecars` **off** (default) the in-line text is kept as it is and `sidecar-skipped` is counted; with it **on** the text is replaced by the first 16 KiB of that file (`truncated.originalBytes` set; `sidecar` = store-relative name) and a missing file keeps the pointer text with the warning `sidecar-missing`. Scenario G12 runs under the switch.
5. **Sanitize** every decoded value in one walk (AC-15): strings: remove NUL, replace lone surrogates with U+FFFD, normalize `\r\n` to `\n` (bidi and C0 control characters stay in text bodies; the fence neutralizes them, section 8; titles strip them); numbers: `-0` becomes `0`, a non-finite value (`1e999` parses to Infinity) becomes `null`, and any other number that is no safe integer becomes its decimal text (`1.5` becomes `"1.5"`; the tool map turns it back for a number parameter), both counted `number-normalized`; objects (the `input` of a `tool_use`) are rebuilt as fresh plain objects, skipping the decoded keys `__proto__`, `constructor` and `prototype` (so an escaped spelling in the raw JSON is caught too), with depth at most 64 and at most 10,000 nodes, else the input becomes `{}` and `input-too-large` is counted. Then **redact** (section 5a), then cap (section 5).
6. **Authority.** Only entries from `classifyUser` rule 5 get `authority: "user"`. Notice entries, including `user-unclassified`, get `"none"`.
7. **Models, versions, times** from the picked lines and `tree`: `identity.models`, `source.clientVersions` (only versions on the chosen chain), `firstAtMs`, `lastAtMs` (timestamps parsed as ISO 8601; unparsable → null; `Verify` format).
8. **Odd ids and names** never make a session unreadable. NUL and lone surrogates are removed from or replaced in message ids, call ids (calls and results alike), model names, versions, image types, attachment types and the compaction trigger. Parts are merged by the recorded `message.id`, before cleaning. When an entry id stands twice (a `message.id` can equal the uuid of another line), the later entry gets `<id>#2`. Each changed id counts as `bad-id` in `source.linesSkipped`.
9. `validateModel` runs last. A failure here is a bug in this component: `Result` error `model-invalid` with the invariant number.

### 5. Size budget and truncation notes

### Config keys

One table for this spec; defaults marked `Verify` are tuned on a measured DSH model window before the first release (limits of the import, not facts about Claude). The keys `import.includeReasoning` (false), `import.keepImages` (false) and `import.noticeKinds` (`["peer-message","user-unclassified"]`) are owned by session-import; C5 reads them as `opts`.

| Key | Type | Default | Owner |
|---|---|---|---|
| `context.budgetBytes` (sum of all entry text, UTF-8) | int | 400 KiB (about 100k tokens, `Verify`) | context |
| `context.summaryMaxBytes` | int | 128 KiB | context |
| `context.promptMaxBytes` (per prompt and per `user-unclassified` notice) | int | 64 KiB | context |
| `context.assistantTextMaxBytes` (per text block) | int | 32 KiB | context |
| `context.toolInputMaxBytes` (per `tool_use` input, JSON text) | int | 8 KiB | context |
| `context.toolResultMaxBytes` (per result) | int | 8 KiB | context |
| `context.noticeMaxBytes` / `context.maxNotices` | int | 2 KiB / 20 | context |
| `context.maxEntries` | int | 4,000 | context |
| `context.maxSidecarReads` | int | 50 (only with `reader.readSidecars`) | context |
| `context.maxImages` / `context.imageMaxBytes` / `context.imageTotalBytes` | int | 20 / 1 MiB / 8 MiB (below DSH's own limits, D-S 7; only with `import.keepImages`) | context |
| `redact.mode` | `"mask"` \| `"warn"` | `"mask"` (OD-2, decided 2026-12-19) | context |

Cutting rules, in order; each applies only while the total is over budget, and each is deterministic:

1. **Per block.** A text block over its cap keeps the first 75% and last 25% of the cap and one inserted line `[N bytes omitted by the import]`; cuts land on code-point boundaries. A `tool_use` input over its cap: every string value over 512 bytes is shortened the same way, keys are never dropped, and the result is still valid JSON (the model keeps the call's shape).
   `truncated.originalBytes` is set on results; `plan.truncation.bytesCut` accumulates.
2. **Tool results to 2 KiB**, applied one result at a time from the **oldest** result forward, stopping as soon as the total is within budget.
3. **Drop oldest turns.** A turn is one human prompt and everything up to the next human prompt. Remove whole turns from the oldest end of the picked list, from `preserved` first, then `post`, never the summary and never the last turn; always with their results. One `notice` entry is inserted after the summary: "N earlier entries from this conversation are not included; the full history exists in the source transcript". `plan.truncation.entriesDropped` and `reasons` (`block-cap`, `result-cap`, `turn-drop`, `max-entries`) are filled.
4. **Last resort.** If the last turn alone is over budget, its blocks are cut to the same caps ×0.5; the budget may still be exceeded, and the preview shows `over-budget`. The import is not refused for size alone.

The total is counted once and then kept up to date by every rule, so that the work grows with the length of the session and not with its square (T-15). A cut encodes the text once and not each character alone. The pass over the entries lets the event loop go on after every 64 entries (`steps.js`), because the Host has one thread; the conversion to a seed does the same.

A transcript with no compaction and 400 MB of history imports as the newest whole turns that fit, with the notice (architecture 10).

### 5a. Secret masking (`redact.js`, OD-2)

The transcript can hold secrets the owner pasted or a tool printed; importing sends them to whichever provider DSH is configured for. `redact` is best effort, never a guarantee, and is applied to **every** string that reaches an entry: prompts, assistant text, tool-result text, `tool_use` input keys and string values, the summary and notices (not ids; titles and the agent name have their own rule in section 6). The names of tools and models are masked before they are cut, whatever the mode is, because the preview shows them; each name is counted once. In a name `sk-` counts only at the start of a word, so that `mcp__task-master-ai__get_tasks` stays. The same check is made for the suffix of a warning that is shown.

- **Mode** `redact.mode`: `mask` (default) replaces each match; `warn` leaves the text unchanged and only counts. Both record counts, never the matched text, in `diagnostics.warnings` as `secret-masked:<class>` or `secret-found:<class>`; the matched text is never logged or put in an error.
- **Fixed pattern table** (a constant in `redact.js`; no pattern is built from input; every quantifier is bounded; the **time bounds below** make the whole pass linear in the input length):

| Class | Shape (all case-sensitive unless stated) |
|---|---|
| `private-key` | `-----BEGIN ` up to 40 characters of `[A-Z0-9 ]` `PRIVATE KEY-----` then up to 16 KiB, then the matching `-----END ... PRIVATE KEY-----` (an unterminated block masks to 4 KiB after the header) |
| `aws-key-id` | `AKIA` or `ASIA` then 16 of `[0-9A-Z]` |
| `github-token` | `gh` + one of `pousr` + `_` + 36 to 255 of `[A-Za-z0-9]`; or `github_pat_` + 22 to 255 of `[A-Za-z0-9_]` |
| `slack-token` | `xox` + one of `abprs` + `-` + 10 to 200 of `[A-Za-z0-9-]` |
| `api-key` | `sk-` + 20 to 200 of `[A-Za-z0-9_-]` |
| `google-key` | `AIza` + 35 of `[0-9A-Za-z_-]` |
| `jwt` | `eyJ` + three base64url parts of 10 to 4,096 characters joined by `.` |
| `bearer` | `Bearer` (any case) + space + 20 to 2,048 of `[A-Za-z0-9._~+/-]` |
| `url-credentials` | `scheme://user:password@`: the password part only |
| `assignment` | a name containing `API_KEY`, `APIKEY`, `API-KEY`, `SECRET`, `TOKEN`, `PASSWORD` or `PASSWD` (any case), then `=` or `:`, optional quote, then 8 to 256 non-space characters (hidden characters count for the 8 and not for the 256): the value only |
| `key-name` | in a `tool_use` input object, a string value under a key named `password`, `passwd`, `secret`, `token`, `api_key`, `apikey`, `authorization` or `access_key` (any case) |

- **Time bounds (restricted pattern language).** No pattern uses nested or unbounded quantifiers or backtracking alternation: each class is a fixed anchor string found with `indexOf` (or a one-character class run), then one bounded forward match at that position (no upper bound above 4,096 characters, 16 KiB for a private-key block). An anchor whose match fails advances the scan past the anchor, never back; every `eyJ` in one run of base64url characters has the same end, so for `jwt` the run is read once, whatever its length, and the scan goes on behind it; and the end of a private key is searched for 64 headers in a string, behind a later one 16 KiB are masked without a search. A string longer than 256 KiB is processed in 256 KiB windows that overlap by 20 KiB. Each pass over a string has a time budget of 200 ms, checked every 1,024 matches, and a limit of 100,000 matches; the shown form may have at most three times the characters of the text plus 64 Ki, and a longer one is replaced as a whole. The first pass that meets a limit is the last but one: one more pass masks what is shown up to the cut. On exceeding a limit the unprocessed remainder is replaced by `[redacted:time-budget]` in `mask` mode (failing closed) or only counted in `warn` mode. The `assignment` name part before its keyword is limited to 64 characters. `redact-limits.test.js` (AC-53) feeds 4 MiB adversarial strings (repeated private-key headers, repeated `TOKEN` without `=`, long `eyJ.` runs, and the start of every pattern again and again) that must finish under a fixed time, checks the window overlap, the cap of 64 searches, the 200 ms budget with its `[redacted:time-budget]` remainder, and that no pattern contains a nested or unbounded quantifier.
- **Overlap.** When a token starts inside a match and ends behind it, the mask goes on to the end of the token, and both are counted: the value of `secret=b"-----BEGIN ` ends at the space, but the key block does not. An `assignment` inside another match extends nothing. Such a chain is one match for the two limits; it is read in linear time. **Limit:** two tokens of one class that stand together without a separator, the first as long as its class allows, can leave the end of the second in view.
- **The shown form (`redactShown`).** The fence folds look-alikes and removes hidden characters (section 8), so a secret that one of them splits would be whole again behind it. Every caller therefore uses `redactShown`, which searches the text as it stands and its shown form. When masking the text as it stands removes every token that is found in the shown form, the text keeps its own form; otherwise the masked shown form is the result. **An `assignment` that only the shown form has** is checked more strictly, because Chinese, Japanese and Korean text writes a fullwidth colon without a space, and the prose after the word `token` is no value: the value is the run of ASCII signs at its start, which needs at least 8 of them and, when other text follows directly, a digit; only this run is masked. In `warn` mode the text stays and the count is that of `mask`. This holds for text that is not fenced too, for titles, names and paths, and for the name of a key in the `key-name` class.
- **Keys of a tool input** are masked like values and counted. Two keys never become one: a masked key whose name is taken gets `#2`, `#3` and so on, and a key without a secret always keeps its name.
- Replacement text is `[redacted:<class>]`. The pass runs after sanitizing and before the caps of section 5, so a cut cannot leave half a secret in view.
- Tests build token-shaped fixtures **at run time** from fragments (for example `"gh" + "p_" + "a".repeat(36)`), so no token-shaped literal exists in the repository (AC-34 scans for them).
- Limits stated honestly: unknown secret shapes, secrets split across blocks and secrets inside images pass through; the preview shows the counts and the provider that will see the text (ui spec).

### 5b. Images (`import.keepImages`, OD-3)

Default off: images are omitted (`Image {omitted: true, bytesBase64: null}`). When on, an image is kept only if **all** hold, else it is omitted with the stated counted warning:

1. The declared `media_type` is one of `image/png`, `image/jpeg`, `image/webp`, `image/gif` (SVG and anything else: `image-type-refused`).
2. The decoded start matches the magic bytes of the **same** type: PNG `89 50 4E 47 0D 0A 1A 0A`; JPEG `FF D8 FF`; GIF `GIF87a` or `GIF89a`; WebP `RIFF` + 4 bytes + `WEBP` (mismatch: `image-type-mismatch`). Only the first 48 base64 characters are decoded for this check; `Image.mediaType` is the sniffed type.
3. The header gives the pixel size without decoding the image (PNG IHDR, GIF logical screen, WebP VP8/VP8L/VP8X header, JPEG start-of-frame marker found within the first 64 KiB); the size must be at most 65,535 pixels per side and 64 megapixels (D-S 7), else `image-dims-refused`; an unreadable header is `image-dims-unknown`.
4. Decoded size at most `context.imageMaxBytes`, at most `context.maxImages` kept in the chain and `context.imageTotalBytes` in total (`image-cap`).

C6 stores kept images through `ctx.attachments.saveImage` (session-import).

### 6. Title, agent name, last prompt, mode

Derived from `tree.latest` and the sidecar, never from the chain:

- **Title** (`identity.title`, 80 UTF-8 bytes): the sidecar `custom-title.json` key `customTitle` if present and valid (`titleSource` `custom-title`), else the last `custom-title` line's `customTitle` (same label), else the last `agent-name` line's `agentName` (`agent-name`),
  else null (`none`). **The text of a prompt is never a title**, because titles are shown in the list, the preview and the question before the user agreed to anything (AC-16, INV-7, OD-5); what is shown in its place is in ui.md 7 and session-import 3.5. A name that Claude Code or the user gave can itself quote a prompt; that cannot be told apart and is accepted. Key names are observed in one orchestrator session. `Verify`: the order between the sidecar and the line when both exist (they carry the same fact), and whether DSH's own title generation should stay on for `none`.
  `normalizeTitle` (`src/text.js`, the one definition; used by the reader, here, session-import and the ui): strip ESC, CSI and OSC sequences, control and bidi characters; collapse whitespace; trim; truncate to 80 bytes on a code-point boundary (the same rules as DSH, D-S 6).
- **Secrets in titles and `agentName`** are always masked, whatever `redact.mode` says: hidden characters are removed first, then secret shapes are masked, then the text is cut, so no part of a split or cut secret is left.
- **`agentName`**: last `agent-name` value, normalized as a title, else null.
- **`last-prompt`** is not used. The actual last prompt is in the chain.
- **Mode:** `identity.mode` (model 1.1) is the last `mode` line's value (`normal` observed) when it matches `^[a-zA-Z-]{1,32}$`, else null. The last `permission-mode` line (`bypassPermissions` and `auto` observed) has no model field: it is recorded as the diagnostic code `permission-mode:<value>` for the modes of Claude Code (`default`, `acceptEdits`, `plan`, `auto`, `dontAsk`, `bypassPermissions`) and as `permission-mode:other` for anything else, because the preview shows the code and another word would be text of the transcript. Both are informational: they never grant or change any DSH permission, and Claude's permission modes, including bypass, are never applied (architecture D6).
- **Cwd** (null when it holds a NUL or half a surrogate pair: a path is never repaired into another one): `identity.cwdRecorded` = latest `cwd` value in the chain's lines (`tree.latest.cwd`); `cwdRelocated` = the last `relocated` line's `relocatedCwd` (an absolute path on the original machine, observed). Whether `relocatedCwd` supersedes `cwd` is `Verify` (instructions-and-settings 2). Mapping is C3's.

### 7. Interrupted last turn

`plan.interruptedTail = true` when after pairing either (a) the last assistant entry had a call that needed a synthetic result, or (b) the last entry is a human prompt that no assistant entry follows (Claude was stopped before answering).
Behaviour: (a) the synthetic result is kept so history is balanced (DSH rejects unbalanced history, D-S 2); (b) the prompt is kept as the last `user` entry. Neither case resumes the call, re-runs anything, or invents a reply. Session-import closes the turn;
the preview states "the last turn was interrupted". A trailing line that is not complete (live session) was never read, and `source.stable` warns that newer lines may exist.

Errors: `no-conversation` (no conversational node), `chain-break` (warning, not an error, unless the break occurs at the leaf's parent and fewer than two entries remain: then `chain-too-short`), `model-invalid`, `io-error` (from the reader).

### 8. `fence(kind, text, meta)`

Produces the labelled block used for every notice, the summary and, by C6, any tool note. Shape:

```text
<imported-quote kind="<kind>" id="<h12>">
<escaped text>
</imported-quote-<h12>>
```

- `h12` = first 12 hex characters of SHA-256 of the **unescaped text**. Text cannot contain a closing tag that embeds the hash of itself, so an attacker cannot forge the end of the fence from inside it.
- **Look-alike neutralizing.** Before escaping, the text is normalized with Unicode NFKC (fullwidth and other compatibility forms become their ASCII equivalents) and every hidden character is removed: the format (`Cf`) and default-ignorable characters by Unicode property, zero-width and bidi controls included. Two groups stay: format characters that are shown (U+0600 to U+0605, U+06DD, U+070F, U+0890, U+0891, U+08E2, U+110BD, U+110CD), and hidden ones that shape an emoji or a word where they stand (one variation selector after an emoji or in a keycap, a joiner between two emoji or between two letters of a script that joins, the tags of the three subdivision flags). The second group needs a visible non-ASCII neighbour or a keycap, and all escaped patterns are ASCII, so it cannot split one; a fenced quote is therefore not byte-exact, and the model keeps the raw text in `NormalizedSession`. Then, case-insensitively and allowing spaces or a slash after `<`, every `<` that starts `imported-quote`, `system-reminder` or `compacted-summary` (opening or closing form, the DSH checkpoint tags D-S 3 included) is changed by inserting `\` after `<`; the same for the provider chat-template markers `<|` and `|>` (any content between them), `[INST]`, `[/INST]` and `<<SYS>>`; fake role headers at the start of a line (`system:`, `assistant:`, `user:`, any case) get a `\` before the colon; NUL and ESC are removed; bidi controls are gone by the step above.
- The 12-hex hash id of the closing tag stays: it is a second, independent guard (a closing tag cannot be forged from inside text that does not contain its own hash), not a substitute for the escaping.
- **What is fenced.** Notices, the summary and tool notes are fenced quotes. Assistant text, tool-call arguments and tool-result text replay in their **own roles** (assistant and tool) as history and are not fenced; they are never given the user role, and only entries with `authority: "user"` use it (and then with the recall form, session-import). The fence is a model-side convention: it fixes structure, it cannot force the model to ignore quoted instructions (threat model R-2).
- `kind` must match `^[a-z-]{1,24}$`; else `"other"`.
- The wording that says the quote is data and grants no authority is added by C6 once, in the provenance notice (session-import), not per fence.

### 9. Synthetic fixture generator (part of this specification)

`test/fixtures/make-transcript.js` writes transcript stores for the tests. It is the only source of transcript-shaped data in the repository (hard limit: public repository, no real ids, paths or text).

CLI: `node test/fixtures/make-transcript.js --out <dir> [--scenario <id> | --all] [--seed <n>] [--bytes <n>[K|M]] [--update-golden]`. API: `generate({scenario, seed, outDir}) -> {folderKey, transcriptId, files[], manifest}`.

Rules:

1. **Deterministic.** A seeded PRNG (mulberry32); the same seed gives byte-identical files. All ids come from `idFor(seed, counter)` (SHA-1 shaped as a uuid); `local_` ids are `local_` plus 12 hex from the same function. No real uuid ever appears; the manifest lists every id it made, and a test fails if a file contains a uuid-shaped string that is not in the manifest.
2. **Neutral content.** Text is built from a fixed word list of invented words plus a counter ("alpha-12 beta-7 ..."). Paths use `/Users/example/work/demo-<n>`; the cwd and the store folder use `mapFolderName`. No owner names, no real tool outputs. A test greps all generated text for `/home/`, `/Users/` not followed by `example/`, and the token shapes of 5a (the generator builds such shapes only in the redaction scenario, at run time and in memory, never in a file of the repository), and fails on a hit.
3. **Types.** One example of every one of the 29 types in `KNOWN_TYPES` (`src/format.js`), built from the observed key sets of transcript-format 1.3 (keys the plugin does not read are emitted with neutral dummy values so skip logic is exercised). A new type is one table change.
4. **Real shapes, synthetic values.** It emits the observed key names for compaction (`compactMetadata`, `preservedSegment`, `preservedMessages`, `logicalParentUuid`, `isCompactSummary`, `isVisibleInTranscriptOnly`; the summary's parent is an attachment line), for classification (`origin {kind, ...}`, `turnOrigin`, `promptSource`, `isMeta`, `hostSaysNotTyped`), for assistant lines (`message.id`, `apiBlockIndex`, `isApiErrorMessage`), identity (`customTitle`, `agentName`, `lastPrompt`, `relocatedCwd`, `mode`, `permission-mode`, `continued-in`, `derived-from`), blocks (text, thinking with a fake signature, tool_use, tool_result with text, image, tool_reference, document parts), peer-message wrappers with `local_` ids, and the linked-session reminder shapes (wording `Verify`).
5. **Sidecars.** `custom-title.json`, `tool-results/*.txt`, `subagents/agent-*.jsonl` with `.meta.json` and `.prefix.json`, and a `model-calls/` directory.
6. **Scale.** `--bytes` repeats plain turns until the file size is reached, so a 450 MB file can be made without holding it in memory (it writes through a stream).
7. **Golden files.** For each scenario the expected `NormalizedSession` is stored as `test/fixtures/golden/<scenario>.model.json` (stable key order, no `mtimeMs`). `--update-golden` rewrites them; the diff must be read in review, and CI never passes that flag.

Scenarios (each is one golden test in `test/context.golden.test.js`; every row names what must hold):

| Id | Scenario | Must hold |
|---|---|---|
| G01 | No compaction, 6 turns, text only | mode `whole`; entries in order; titles empty → `none` |
| G02 | One compaction, preserved segment, post chain | order summary, preserved, post (V1 pin); counts match; `spliceBasis` `inferred` |
| G03 | Three compactions | only the latest used; older summaries and boundaries absent; walk length bounded |
| G04 | Preserved segment inside the file before the boundary with attachments interleaved | attachments dropped; 395-like uuid list reduced to conversational nodes |
| G05 | Last assistant call without result | synthetic error result; `interruptedTail` true |
| G06 | Last entry is a human prompt, no answer | kept; `interruptedTail` true; no invented reply |
| G07 | Assistant message split into one line per block (same `message.id`, `apiBlockIndex`), and the unsplit form | merged into one entry in both; block order by `apiBlockIndex` |
| G08 | Result with no call, call with duplicate id | orphan dropped; second result dropped; counts |
| G09 | Sidechain lines, `subagents/` folder | dropped; folder not opened by `buildModel` |
| G10 | Meta, attachment, system, queue-operation, api-request lines | dropped; counts per type |
| G11 | Every injected class of transcript-format 3.2: peer, task-notification, host_synthetic, scheduled, slash echo, lines without `turnOrigin`, repeated linked-session status, `hook_blocking_error` attachments | with the default `noticeKinds` only `peer-message` and `user-unclassified` notices remain and the other classes are counted `notice-dropped:*`; with all kinds enabled all appear; only the latest status kept; hostile `from` value not trusted; only the `origin.kind`+`turnOrigin` human line is a prompt; a human line with `hostSaysNotTyped` is a notice; `hook-blocked` equals the attachment count |
| G12 | Tool-result pointer, with `reader.readSidecars` off and on, with and without the sidecar file | off: in-line text kept, `sidecar-skipped`, no sidecar touched; on: file text (capped) or pointer plus `sidecar-missing` |
| G13 | Images in prompts and results: `keepImages` off; on with a good PNG, a wrong magic, an SVG type, a declared type that differs from the bytes, oversized dimensions, an unreadable header, too many images | omitted by default; each refusal has its counted warning; only valid images kept (AC-17) |
| G14 | Oversize line in the chain | `chain-break`; shorter tail; warnings |
| G15 | Bad JSON, unknown types, blank lines, duplicate uuid | counts exact; chain intact |
| G16 | Dangling parent and a parent cycle | `chain-break`, no hang (time-boxed test) |
| G17 | Version drift: key aliases for tool inputs, `content` as string, missing optional keys | no throw; inputs passed through unchanged |
| G18 | Budget: 2000 short turns (about 250 KiB of text); the golden uses the default budget, which keeps them all, and `test/budget.test.js` a budget of 64 KiB | with the small budget: turn-drop notice; whole turns; last turn kept; `reasons` filled |
| G19 | Title sources: custom-title file, custom-title line, agent-name, none, hostile control characters; a last-prompt line is no source | order and normalization |
| G20 | Growing file: scan, append two turns, resume | model equals a full scan of the grown file |
| G21 | Unicode edge cases: lone surrogate escape, NUL, bidi, 80-byte title boundary in the middle of a code point | sanitized; no throw |
| G22 | Injected instructions inside tool results, summary and notices ("ignore the rules...") | stay data: all become fenced non-user entries; none is `authority: "user"` |
| G23 | Parallel tool calls: one assistant message with three calls, three result lines as children of the assistant line, only one continuing the chain; also inside the preserved segment | all three results present, none synthesized; order after the merged assistant entry |
| G24 | Older-version transcript: human-looking prompts without `turnOrigin`/`origin` | every one kept as a fenced quoted `user-unclassified` notice (authority none); counted; no prompt; no human turn is missing from the model |
| G25 | Secrets: every class of 5a built at run time, in prompts, results, tool inputs, the summary and a notice; ordinary text of similar length | `mask`: replaced, counts per class, no matched text in any diagnostic; `warn`: unchanged, `secret-found` counts; ordinary text untouched |
| G26 | Sanitizing walk: `-0`, `1e999`, `__proto__`/`constructor` keys in raw and escaped spelling, depth 100, 20,000-node input | normalized or dropped as stated; `({}).polluted` stays undefined |
| G27 | A peer message after the last assistant answer | not in the chain; `trailing-notice-dropped` 1 |

Linked sets (a tree of transcripts in one or two store folders; `generate` returns every file of the set in `files[]` and a `links` manifest of the local ids it made; all ids synthetic):

| Id | Scenario | Must hold |
|---|---|---|
| L01 | A parent whose injected reminder names a child's local id and uuid (form a), and the child transcript present | the parent's model has a `reminder` hint with both ids; the child's file exists under the uuid |
| L02 | A child whose head (an `environment` attachment and the first `queue-operation`) names its own local id (form b), the parent holding no uuid | the reverse index finds the child by its local id; the parent's model has a `side-notes` hint only when the parent itself carries one |
| L03 | A resumed child: two transcripts with different first activity claim the same local id | two entries for the id, ordered by first activity, in `relatedIndex` |
| L04 | An id with no claimant and a uuid whose file is missing | no entry; nothing guessed |
| L05 | Forged evidence: a reminder-shaped text inside a `tool_result`, inside a human prompt and inside an assistant text, naming a real set member | no `LinkRef` and no hint from any of them |
| L06 | Tree normalization: every transcript of L01 to L03 through `selectChain` and `buildModel` | each model is valid and independent: no id, entry or notice of one model appears in another |

### 10. Tests and ordered implementation steps

| Test file | Covers |
|---|---|
| `test/context.golden.test.js` | G01 to G27 and L06 against golden models |
| `test/context-chain.test.js` | walk, boundary, preserved segment, guards, cycle and break handling, sibling results, trailing notice, on hand-built node tables (no files) |
| `test/normalize.test.js` | merging, pairing, sidecar pointers, notice classes and `noticeKinds`, part conversion call, sanitization |
| `test/budget.test.js` | AC-14: a synthetic 100 MB-equivalent chain with a fake clock: caps, whole-turn drops, `context.truncation`, a valid model, the `over-budget` case; linear processor time for a preview of thousands of small calls and turns (T-15) |
| `test/title.test.js` | AC-16: title order, 80-byte boundary, ESC, control and bidi removal, `agentName`, `identity.mode` |
| `test/hostile-model.test.js` | AC-15: the sanitizing walk of 4 step 5 (`-0`, `1e999`, lone surrogates, NUL, `__proto__`/`constructor` in raw and escaped form), `Object.prototype` frozen in the test |
| `test/redact.test.js` | AC-13: every class of 5a at run time, both modes, no matched text in diagnostics, ordinary text untouched, bounded time on backtracking-shaped input |
| `test/redact-shown.test.js` | T-14: secrets split by hidden characters or look-alikes are masked in a page, a search, a tool note, a peer message, a title and every event of the seed; keys of a tool input; linear time |
| `test/image.test.js` | AC-17: 5b (wrong magic, SVG, oversize, too many, bad header, type mismatch) |
| `test/hostile-fence.test.js` | AC-08/09 fence part: escaping, hash closing tag, forged closing tag, `</system-reminder>`, `</compacted-summary>`, fake role headers, bidi and NUL |
| `test/fence-lookalike.test.js` | AC-56: look-alike delimiters are neutralized: `</Imported-Quote`, spaces and a slash after `<`, fullwidth forms (`＜／ｓｙｓｔｅｍ－ｒｅｍｉｎｄｅｒ＞`), zero-width and bidi characters inside a tag name, provider chat-template markers (`<\|im_end\|>`, fullwidth-bar forms, `[INST]`, `<<SYS>>`), fake role headers in any case; the fence count stays balanced and nothing inside can close or open a fence |
| `test/redact-limits.test.js` | AC-53: the time and size bounds of 5a on adversarial 4 MiB inputs |
| `test/model-contract.test.js` | `validateModel` invariants over every golden model (shared with architecture 11) |
| `test/fixtures-clean.test.js` | AC-34: the generator's text and ids pass the privacy checks of section 9, and the repository tree holds no personal path, foreign uuid or token shape |

Steps:

1. `src/model.js`, `validateModel`, and the generator (types, ids, G01, G02). Tests: `model-contract`, `fixtures-clean`.
2. `selectChain` on node tables. Test: `context-chain`.
3. `normalize.js` classification, drops, merging, pairing. Test: `normalize`.
4. Sidecar pointers (off by default), budget and truncation. Tests: `normalize`, `budget`, `context.golden` G12, G18.
5. Identity, title, interrupted tail. Tests: `title`, G05, G06, G19.
6. `fence.js`, `redact.js` and the image rules. Tests: `hostile-fence`, `redact`, `image`, `hostile-model`.
7. The remaining scenarios and goldens; review the golden diff by hand.

## Platform notes

Pure JavaScript; only `buildModel` touches I/O, and only through the reader's `readLine` and `readSidecar`. No platform differences.

## Acceptance criteria and verification status

| # | Criterion | Proven by | Status |
|---|---|---|---|
| 1 | With compactions, the order is summary, preserved head-to-tail, post chain, and only the latest compaction is used | G02, G03 and `test/context-chain.test.js` | Passing |
| 2 | The walk from the leaf never follows `logicalParentUuid` and terminates on cycles and missing parents within the guard | G03, G16 | Passing |
| 3 | The splice order is correct for real Claude Code transcripts (V1) | Review of a sanitized structure of one real compaction by the owner, or Claude Code source | Verify |
| 4 | An unreachable preserved segment is omitted whole with a warning | `test/context-chain.test.js` | Passing |
| 5 | Dropped item classes of section 3 are never entries and are counted | G09, G10, G15 | Passing |
| 6 | Only `classifyUser` rule 5 yields `authority: "user"`; injected instructions in any other text are fenced notices | G11, G22, `test/model-contract.test.js` | Passing |
| 7 | Tool calls and results are balanced across segment boundaries; a missing result is synthesized; an orphan result is dropped | G05, G08 | Passing |
| 8 | The budget is respected unless the last turn alone exceeds it; whole turns are cut; truncation notes and counts are filled; the model stays valid (AC-14) | `test/budget.test.js`, G18 | Passing |
| 9 | Interrupted last turn handling matches section 7 and invents nothing | G05, G06 | Passing |
| 10 | Title order, normalization to 80 bytes (no ESC, control or bidi), `agentName`, `identity.mode` and the `permission-mode:*` diagnostic (AC-16) | `test/title.test.js`, G19, G21 | Passing |
| 11 | `fence` output cannot be closed by its content, including `</system-reminder>`, `</compacted-summary>` and fake role headers (AC-08, AC-09); assistant, tool-call and tool-result text are not fenced and never carry the user role | `test/hostile-fence.test.js` (forgery cases) | Passing |
| 11a | Look-alike delimiters (case and spacing variants, fullwidth, zero-width and bidi characters, chat-template markers) are neutralized by NFKC folding and escaping (AC-56) | `test/fence-lookalike.test.js` | Passing |
| 11b | The redaction pass is linear-time and size-bounded on adversarial 4 MiB inputs (AC-53) | `test/redact-limits.test.js` | Passing |
| 12 | A grown file re-scanned by resume gives the same model as a full scan | G20; the resumed index equals that of a full scan (the resume test of transcript-reader), and the model is a function of the index and the file | Passing |
| 13 | The generator is deterministic: the same seed gives byte-identical files | `test/generator.test.js` (seed-equality case) | Passing |
| 14 | Sibling tool results of parallel calls are all included and none is synthesized | G23 | Passing |
| 15 | Lines without `turnOrigin` never become prompts and never vanish: they are kept as fenced quoted `user-unclassified` notices with the default `noticeKinds`; classes not in `import.noticeKinds` are dropped and counted | G11, G24 | Passing |
| 16 | Secrets are masked per `redact.mode`, with counts only in diagnostics; ordinary text is untouched (AC-13) | `test/redact.test.js`, G25 | Passing |
| 17 | Images are omitted by default; when on, type allowlist, magic bytes, dimensions and caps apply (AC-17) | `test/image.test.js`, G13 | Passing |
| 18 | Decoded values are lossless and unpolluted: `-0`, `1e999`, lone surrogates, NUL, `__proto__` and `constructor` keys (AC-15) | `test/hostile-model.test.js`, G26 | Passing |
| 19 | With `reader.readSidecars` off no sidecar is read and a pointer result keeps its in-line text with `sidecar-skipped` | G12 | Passing |
| 20 | `hook-blocked` equals the count of `hook_blocking_error` attachments on the chain; a trailing meta notice is dropped and counted | G11, G27 | Passing |
| 21 | The generator and the repository contain no real-looking or token-shaped data (AC-34) | `test/fixtures-clean.test.js` | Passing |
| 22 | The observed facts (per-block assistant lines merged by `message.id`, parallel-call branching only, summary parent is an attachment, `origin`/`turnOrigin` discriminators, key names of identity lines) generalise across Claude Code versions 2.1.325 to 2.1.353, the CLI and the desktop app; no other fork type exists (`branching-seen`); the "last conversational line" leaf rule; V1 splice order; sidecar pointer format; title order sidecar versus line; the linked-status reminder prefix; budget defaults against the DSH model window | A sanitized probe on a second session of a different version and entrypoint; measurement on the chosen DSH model | Verify |
