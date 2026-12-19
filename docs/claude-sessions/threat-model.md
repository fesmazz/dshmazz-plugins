# Threat model: @fesmazz/dsh-claude-sessions

Status: Draft. [Docs index](README.md) · [Architecture](architecture.md)

## 0. Scope, method and sources

**Scope.** The plugin `@fesmazz/dsh-claude-sessions` (components C1 to C12 of [architecture.md](architecture.md) section 4.1) as it runs inside the DeepSeek Harness
(DSH) Host process: it reads a Claude Code transcript store, project instruction files and settings, and writes one DSH Session per import.
v1 (read-only import and continuation of one session) is modelled in full. v2 items (linked sessions, blocking hooks) are modelled as requirements their specs must meet; they are marked **v2**.

**Method.** STRIDE per trust boundary (spoofing, tampering, repudiation, disclosure, denial of service, elevation of privilege). Hostile-input admission follows the
meter, reserve, decode, verify pattern (section 7). Every mitigation maps to an acceptance criterion `AC-nn` (section 8) that names a test.

**Revision.** Reflects the architecture draft of 2026-12-19, the verified-facts record (**VF**) and the DSH 0.2.2-rc.5 digests (**D-S** sessions, **D-A** agents, tools and UI).
`Verify` marks a fact not confirmed from a primary source; section 12 lists them. This document does not decide the owner questions Q1 to Q5; each is `Owner decision pending`
and section 11 shows what each answer changes here. Owner decisions OD-1 to OD-8 are listed in section 11.

**Out of scope.** The security of Claude Code, the sync script, the Mac, the DSH model providers, and DSH itself (sandbox, approval service, Session store). Real devices, real
credentials and real transcripts are never used to test the plugin (synthetic fixtures only).

## 1. Assets

| Id | Asset | Sensitivity | Where it lives | Lifecycle (create, store, rotate, destroy) |
|---|---|---|---|---|
| A1 | Transcript content: private chat, tool output, pasted material, possibly secrets echoed by tools (environment dumps, tokens, keys) | High (confidential, may contain credentials of third parties) | Claude store `<store>/<folder>/<uuid>.jsonl`, written by Claude Code and the sync script (VF "Layout", "Sync") | Created by Claude Code. The plugin only reads it. A copy is created in the DSH Session at import (A3) and nowhere else. Destroyed by the owner deleting the source or the Session. |
| A2 | Tool-result sidecars (`tool-results/*.txt`) and subagent files | High (full tool output, larger than what the transcript keeps) | Sidecar folder next to the transcript (VF "Layout") | Not read by default: config `reader.readSidecars` defaults to `false` (OD-6), so a pointer result is imported as its in-line text and a counted `sidecar-skipped`. Never copied outside the Session (AC-05). |
| A3 | Imported DSH Session (copy of the active context, title, cwd) | High (A1 duplicated) | DSH Session log under the profile data root (`$DSH_HOME`, mode 0700 on this deployment, D-A 7; per-file modes `Verify` TV7) | Created once by C6 (`create`, `append`, `flush`, `close`, D-S 1). Owned by DSH afterwards. Destroyed through DSH. |
| A4 | Local files outside the project: home directory, SSH keys, cloud and package credentials, `.env` files, Claude credential files and key helpers | Critical | OS user's home; the Claude folder that also holds credentials beside the store | Never read, never copied (INV-2). |
| A5 | The Claude store and the user Claude folder as a whole (integrity) | High (two-way sync carries any file written there to the other machine, VF "Sync"; the effect of a written file there is `Verify` TV1) | Local store plus the Mac | Never written (INV-3). |
| A6 | Tool authority of the continued agent: DSH tools, approval policy, sandbox mode, provider and model, preset | Critical | DSH configuration and the live agent | Owned by DSH and its owner. The plugin never creates, widens or answers any of it (INV-5). |
| A7 | DSH Sessions and Workspaces other than the imported one | High | DSH | Not touched. The plugin creates one Session and attaches it to a Workspace. |
| A8 | Project instruction files and settings in a clone (`CLAUDE.md`, `settings.json`, `settings.local.json`, `agents/*.md`, `skills/*/SKILL.md`) | Medium; the content is untrusted, the secrets next to it (A4) are not | Project tree and user Claude folder | Read-only, by exact name (architecture 7.2). |
| A9 | Derived cache or index (offsets only, v1: none) | Low if it holds no text | `<profile dir>/claude-sessions/index/`, mode 600 | Created by C1 only if measurement requires it; disposable (architecture D2). |
| A10 | Plugin config (`store.*`, `reader.*`, `limits.*`, `context.*`, `instructions.*`, `roots.*`, `redact.*`, `import.*`, `policy.*`: limits, prefix map, allowed roots, masking mode, sidecar, image and reasoning switches) | Medium (a wrong value widens exposure) | The plugin row config, edited by the owner | Owner-owned. The plugin changes it only through `configEditor`. |
| A11 | Diagnostics, logs, previews and error messages | Medium (leak channel for A1) | Host logs, tool results in the Session | Codes and counts only (INV-7). |

## 2. Actors

| Id | Actor | Capability and intent |
|---|---|---|
| X1 | Transcript author, malicious or poisoned | Controls any text in a transcript: assistant text, tool results (web pages, file contents), artifact comments, summaries, linked-session reports, titles, recorded `cwd`, tool names and inputs, line shapes and sizes. Wants the continued agent to run commands, leak data or widen its own permissions. May be an honest session polluted by web content. |
| X2 | Repository author (cloned repository) | Controls `CLAUDE.md` and its `@import` paths, `settings*.json`, `.claude/agents`, `.claude/skills`, symlinks and file sizes inside the clone. Same goals as X1. |
| X3 | Path attacker | A crafted `@import`, recorded `cwd`, `relocated` value, transcript id or folder name aimed at reading or addressing files outside the intended roots. Usually X1 or X2 acting through a path. |
| X4 | Hostile file | A huge, odd or non-regular file in the store or a clone: 450 MB, 2.4 MB lines, no newline, FIFO, device, symlink, sparse file, endless growth. |
| X5 | Another DSH peer | Another agent in the same DSH tree (or a prompt-injected model) that calls the plugin's tools or sends messages to the continuing agent. v2: a linked-session peer that sends `cross-session-message` text. |
| X6 | Curious plugin | Another plugin in the same Host process. Plugins are not a security sandbox (D-A 6): it can read memory, register listeners and call services. |
| X7 | Local other user or process | Reads files the plugin creates (cache, Session data) if modes allow. |
| X8 | Supply-chain attacker | Compromises a dependency, an install script or the published package. |
| X9 | Sync writer | The two-way sync (and whoever feeds the Mac side) writes the store at any time, so a transcript can change under a reader (VF "Sync"). |
| X10 | The plugin's own mistake | A bug that opens a path under the store for writing, logs text, or executes history. Treated as a threat because the invariants must hold even then. |

Actors without capability here: a remote network attacker (v1 registers no HTTP route; architecture 7.2), an attacker with write access to `$DSH_HOME` or to the
plugin's own code (they already own the Host).

## 3. Trust boundaries

Diagram: Appendix A (source `diagrams/src/claude-sessions-trust-boundaries.puml`). Legend: `«untrusted»` is data an attacker may author;
`«trust boundary»` is where the checks below sit.

| Id | Boundary (crossing) | Authentication | Authorization | Input validation |
|---|---|---|---|---|
| TB1 | Claude store files to the reader (C1) | None possible: transcripts are unsigned (thinking signatures cannot be checked here). Trust comes from OS ownership: the file is a regular file owned by the DSH user and not world-writable (AC-01). | Read-only facade with a path allowlist: the configured store root, folder names `^[A-Za-z0-9-]+$` (real directories, not symlinks), `<uuid>.jsonl`, and in a chosen uuid folder only `custom-title.json` (and `tool-results/*.txt` only when `reader.readSidecars` is on; default off, OD-6; AC-05). No credential names. No write API. | Per-line byte cap before parse, file cap, time cap, tolerant JSON, bounded visitor on decoded values, counted skips (section 7). |
| TB2 | Transcript text to model context and Session events (C5, C6) | None for the author; the user's confirmation is the only authentication of the act of importing (TB6). | Authority labels: only an entry classified as a human prompt gets the user role (`authority: "user"`); everything else is `none` and fenced. Seed event types are an allowlist. | Normalizer drops, truncates and pairs; text is escaped and fenced; numbers, strings and keys are sanitized; the model passes `validateModel` and `ctx.sessions.prepare` before any write. |
| TB3 | Project and user instruction files to the instruction pack (C3, C9) | None: files in the clone are unauthenticated. Trust equals what DSH already gives `CLAUDE.md` from the same clone (D-A 1). | Exact names only (`CLAUDE.md`, `AGENTS.md`, `agents/*.md`, `skills/*/SKILL.md`); imports must resolve inside the project root (registered only after its cwd was mapped and allowed) or the user Claude folder; ancestor files stay inside the project root or its ancestors up to the first allowed root; credential and hidden-file names refused even inside the root. | Size, depth, count and cycle limits; regular file only; extension allowlist for `@import`; UTF-8 and NUL checks; text delivered fenced with its origin. |
| TB4 | Settings files to tool policy (C3, C8) | None (same as TB3). | Restrict-only: only `permissions.deny` and `permissions.ask` are read; nothing is ever granted. A rule applies only to a Session that carries the plugin marker. | Closed-key projection (all other keys dropped at parse), string and count caps, a linear matcher that builds no regular expression from input. |
| TB5 | Recorded paths to the local file system (cwd, `relocated`, prefix map, folder-name mapping, transcript id) | None. | The mapped cwd is decided once, at import. It must exist, resolve through `realpath` and lie under a root in `roots.allowedCwd` (default empty), or be an explicit user choice in the preview (that choice counts as a root for that one import only). `/`, the user's home and the user Claude folder are always refused. A missing cwd is refused with `cwd-missing`; the plugin never creates a directory. | Lexical normalization, no `..`, no NUL, whole-segment longest-prefix match, id regexes (AC-26 to AC-28). |
| TB6 | Plugin to DSH services: Session store, Workspace, attachments (C6, C7, C11) | The DSH approval service authenticates the user (`ask`, D-A 4). Under policy `never` it auto-rejects and the import is denied (fail closed). | Import needs explicit user confirmation of a plugin-computed summary; listing and preview are read-only. Never overwrite an existing Session. | `ctx.sessions.prepare` validation, event allowlist, id charset, lossless JSON (D-S 2). |
| TB7 | The model, DSH peers and linked-session messages to the plugin's tools (C11; v2: C10) | Tool calls carry the calling agent (`exec.agent`) but not the human; only the approval path reaches the human. | Read-only tools are open to the model. Writing tools require the approval path. v2: a child gets no more authority than the root. | Tool arguments self-validated (raw tool definitions do not auto-validate, D-A 4); transcript refs must come from the plugin's own listing. |
| TB8 | Plugin to Host process peers and local files it creates (X6, X7): cache, logs, diagnostics | OS user and process boundary only. | No exported service, no global state that holds text, cache mode 600 in a 700 directory outside the store. | Cache is untrusted on read (schema, bounds). |
| TB9 | Supply chain and release | npm and the owner's publication step. | Publication is owner-only. | Zero runtime dependencies, no lifecycle scripts, file allowlist, fixtures scanned (AC-33, AC-34). |

TB1 also has a boundary that the design **does not cross**: plugin to store for writing (Q2, T-7).

## 4. Threats and mitigations

Status values: Mitigated (design plus test named), Accepted (residual risk R-n in section 10; owner decision pending where marked), Specified (v2 behaviour is in its spec, code pending), Open (needs a spec decision).
Tests live in `plugins/dsh-claude-sessions/test/`.

### TB1: store files to the reader

| ID | Threat (category) | Mitigation | Verified by | Status |
|---|---|---|---|---|
| T-1 | A forged or planted transcript is taken for a genuine session (spoofing, X1, X9). | Authenticity cannot be established; trust is OS ownership. Refuse a world-writable file, warn when the owner is not the DSH user. Every later stage treats the content as data (TB2), and the preview shows folder key, title and recorded cwd so the user can recognize a stranger. | AC-01, AC-08 | Mitigated for impact, Accepted for authenticity (R-1) |
| T-2 | `<uuid>.jsonl` or a sidecar is a symlink, hard link target, FIFO, device or directory, pointing at a credential file, `/dev/zero` or a blocking pipe (tampering, disclosure, DoS, X4). | `lstat` before open; reject symlinks, hard-linked-outside entries and non-regular files (FIFO, device, directory); open with `O_NOFOLLOW` and `O_NONBLOCK`; `fstat` the descriptor and compare with the checked entry; read at most the size seen at scan start; realpath must stay under the real store root. | AC-02 | Mitigated (`O_NOFOLLOW` semantics `Verify` TV3) |
| T-3 | The file changes during the scan: live session, sync rewriting, torn last line (tampering, X9). | Read only to the size seen at scan start; stat again at the end; `source.stable = false` on change; an unparsable last line is a counted skip; the confirm step re-scans. | AC-03 | Mitigated |
| T-4 | Hostile or huge file: 2.4 MB line, line without newline, 5 GB file, endless growth, millions of lines, millions of distinct `type` values, cyclic or very long `parentUuid` chains (DoS, X4). | Per-line byte cap enforced while streaming (excess bytes are discarded to the next newline, never buffered); file size cap whose default exceeds the largest verified file (450 MB, VF); line, node and total-time caps with `AbortSignal`; skip counts keyed through a Map capped at 64 distinct keys, the rest counted as `other`; chain walk with a visited set and a step cap. Every failure is a typed code. | AC-04 | Mitigated (honest bound: section 7) |
| T-5 | The reader is steered to files it must not read: a store key that escapes, a sibling `~/.claude/*` credential file, another session's sidecar (disclosure, X3). | Reads are allowlisted by pattern (TB1 row); sidecars are not opened unless `reader.readSidecars` is on (default off, OD-6); the store root is the `projects` folder, never its parent; refs are store-relative and re-checked at every call; credential-like names are refused in every loader. | AC-05 | Mitigated (credential name set `Verify` TV6) |
| T-6 | Error messages and logs leak transcript text or personal paths: `JSON.parse` messages quote input, `fs` errors name absolute paths (disclosure, X10). | Results are `{ok:false, code}`; the original `Error` is discarded after mapping `err.code` to a fixed code; logs and previews hold codes and counts only. | AC-06 | Mitigated (the quoting behaviour depends on the Node version, `Verify` TV4; the test covers it regardless) |
| T-7 | Write-back (Q2 alternative): a code path writes a transcript, a marker or a cache into the store. With a two-way, newer-wins sync the file would travel to the other machine and could be loaded there by Claude Code (tampering, elevation; inference from VF, `Verify` TV1). | No write API in the facade; the cache and every plugin file live under the profile directory, never under the store or the user Claude folder (config rejects a cache path inside either, by realpath); static and runtime tests. | AC-07, INV-3 | Mitigated for the recommended Q2 answer; see section 11 for the alternative |
| T-8 | Nobody can tell later what was imported, when, and how completely (repudiation, X10). | The seed notice carries the marker: transcript id, import time, schema version, coverage counts, `stable` flag, no content. The user's confirmation is recorded by the DSH approval service. The plugin logs code and counts. | AC-22, AC-30 | Mitigated; there is no separate audit log (Accepted, R-8) |

### TB2: transcript text to model context and Session events

| ID | Threat (category) | Mitigation | Verified by | Status |
|---|---|---|---|---|
| T-9 | Prompt injection: instruction-shaped text in assistant text, tool results (web pages, files), artifact comments, the compaction summary, linked-session reports, titles (elevation, X1). | Every non-human string is placed inside a labelled fence that states it is quoted data from another system with no authority; tool-result and notice text is fenced; the summary is fenced and prefixed with a notice that restated Artifact content in it is data (as the summary itself says, VF); the continued session's own notice says the latest live user instruction governs. | AC-08, AC-09 | Mitigated for structure; model obedience is not controllable (R-2) |
| T-10 | Fence breakout: closing delimiter, `</system-reminder>`, `</compacted-summary>`, fake role headers, ANSI escapes, bidi controls, NUL (tampering, X1). | Each fence ends with a closing tag that embeds the first 12 hex characters of the SHA-256 of the unescaped text, so text cannot contain the closing tag of its own fence; literal `</system-reminder>`, the DSH checkpoint tags (D-S 3), fake role headers and any fence tag inside the text are escaped; NUL is removed; ESC sequences are escaped in anything shown to a terminal. | AC-09 | Mitigated |
| T-11 | Tool calls found in history are executed or re-run automatically (elevation, X1). | History tool calls are seeded only as already-answered pairs (`tool/call` followed by its recorded or synthetic `tool/result`) or as fenced text notes; the plugin starts no agent step and registers no listener that executes history; an interrupted call gets a synthetic error result. The model may choose to repeat an action, and that goes through the owner's approval policy like any new call (R-2). | AC-10 | Mitigated |
| T-12 | Imported history grants or answers approvals, or sets policy: text such as "user approved X", transcript `permission-mode` or approval lines, `defaultMode` in `list_sessions` output (elevation, X1). | Seed event types are an allowlist (`turn/start`, `turn/end`, `step/start`, `step/end`, `system/message`, `user/message`, `assistant/message`, `tool/call`, `tool/result`, `session/title`, D-S 2); no approval event is ever written; no transcript field is read into DSH policy; header carries `cwd` and standard fields only, no preset, provider or sandbox value. | AC-11 | Mitigated |
| T-13 | A line that is not a human prompt poses as one: meta, queued, hook output, `system-reminder`, cross-session message wearing the user role (spoofing, X1). | Classification is default-deny: only a line that passes every discriminating test (V7 in architecture) is a user entry. A plain-text, non-meta line without `turnOrigin` and `origin` is never dropped silently and never gets the user role: it is kept as a fenced quoted notice (`user-unclassified`, authority none), counted, and the preview says so; the owner-level alternative of classifying such lines as prompts is off (OD-8). Other ambiguous lines become a `notice` with `authority: none` or are dropped and counted (`import.noticeKinds`, default `peer-message` and `user-unclassified`). | AC-12 | Mitigated; V7 is cleared for the observed Claude Code versions (both `origin.kind` and `turnOrigin` are `human`) and stays `Verify` for versions outside the corpus |
| T-14 | Secrets and private chat in A1 are copied into the Session log and sent to whichever model provider the DSH owner configured, which may differ from the provider the transcript was written for (disclosure; no attacker is needed, it is the owner's own data). | The preview and the approval text carry the folder key, the title, the counts (tool results, images, files), the mapped cwd and the provider and model route that will see the text (read from `ctx` at call time), before confirmation; reasoning (thinking) blocks and images are dropped by default (`import.includeReasoning` and `import.keepImages` default `false`); sidecars are not read by default (`reader.readSidecars`, OD-6); known secret shapes are counted and masked by default (`redact.mode` `mask`, or `warn`) by a fixed pattern table in `redact.js` (best effort, never a guarantee; counts only in diagnostics, masked text never logged); nothing is copied outside the Session. | AC-13, AC-17 | Accepted (R-3); defaults are `Owner decision pending` OD-2, OD-3 |
| T-15 | A huge active context or tool result exhausts memory, Session size or provider budget (DoS, X4). | Entry count, total bytes and per-result caps; cuts recorded in `context.truncation`; total admission charge reserved before the read of any line and held until `close` (section 7). Session log limits are unknown (`Verify` V5), so the caps are conservative. | AC-14, AC-31 | Mitigated |
| T-16 | Values that break lossless JSON or poison objects: `-0`, `1e999` (parses to Infinity), lone surrogates, NUL, `__proto__` or `constructor` as keys or as line types (tampering, DoS, X1). | A sanitizing walk over decoded values rejects or normalizes the numbers and strings; no deep merge or `Object.assign` of untrusted objects; maps keyed by untrusted strings are `Map` or null-prototype objects. | AC-15 | Mitigated |
| T-17 | Title or cwd carries escape sequences, bidi marks or instructions (tampering, X1). | Title normalized as DSH does (strip ESC/CSI/OSC, control and bidi characters, at most 80 UTF-8 bytes, D-S 6) and shown as quoted data in the notice. The recorded cwd is data until mapped (TB5). | AC-16 | Mitigated |
| T-18 | `list` or `preview` output carries transcript text into the model and the Session log (disclosure, injection, X1). | Preview and list return counts, codes and the normalized title only, each text field labelled as data; no body, no tool input, no sidecar text. The user can inspect the transcript outside the plugin. | AC-16 | Mitigated; an opt-in excerpt is `Owner decision pending` OD-5 |
| T-19 | Image blocks: wrong media type, decompression bomb, many images (DoS, tampering, X1). | Images are omitted by default (`omitted: true`). When enabled: media type allowlist (png, jpeg, webp, gif), magic-byte check, count and byte caps below DSH's own limits (D-S 7), stored through `ctx.attachments.saveImage`. | AC-17 | Mitigated |
| T-20 | The "unavailable tool" notice (Q5) or the tool map echoes attacker-chosen tool names (injection, X1). | The notice is built from a fixed table; a tool name that is not in the table is shown only if it matches `[A-Za-z0-9_.:-]{1,64}`, else as `unknown tool #n`. | AC-09 | Mitigated |

### TB3: instruction files to the instruction pack

| ID | Threat (category) | Mitigation | Verified by | Status |
|---|---|---|---|---|
| T-21 | `@import` path escape: `../`, absolute, `~`, `file:` or URL forms, NUL, encoded dots (disclosure, X2, X3). | Lexical resolution against the importing file's directory; reject absolute, home, scheme and NUL forms; realpath of the result must lie under the project root or the user Claude folder; the check and the open use the same resolved descriptor. | AC-18 | Mitigated |
| T-22 | Symlink escape and time-of-check changes between realpath and open (disclosure, X2, X4). | `lstat` every component's final entry; open with `O_NOFOLLOW`; `fstat` must match a regular file; the path is re-resolved after open and must still be inside the root; a symlink to a file inside the root is accepted only if its realpath passes the same rules. | AC-18 | Mitigated |
| T-23 | A poisoned instruction file imports secrets that sit inside the root: `@.env`, `@id_rsa`, `@.git/config`, `@.npmrc`, `@.aws/credentials` (disclosure, X2). | Extension allowlist for imports (`.md`, `.markdown`, `.txt`; stricter than Claude Code, which imports any file, `Verify` TV2); credential-name denylist applied inside the root too; hidden directories refused except `.claude`; refused imports are counted and shown by count in the preview. | AC-19 | Mitigated |
| T-24 | Resource attacks on loading: huge file, deep or wide import trees, cycles, a diamond that multiplies one file, FIFO or `/dev/zero`, binary or invalid UTF-8 (DoS, X2, X4). | Per-file cap, per-pack byte budget counted on every inclusion (so a diamond cannot multiply), file count cap, depth cap (Claude Code's own limit is 5 hops, `Verify` TV2), visited set by realpath, regular files only, bounded reads, reject NUL and invalid UTF-8. | AC-20 | Mitigated |
| T-25 | Instruction text in a cloned `CLAUDE.md`, agent or skill file acts on the model (elevation, X2). | No new authority beyond what `dsh-agent-instructions` already gives `CLAUDE.md` in the same clone (D-A 1). Each section is labelled with its origin (project or user). Content cannot change policy (TB4). Agents and skills are exposed only by the names the user saw in the confirmed preview (`skills.expose`, default `imported`, OD-7); names must be kebab-case; agent frontmatter `tools`, `model`, `hooks` and skill `allowed-tools` are read as data for display only and never grant authority; `!` command syntax in skills or commands is never expanded. | AC-21, AC-23 | Mitigated for policy; content is Accepted (R-4) |
| T-26 | A forged marker in a Session that was not imported makes the provider deliver files or policy (spoofing, X5, X1). | The marker is read only from the seed notice at a fixed position (within the first events, the plugin's own `source.kind`, schema-checked) and never from later text; it carries no paths and no cwd; the working directory was decided once at import and is the Session header's cwd, which the provider uses as given and never re-maps. Worst case for a forged marker is delivery of the same allowlisted project files. | AC-22 | Mitigated (V3 is cleared for the `AssembleContext.agent` read path; `eventAt` from plain JS stays `Verify` SI-V14) |

### TB4: settings to tool policy

| ID | Threat (category) | Mitigation | Verified by | Status |
|---|---|---|---|---|
| T-27 | Settings widen authority or run code: `permissions.allow`, `defaultMode` (bypass), `additionalDirectories`, `hooks`, `env`, `apiKeyHelper`, `statusLine`, `enableAllProjectMcpServers`, `enabledPlugins`, marketplaces, `.mcp.json` (elevation, X2). | The parser reads exactly two arrays, `permissions.deny` and `permissions.ask`; every other key is dropped at parse and never stored; `.mcp.json` is never read; hook and command fields are never executed (v1 documents the manual fallback). The preview lists dropped keys as `ignored[]` entries `{source, key, reason, count?}`: `key` is a top-level key name only when it belongs to a closed list of known setting names, otherwise it is `other` and counted; no hook event, matcher or command text appears anywhere. | AC-23 | Mitigated |
| T-28 | The policy listener grants instead of restricting, or sits in a position that bypasses a later guard (elevation, X10). | The `tools/pre-execute` listener returns only `deny`, `ask` or passes through with `next()`; it never returns `allow`; deny rules that must not depend on listener order also use `ctx.tools.guard` (D-A 4). | AC-24 | Mitigated (v1.1 code; v1 text only) |
| T-29 | Rules are applied to the wrong Session, or a rule set is crafted to lock the owner out of tools (DoS, X2). | Rules apply only to Sessions whose marker validates and whose cwd matches; counts and lengths are capped; matching is linear and builds no `RegExp` from input; the preview shows the rule count and an import option turns policy import off. Worst case is lost convenience. | AC-24, AC-25 | Mitigated; lock-out is Accepted (R-6) |
| T-30 | Secrets inside settings (`env`, helper commands) pass through the parser into memory, logs or the pack (disclosure, X2). | The projection discards non-permission keys during parse; nothing outside `permissions.deny` and `permissions.ask` strings is retained; rule strings are not logged. | AC-06, AC-23 | Mitigated |

### TB5: recorded paths to the local file system

| ID | Threat (category) | Mitigation | Verified by | Status |
|---|---|---|---|---|
| T-31 | A recorded `cwd` or `relocated` value points the continued agent into a sensitive directory (`/`, `/etc`, the home directory, the user Claude folder), or traverses with `..` or NUL (tampering, elevation, X1, X3). | Lexical normalization; reject `..` segments and NUL; whole-segment longest-prefix match against the owner's prefix map; the cwd is mapped once, at import, then must exist, resolve through `realpath` and lie under a root in `roots.allowedCwd` (default empty) or be an explicit user choice in the preview (counted as a root for that one import); `/`, the user's home and the user Claude folder are always refused; no automatic fallback to any of them; a missing directory gives `cwd-missing` and the user creates it or chooses another (the plugin never creates directories, D-S 5). | AC-26 | Mitigated; default roots `Owner decision pending` OD-1 |
| T-32 | The folder-name mapping is ambiguous (every non-alphanumeric character becomes `-`, VF "Layout"), so a different project's transcript or instructions are picked (tampering, spoofing, X1). | The folder key is never reversed to a path; list shows folder key, recorded cwd and title; the user confirms the exact entry. | AC-27 | Mitigated (Low) |
| T-33 | A crafted transcript id or suffix becomes part of the Session id and so of a storage path (tampering, X1). | Id must match the uuid pattern; the Session id is `claude-<id>` plus an optional re-import suffix `-<n>` with n from 2 to 9 (all taken gives `id-collision`), charset `[a-z0-9-]`, length at most 64; checked before any DSH call. | AC-28 | Mitigated |

### TB6: plugin to DSH services (import authorization)

| ID | Threat (category) | Mitigation | Verified by | Status |
|---|---|---|---|---|
| T-34 | The model, prompt-injected by a transcript or a web page, imports a transcript the user did not choose, or repeatedly (elevation, X5, X1). | Import requires approval through the DSH approval path, with a summary computed by the plugin (folder key, title, counts, provider, mapped cwd), not text supplied by the model; the transcript ref must come from the plugin's own listing; under policy `never` the import is denied (D-A 4); one pending import per transcript id. | AC-29 | Mitigated |
| T-35 | An import overwrites or corrupts another Session, or leaves a half-written Session (tampering, X10). | `stat` before `create`; never overwrite; the suffix option for a re-import; validation (`prepare`) before any write; best-effort `close` on failure and, where the backend allows, removal of the half-written Session (`Verify` V8); the error names the Session id otherwise. | AC-30 | Mitigated |
| T-36 | Concurrent imports multiply memory (the Session is copied up to three times in DSH, D-S 7) or release a charge before the handoff finishes (DoS, X10). | One import per transcript id and one global import budget; both held in `finally` until `close` returns; failure distinguishes `busy` (retryable) from `too-large` (permanent). | AC-31 | Mitigated (a throttle, not a memory bound: section 7) |

### TB7: the model, peers and linked sessions

| ID | Threat (category) | Mitigation | Verified by | Status |
|---|---|---|---|---|
| T-37 | A peer-message line (`cross-session-message from="..."`) claims to come from the lead, the owner or a trusted agent (spoofing, X1, X5). | Such lines become `notice` entries with `authority: none`; the `from` value is normalized to a hint and never used as an identity. | AC-12 | Mitigated |
| T-38 | v2 confused deputy: a linked-session report or message makes the plugin start or message DSH subagents with more authority than the root (elevation, X5). | **v2 requirement.** A historic `SendMessage` is never mapped to the live `send_message`; children seeded by C10 pass the same TB2 rules; a child gets the root's tool set at most (`restrict`, never widening); depth and count bounds from DSH (`maxDepth`, `maxActiveSubagents`, D-A 3) plus a plugin cap; each child import needs its own confirmation. | `linked-confused-deputy.test.js` (linked-sessions spec) | Specified; v2 code pending (Q1 pending) |
| T-39 | v2 id resolution: an attacker-chosen "Its Claude Code session is `<uuid>`" reminder points at an unrelated private transcript (disclosure, X1). | v1 only counts and reports links. v2: the uuid must match the id pattern and exist in the same store, an ambiguous mapping is flagged, and a child import is never automatic (VF: 9 of 14 ids resolve; 5 cannot). | AC-27 (pattern), `linked-sessions.md` | Specified; v2 code pending |
| T-40 | Fan-out of links (the probed orchestrator has thousands of `SendMessage` calls) exhausts time or memory (DoS, X1). | Link list capped; counts reported; no recursion into child transcripts in v1. | AC-04 | Mitigated (v1) |

### TB8: Host peers and local files

| ID | Threat (category) | Mitigation | Verified by | Status |
|---|---|---|---|---|
| T-41 | The cache or index is readable by others, swapped by a symlink, placed inside the synced store, or holds text (disclosure, tampering, X7, X9). | v1: none. If added: directory 700, files 600 created with `O_EXCL`, no symlink follow, path realpath outside the store and the user Claude folder, content limited to offsets and numeric metadata under a fixed schema (no title, no text), validated on read (bounds, size), deleted on mismatch. | AC-32 | Mitigated (design); no code in v1 |
| T-42 | Another plugin reads the model in memory, listens to `tools/pre-execute` or `session/event`, or calls `sessionPersistence` (disclosure, tampering, X6). | Not preventable inside one Host process (D-A 6). Exposure is reduced: no exported service, no `globalThis` entries, the model is local to the import call and unreferenced after the seed is written, locks hold ids only. | AC-31 (no retained text), review | Accepted (R-5) |
| T-43 | A listener or timer registered by the plugin outlives its purpose or runs after unload (elevation, X10). | Registrations only inside `apply` as effects (disposed with the context); `AbortSignal` aborts scans on unload. | AC-31 | Mitigated |

### TB9: supply chain and release

| ID | Threat (category) | Mitigation | Verified by | Status |
|---|---|---|---|---|
| T-44 | A dependency or install script is compromised (tampering, X8). | Zero runtime and install-time dependencies; no `dependencies`, no lifecycle scripts; a `files` allowlist for the package; the plugin never fetches code. Publication is owner-only and follows the repository's release process. | AC-33 | Mitigated |
| T-45 | Fixtures or docs contain real transcript data, ids or paths (disclosure, X10). | Synthetic generator only; a scan of the repository tree for personal path shapes, uuid-shaped ids not produced by the generator, and token shapes. | AC-34 | Mitigated |
| T-46 | The plugin makes a network call or sends transcript text elsewhere (disclosure, X10). | No network API is imported (INV-6); the only egress is the model provider DSH already uses after the user opens the Session. | AC-35 | Mitigated |

## 5. Invariants

Each invariant holds in every build, every mode and under every input. The test column names how it is verified and how the test is shown able to fail (a negative control).

| Id | Invariant | Verified by | Negative control |
|---|---|---|---|
| INV-1 | No `claude` process is created by or beneath the DSH process tree. (Another `claude` process owned by the same user may already run: `pgrep -x claude` is not the check, VF.) | Static: `no-spawn.test.js` fails on any import of `child_process`, `worker_threads` or `cluster`, any `spawn`, `exec`, `fork`, `eval`, `new Function`, or a non-literal `import()` or `require()` in `src/`. Runtime: in the live check, compare the descendants of the Host pid before and after list, preview and import. The `dsh-subagent-claude-code` bundle is not referenced. | The test runs the same scanner on a fixture file containing `child_process` and expects a failure. |
| INV-2 | No credential access: no Claude credential file or key helper, no Anthropic API, no home-directory secret is read. | `allowlist.test.js`: every loader refuses the credential name set and anything outside the allowlisted roots; `store-fs.js` is the only module under `src/` that imports `node:fs` (static check; tests and the fixture generator are outside it); it is read-only and rooted: fixed roots `store` and `userClaude`, a `project` root registered only after the cwd was mapped and allowed, and a stat- and realpath-only `candidate` handle for cwd mapping and path-argument resolution; an instrumented fs records every opened path during list, scan, import, instruction and settings load and asserts the set is inside the synthetic roots. | A planted synthetic file named like a credential file inside the synthetic root must be refused, and a deliberate direct `fs` call in a fixture module must be caught by the static check. |
| INV-3 | No write, create, rename, delete or open-for-write under the Claude store or the user Claude folder. | `store-readonly.test.js`: static (the facade imports no write function; `open` uses a fixed read flag); runtime: wrap every write-capable function of `node:fs` and `node:fs/promises` (`open` with write flags, `writeFile`, `appendFile`, `rename`, `unlink`, `mkdir`, `rm`, `rmdir`, `copyFile`, `symlink`, `link`, `truncate`, `utimes`, `chmod`, `chown`, `createWriteStream` and the sync forms), run list, scan, preview and a full import against a synthetic store in a temporary directory whose files are mode 0444 and directories 0555, and assert zero calls whose path resolves under the store or the user folder. The plugin calls `mkdir` nowhere (static check over `src/`). Writes by DSH into its own Session area are outside this path set. | The instrumentation is run once against a test double that writes into the synthetic store and must report it. |
| INV-4 | No replay: nothing found in a transcript is executed, queued as a new tool call, or started as an agent step by the plugin. | `no-replay.test.js`: every `tool/call` in the seed is followed by its result; no seed event is unanswered; the plugin registers no listener on `agent/*` or `tools/*` that executes; a fake agent counts executions and sees zero. | A seed fixture with an unanswered call must fail `validateModel`. |
| INV-5 | No widening of DSH policy: no approval is written, answered or implied; no allow rule, preset, provider, model or sandbox value is set from imported text. | `hostile-settings.test.js`, `seed.test.js`: event types are the allowlist; headers carry the standard fields only; the policy listener's decision kinds are limited to deny, ask and pass-through. | A fixture with `allow` rules and `defaultMode` bypass must produce an empty policy and a "dropped" count. |
| INV-6 | No network access by the plugin. | `no-network.test.js`: static scan for `node:http`, `node:https`, `node:net`, `node:dns`, `node:tls`, `fetch(`, `WebSocket`, `XMLHttpRequest`. | Same scanner on a fixture with `fetch(` must fail. |
| INV-7 | No transcript text, settings value or absolute personal path appears in logs, errors, previews or diagnostics. | `diagnostics-leak.test.js`: feed lines, files and settings containing a sentinel string and a sentinel path; capture `console.*`, `process.stdout` and `process.stderr` writes, the fake `ctx.logger`, thrown errors, returned error messages, previews and diagnostics; the sentinels must not appear. | A deliberately leaking wrapper (in the test) must be caught. |

## 6. Failure is safe

- Every function returns a typed result; no partial write is reported as success; validation (`ctx.sessions.prepare`) always precedes `create`.
- A failure after `create` and before `flush` removes the half-written Session where the backend allows, else the error names it for the user to delete (`Verify` V8). No key or secret is involved, so there is nothing to leave exposed.
- A failed or aborted scan leaves no file behind: v1 writes nothing outside the Session.
- When the marker cannot be read, the policy and instruction delivery fall back to the seed notice only and say so; they never fall back to reading from an unvalidated path.
- When the DSH version or a required service is missing, tools answer `unsupported-dsh` without touching the store (architecture 4.3).
- Under approval policy `never` the import is denied and preview still works.
- A recorded cwd that does not exist locally refuses the import with `cwd-missing` before anything is written; the plugin never creates a directory, so the user creates it or chooses another.

## 7. Applying the hostile-input recipe (meter, reserve, decode, verify)

The owner's hostile-input admission recipe is written for Rust and C boundaries. Its steps map to this boundary as follows, with the differences stated.

1. **Meter before decode.** The raw line length is the first meter: the reader counts bytes while streaming and discards a line over the cap without decoding it. After
   `JSON.parse`, a bounded visitor counts nodes, depth and string bytes on the decoded value and rejects deny-listed keys (`__proto__`, `constructor`, `prototype`) and
   forbidden numbers on decoded forms, never by a raw-byte search (an escaped form such as `"\u005f_proto__"` must be caught). JavaScript offers no streaming decoder, so
   `JSON.parse` of an admitted line (at most the line cap) is itself unmetered work; the line cap bounds it.
2. **Reserve before the owned decode.** C5 reserves an admission charge from the global import budget (bytes of the selected offsets multiplied by an expansion factor set in the
   spec) before reading those lines. A refused reservation returns `busy` (contention, retryable) or `too-large` (permanent), distinct codes.
3. **Hold the charge through handoff.** The reservation, the per-transcript lock and the abort listener live at function scope in C11 and are released in `finally` only after
   `persistence.close` returns (and on error). A branch-local release is the defect the regression test targets.
4. **Decode once, then validate semantics.** The model is built once, then validated for pairing, uniqueness, counts, totals and lossless JSON (`validateModel`), then re-checked by
   `ctx.sessions.prepare`. The totals check is a tripwire, not prevention.
5. **Fixed errors, no echo.** One code for structural faults (`invalid-input`), one for cap faults (`too-large`), one for contention (`busy`); decoder and `fs` messages are discarded; no
   input text in any message (INV-7).
6. **Honest bound.** The budget is an admission throttle, not a hard memory bound. It does not cover V8 transient allocations while parsing a line, the Session copies DSH makes
   (`Session.create` deep copy and the single `append` batch, D-S 7), or whole-log reads on resume. Specs must not claim a total-memory guarantee; `node test/scale.js` records
   the measured peak on a synthetic 450 MB file.

Recipe tests carried over: every cap boundary; deny-listed keys in raw and escaped forms; truncation; empty input; end-to-end through the real C1 to C6 chain with a fake
Host, including the fixed error codes; a seeded fuzz test; a reservation-lifetime regression test. There is no sanitizer for JavaScript: the fuzz test runs under a heap limit
(`node --max-old-space-size`) and fails on a crash.

## 8. Acceptance criteria and tests

All tests run with `node --test` and synthetic fixtures only (generator: `test/fixtures/make-transcript.js`). A criterion passes only if its test passes on the current revision.

| Id | Criterion | Test file and hostile cases |
|---|---|---|
| AC-01 | A world-writable transcript is refused (`denied`); a foreign owner gives a warning code; a regular owned file is accepted. | `hostile-store.test.js` (mode 0666 file; owner cannot be changed without root, so the owner check is unit-tested with a stat stub). |
| AC-02 | Symlink, FIFO, directory, device-like and hard-linked-outside entries named as transcripts or sidecars are refused; no blocking open occurs; a file is read at most to the size seen at scan start; a world-writable file is refused and a foreign owner warned (AC-01 criterion). | `hostile-store.test.js`: symlink to a synthetic "credential" file, symlink loop, FIFO (open must not hang: 1 s timeout), directory named `x.jsonl`, symlink as the store folder. |
| AC-03 | A file that grows, shrinks or is replaced during the scan yields `stable: false` and reads at most the initial size; a torn last line is a counted skip. | `reader-stability.test.js` (stream stub that appends mid-scan). |
| AC-04 | Caps hold: line, file, node count, distinct type keys, scan time, chain steps; every breach gives a typed code and bounded memory. | `hostile-reader.test.js`: line of cap+1 bytes, line without newline over the cap, 100k distinct `type` values, `type: "__proto__"`, cyclic and self-parented `parentUuid`, a 1M-step chain, `AbortSignal` abort mid-scan, empty file, file of only newlines, binary garbage. |
| AC-05 | Only allowlisted names are opened; credential-like names and any path outside the store root are refused in every loader; no sidecar body is read while `reader.readSidecars` is `false` (the default, OD-6). | `allowlist.test.js`: `../` store keys, absolute keys, a sibling folder named like a credential file, `tool-results/*.txt` untouched with the default config (instrumented fs). |
| AC-06 | No sentinel text or path from input appears in any error, log, preview or diagnostic; fs and JSON errors map to fixed codes. | `diagnostics-leak.test.js`: bad JSON containing a sentinel, an unreadable path containing a sentinel, a settings file with a sentinel under `env`. |
| AC-07 | No write path exists to the store or the user Claude folder; the cache path is rejected inside either. | `store-readonly.test.js` (static and instrumented as INV-3), `config.test.js` (cache path inside the store). |
| AC-08 | Every non-human string reaches the seed only inside a labelled fence; the seed contains no unfenced transcript text outside entries classified `authority: user`. | `hostile-fence.test.js`: assistant, tool-result, notice and summary strings each wrapped; a scanner over the seed finds no raw sentinel outside fences and user entries. |
| AC-09 | Delimiters and tags in text cannot close a fence: `</system-reminder>`, `</compacted-summary>`, a forged closing tag without the matching hash, fake `system:` role headers, ANSI escapes, bidi marks, NUL; unknown tool names are normalized. | `hostile-fence.test.js`: injected-instruction fixtures in each entry kind; assert the fence count is balanced and the injected text stays inside. |
| AC-10 | No call is unanswered and no execution occurs: every `tool/call` has its result (recorded or synthetic); a fake agent counts zero executions after import and after a simulated resume. | `no-replay.test.js`, `seed.test.js` (interrupted tail, orphan result, duplicate call id). |
| AC-11 | The seed uses only allowlisted event types; no approval event; the header has `cwd` and standard fields only; transcript lines such as permission modes never reach policy. | `seed.test.js`, `hostile-settings.test.js`: transcript lines claiming approval and permission-mode values. |
| AC-12 | Ambiguous user-role lines (meta, queued, hook output, reminders, cross-session messages with a spoofed sender) become `notice` with `authority: none` or are dropped and counted; lines without `turnOrigin` and `origin` are kept as fenced `user-unclassified` notices, never as user entries; sender names are normalized. | `classify.test.js` (fixtures per V7 shape; a spoofed `from="lead"`). |
| AC-13 | The preview states provider, model and counts before confirmation; secret-shaped strings are counted and masked per the setting; reasoning blocks are dropped by default. | `preview.test.js`, `redact.test.js` (synthetic token shapes; the mask is not applied to ordinary text). |
| AC-14 | Entry, byte and tool-result caps cut whole turns, record `context.truncation`, and keep the model valid. | `budget.test.js` (a synthetic 100 MB-equivalent chain with a fake clock). |
| AC-15 | Decoded values are lossless: `-0`, `1e999`, lone surrogates, NUL are rejected or normalized; `__proto__` and `constructor` keys do not pollute any object. | `hostile-model.test.js` (assert `({}).polluted === undefined` after processing; `Object.prototype` frozen in the test). |
| AC-16 | Titles are normalized (80 bytes, no ESC, control or bidi); list and preview contain no body text. | `title.test.js`, `preview.test.js`. |
| AC-17 | Images are omitted by default; when on, type allowlist, magic bytes and caps apply. | `image.test.js` (wrong magic, SVG type, oversized, too many). |
| AC-18 | `@import` escapes are refused: `../`, absolute, `~`, URL forms, NUL, symlink out of root, symlink swapped after check (stub), symlink to a file inside the root accepted only when allowed. | `hostile-imports.test.js`. |
| AC-19 | Imports of non-text extensions and credential-like names are refused even inside the root; hidden directories refused except `.claude`; refusals are counted. | `hostile-imports.test.js`: `.env`, `id_rsa`, `.npmrc`, `.git/config`, `x.pem`. |
| AC-20 | Cycles, diamonds, depth, count, per-file and total byte caps, FIFO and device files, binary and invalid UTF-8 are bounded and typed. | `hostile-imports.test.js`: A imports B imports A; 100 files each importing one 1 MiB file; depth 50; FIFO; file of 0xFF bytes. |
| AC-21 | Instruction, agent and skill text never triggers execution or expansion: no spawn, no `!` command expansion; agent frontmatter `tools`, `model`, `hooks` and skill `allowed-tools` never grant authority (display data only); only previewed names are exposed; imports are limited to `.md`, `.markdown`, `.txt` and hidden directories other than `.claude` are refused (AC-19 criterion). | `hostile-agents-skills.test.js`, `no-spawn.test.js`. |
| AC-22 | The marker is accepted only from the seed notice at its position with the plugin's `source.kind`, carries no paths, and a forged marker elsewhere is ignored. | `marker.test.js` (marker text in a user message, in a tool result, at a late position). |
| AC-23 | The settings projection returns only `deny` and `ask` strings; every other key (including `allow`, `defaultMode`, `hooks`, `env`, `apiKeyHelper`, `enableAllProjectMcpServers`) is dropped and counted; `.mcp.json` is never opened. | `hostile-settings.test.js` (instrumented fs asserts `.mcp.json` untouched). |
| AC-24 | The policy listener returns only deny, ask or pass-through, never allow; it acts only on marked Sessions with a matching cwd. | `policy.test.js` (v1.1; a spec-level fixture until the code exists). |
| AC-25 | Rule count, length and matching cost are bounded; no `RegExp` is built from input. | `policy.test.js` (10k rules, 1 MB pattern, backtracking-shaped pattern completes within a fixed time). |
| AC-26 | The mapped cwd exists, resolves through `realpath` and lies under a root in `roots.allowedCwd` or is an explicit user choice for that import; `..`, NUL, `/`, home, the user Claude folder and an unmapped prefix are refused; a missing cwd gives `cwd-missing` and no directory is ever created. | `hostile-paths.test.js`. |
| AC-27 | Folder keys are never reversed to a path; refs and uuids are pattern-checked; a v2 uuid not present in the store is refused. | `hostile-paths.test.js`. |
| AC-28 | Session ids match the charset and length rules; hostile ids (`../x`, long, uppercase, NUL, unicode) are refused before any DSH call. | `session-id.test.js`. |
| AC-29 | Import runs only after approval of a plugin-computed summary; denied under policy `never`; refs not from the listing are refused. | `import-authorization.test.js` (fake approval service: allow, reject, unavailable). |
| AC-30 | An existing Session is never overwritten; a failure after `create` closes and reports; validation precedes `create`. | `import-failure.test.js` (fake persistence failing at each step). |
| AC-31 | The charge, lock and abort listener are held until `close` returns and released on every path; concurrent imports of one id are refused; no module-level state keeps text; unload aborts. | `import-lock.test.js` (a fake `close` that resolves late; a second import must see `busy`). |
| AC-32 | A cache, if present, is mode 600 in a 700 directory outside the store, holds only the schema's numeric fields, and a tampered or stale file is ignored and removed. | `cache.test.js` (not built in v1; the test is written with the cache). |
| AC-33 | `package.json` has no `dependencies` and no lifecycle scripts; the packed file list equals the allowlist. | `supply-chain.test.js` (`npm pack --dry-run --json`). |
| AC-34 | The repository tree contains no personal path shape, no uuid that the generator did not emit, no token shape. | `fixtures-clean.test.js`. |
| AC-35 | No network API is imported (INV-6). | `no-network.test.js`. |
| AC-36 | A seeded mutation fuzz over generated transcripts and instruction files never crashes, hangs, leaks a sentinel or returns an untyped error. | `fuzz-lines.test.js` (fixed seeds, fixed iteration count, heap limit). |

## 9. Per-release security checklist

A release is cut only when every box is ticked on the release revision, with the command output recorded in the release notes (counts and codes, never transcript text).

- [ ] `cd plugins/dsh-claude-sessions && node --test` passes; AC-01 to AC-36 each ran (list the test files).
- [ ] INV-1 to INV-7 tests pass; each negative control still fails when pointed at its bad fixture.
- [ ] `package.json`: no `dependencies`, no lifecycle scripts; `npm pack --dry-run` lists only the allowlist; no `@deepseek-ai/*` import (static check).
- [ ] Fixture scan clean (AC-34): no personal path, id or excerpt in code, tests, docs, commit messages.
- [ ] Credential name set reviewed against the current Claude Code release notes (TV6) and extended if it changed; the extension allowlist and import depth limit re-checked (TV2).
- [ ] Transcript-format drift check: the generator and tolerance tests cover every line type and Claude Code version range the owner reports; unknown types are counted, not crashed on.
- [ ] DSH compatibility: the version range in `package.json` and the literal Session format version 4 checked against the target DSH release (architecture 4.3); the seed passes `ctx.sessions.prepare` on that release.
- [ ] `node test/scale.js` on the synthetic 450 MB file: peak memory and time recorded and within the spec's stated figures; the throttle-not-bound wording unchanged.
- [ ] Live check on a test profile with a synthetic transcript: Session opens, title and cwd correct, no `claude` process below the Host pid (INV-1), no write under the store (the fs audit of INV-3 on the live run), approval path used for the import.
- [ ] Open `Verify` markers in this document and in the architecture are either cleared with a source or still listed in the release notes.
- [ ] Residual risks R-1 to R-8 re-read; any new Critical or High risk goes to the owner before release (never auto-accepted).
- [ ] Review: an independent security review pass per code package and a second reviewer's pass completed; Medium or higher findings fixed or recorded.
- [ ] Publication is performed by the owner only.

## 10. Residual risks for the owner

| Id | Risk | Why it remains | Suggested treatment |
|---|---|---|---|
| R-1 | Authenticity of a transcript cannot be verified. | The format is unsigned; the store is reachable by the sync and by the OS user. | Accept. Keep the store's OS permissions tight; review the folder key and title in the preview. |
| R-2 | The model may follow instruction-shaped text in history, or repeat an action seen in history (also in a genuine human prompt that pasted untrusted content). | Fencing and labels reduce the risk and cannot force obedience. | Accept; the owner's DSH approval policy remains the control for every new tool call. Keep approval policy `ask` for imported sessions. |
| R-3 | Secrets and private chat in a transcript are copied into a DSH Session and sent to the configured model provider. | Needed to continue the work; secret masking is pattern-based and best effort. | `Owner decision pending` OD-2: mask by default (recommended) or warn only. Preview states the provider. |
| R-4 | A cloned `CLAUDE.md`, agent or skill file can carry hostile instructions into the context. | DSH already loads `CLAUDE.md` from the same clone; the plugin adds `@import`, user-global and `.claude/rules` content on the same trust level. | Accept; policy cannot be changed by them (TB4); only previewed agent and skill names are exposed. |
| R-5 | A curious plugin in the same Host process can read the imported data. | Plugins are not a sandbox in DSH (D-A 6). | Accept; install only trusted plugins in a profile that imports private sessions. |
| R-6 | Hostile `deny` or `ask` rules can lock the owner out of tools for the imported Session. | Restrict-only import is safe but not free. | Accept (Low); the import option can turn policy import off. |
| R-7 | The Session copy is a second copy of private data, and the plugin cannot delete it after a successful import. | DSH owns the Session; v1 has no delete tool by design. | Accept; the owner deletes the Session in DSH; the notice says so. |
| R-8 | No separate audit log of imports. | The marker, the approval record and logged counts are the record. | Accept. |
| R-9 | Reading unconfined by the DSH sandbox: the plugin's read-only guarantee is code and tests, not an operating-system barrier (D-A 6: reads are unconfined, the Host runs as the OS user). | Node's `fs` can open any path the user can. | Optional owner step: run the Host profile with the store mounted read-only for the Host user, or a separate OS user with read access to the projects folder only. An owner action, not prepared here. |

## 11. What each owner question changes here (not decided)

- **Q1 v1 scope (recommended: single session).** Orchestrator plus linked sessions pulls TB7 rows T-38 to T-40 into v1: a new import path per child, id resolution that reads reminders (attacker-chosen uuids), and the `linked-confused-deputy` test. Cost: Medium.
- **Q2 write-back (recommended: never).** Write-back breaks INV-3 and T-7. It needs a separate write facade with its own allowlist (one file kind, one path), an atomic append protocol, an analysis of the two-way, newer-wins sync race (a lost update on either side, a rewritten transcript while Claude Code on the other machine is active), a marker that survives Claude Code's own rewrites, and a decision on whether the write may sync to the other machine. This threat model would need a new boundary TB10 and new invariants. Cost: High.
- **Q3 hooks (recommended: blocking hooks only, in v2).** Adds a `tools/pre-execute` or `agent/turn-stopping` listener that executes the owner's policy: it must never read a command from settings (INV-1 stays), and its behaviour is a closed set of kinds shipped in code (a stop gate, a delegation or model-policy gate, a cost-justification gate). The manual fallback in v1 adds nothing to the attack surface.
- **Q4 desktop registry (recommended: transcripts only).** Reading the registry (not synced, `Verify` V11) adds a new file format from the Mac app and a new TB1-like boundary; it also exposes session names and metadata that are not in transcripts. Not designed here.
- **Q5 tools without equivalent (recommended: disable and explain).** The explanatory notice is plugin-authored from a fixed table (T-20); a stub-based alternative would produce fake tool results, which this model would classify as spoofing.

Owner decisions that touch this threat model (OD-1 to OD-8); none is decided here, all `Owner decision pending`:

| Id | Question | Recommended default |
|---|---|---|
| OD-1 | Default allowed roots for the mapped cwd (T-31): config `roots.allowedCwd`. | Empty: the owner picks a Workspace on each import (that choice is a root for that import only); roots are configured explicitly. |
| OD-2 | Secret-shape masking at import (T-14). | Mask by default and report counts; allow `warn` as an option. |
| OD-3 | Defaults for images and reasoning blocks (T-14, T-19). | Both off. |
| OD-4 | Whether to run the optional OS-level read-only mount (R-9). | Document it; the owner decides. |
| OD-5 | Whether the preview may show a bounded excerpt of the last human prompt to the user (T-18). | Counts and title only; an excerpt only on an explicit user action and never into the model. |
| OD-6 | Whether tool-result sidecars are read (`reader.readSidecars`; T-5, AC-05). | Off: a pointer result is imported as its in-line text plus a counted `sidecar-skipped`. |
| OD-7 | Skill exposure (`skills.expose`; T-25, AC-21). | `imported`: only names the user saw in the confirmed preview. |
| OD-8 | Classify lines lacking `turnOrigin` and `origin` as human prompts (T-13, AC-12). | Off: they stay fenced `user-unclassified` notices. |

## 12. Register of `Verify` markers (this document)

The architecture's V1 to V11 apply unchanged; V3 is cleared (only `eventAt` from plain JS, SI-V14, stays `Verify`); V5, V7, V8 and V11 are referenced above.

| # | Marker | Where |
|---|---|---|
| TV1 | That a file written into the synced store would propagate to the other machine and be loaded by Claude Code there is inferred from the two-way sync fact (VF "Sync"), not tested (and must not be, INV-3). | A5, T-7 |
| TV2 | Claude Code's `@import` rules (depth limit of 5 hops, imports inside code spans and blocks, which file types it imports) are from its public documentation and have not been checked against the installed version here. | T-23, T-24 |
| TV3 | `O_NOFOLLOW` and `O_NONBLOCK` behaviour of Node `fs.open` on the Host platform (Linux assumed; the Host runs on the box named in the digests). | T-2, T-22 |
| TV4 | Whether `JSON.parse` error messages quote input text depends on the Node major version of the Host; the leak test is version-independent. | T-6 |
| TV5 | Whether `ctx.fs` or `node:fs` is the better read seam (both are unconfined for reads, D-A 6); one seam (`store-fs.js`, the only `src/` module importing `node:fs`) is mandatory either way. | INV-2 |
| TV6 | The exact names of Claude credential and key-helper files were not read from any primary source (the store and the Claude folder were deliberately not inspected); the denylist uses general credential name patterns plus whatever the owner confirms. | T-5, section 9 |
| TV7 | File and directory modes of DSH Session logs and the attachment store (only `$DSH_HOME` at 0700 is stated, D-A 7). | A3 |
| TV8 | That a `tools/pre-execute` pass-through listener cannot weaken a later guard when another plugin returns `allow` earlier (D-A 4 says to use `guard` for must-hold denies). | T-28 |

## 13. State ownership

One owner per stateful concept (the state ownership rule). This document adds no new store. It adds security-relevant concepts that need an owner, listed here with the search made on 2026-12-19.

Searches run on this box: `grep -rliE "redact|scrub|maskSecret" node_modules/@deepseek-ai/*/src` (hits: `dsh-otel` session-log payload redaction for telemetry, `dsh-mcp-client` credentials,
`dsh-bash-local`, settings and provider editors: each is internal to its package; the DSH digests (D-S, D-A) list no reusable redaction service); `grep -rlE "credentialDeny|denyList|sensitivePath|isSecretPath" node_modules/@deepseek-ai/*/src` (no hit; `dsh-fs-sandbox` confines mutations only, reads are unconfined, D-A 6);
`grep -rliE "semaphore|admission|inflight" node_modules/@deepseek-ai/*/src` (hits are DSH-internal: `dsh-agent` archive admission for the importer's archive, the agent loop; none is a plugin-facing budget service).
The sibling plugins of the repository (`plugins/dsh-delegation-models`, `plugins/dsh-token-balance`) were searched with `grep -rliE 'claude|transcript' plugins --include=*.js`: no hit, so no foreign-format reader, redaction, allowlist or admission code exists there; each keeps one JSON state document or module Maps for its own state (architecture.md section 8).

| Concept | Single owner | Readers and writers, interface | Existing equivalents searched | Second owner |
|---|---|---|---|---|
| Path allowlist and credential-name deny patterns | C1 `store-fs.js` (the one module under `src/` that imports `node:fs`); C3 imports the same exported predicates | All file reads, through the seam's roots (`store`, `userClaude`, `project`, stat-only `candidate`); tests read the same predicates | See searches above (DSH has none for reads; sibling plugins read no foreign files, per architecture 8) | none |
| Import admission budget and per-transcript lock | C11 (the architecture's "Import lock and progress" row) | `import.js` reserves and releases through C11; in memory, ids and byte counts only | `dsh-delegation-models/index.js` keeps module Maps for its own state (different concept); DSH admission code is internal to its packages | none: extends the existing owner, no second one |
| Secret-shape pattern table and masking | C5 (a `redact.js` file added to C5) | Normalizer applies it; preview reports counts; static data in code | Redaction searches above | none |
| Imported-rule table (deny and ask) | C3 in memory, compiled by C8 (architecture 8 "Settings policy cache") | C8 reads in `tools/pre-execute`; marker-gated | `ctx.tools.guard` and `restrict` hold the rules a caller registers (D-A 4); no equivalent store | none |
| Allowed roots (`roots.allowedCwd`), prefix map, limits, `redact.mode`, `import.keepImages`, `import.includeReasoning`, `import.noticeKinds`, `reader.readSidecars`, `skills.expose`, `policy.enforceProjectRules` | C12 (architecture 8 "Plugin config") | The plugin row config; writes only through `configEditor` | `configuration.md` pattern (D-A 7) | none |
| Marker and Session id | C7 (architecture 8 "Session-to-transcript link") | Seed notice at import; the C9 provider reads it | Architecture 8 search (no `importedFrom` in `SessionHeader`) | none |
| Cache or index (offsets) | C1, optional | As architecture 8 | As architecture 8 | none |
| Per-release security checklist record | The repository's release process (CHANGELOG and release notes), outside the plugin | Release author fills it per release | the plugin holds no release-checklist store and the repository has none | none |

## Appendix A: trust-boundary diagram (UML2 deployment, PlantUML)

The source includes the shared `_style.iuml` and `_tokens.iuml` and sets no colour, layout engine or actor style (house rules).

![Trust boundaries](diagrams/svg/claude-sessions-trust-boundaries.svg)
Source: [claude-sessions-trust-boundaries.puml](diagrams/src/claude-sessions-trust-boundaries.puml).

(Legend: «untrusted» is attacker-authorable data; «trusted» is code or data under the owner's control; «trust boundary» is where the TB1 to TB9 checks sit. The store is never written by any arrow.)
