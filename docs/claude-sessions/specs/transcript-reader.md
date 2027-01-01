# `store.js`, `store-fs.js`, `reader.js`, `paths.js`, `text.js` (C1): read-only store access and streaming transcript reader

| | |
|---|---|
| Status | Approved |
| Layer | L0 filesystem (architecture 4.1, component C1) |
| Licence | Repository licence (`dshmazz-plugins`) |
| Work package | Wave 2 reader wave (architecture 12); the wave plan assigns the number |
| Depends on | Node built-ins only (`node:fs` and `node:fs/promises` in `store-fs.js` and, for the ledger only, `ledger-fs.js`; `node:path`, `node:crypto`); [transcript-format.md](transcript-format.md) (`src/format.js`) |
| Standards | [transcript-format.md](transcript-format.md) |

## Purpose

C1 owns the read seam `store-fs.js` and is the only code that opens the Claude store. It lists sessions cheaply, scans one transcript once with bounded memory into a node table, probes the heads of many transcripts to find the ones related to a linked session (the reverse index), reads single
lines by offset, and reads the few allowed sidecar files (`custom-title.json` always; `tool-results/*.txt` only when `reader.readSidecars` is on, off by default). It never writes, never spawns, never reads anything outside the allowlist, and never returns an
absolute path of this machine. It does not choose the active context (C2) or interpret messages (C5).

## Interfaces

All functions return `Result<T>` = `{ok: true, value}` or `{ok: false, code, message}` (architecture 5.2). Messages never contain transcript text or
personal paths. Signatures are the contract; JSDoc lives in code. Plain JavaScript, no `@deepseek-ai/*` import.

```text
createStore({ seam, config, now? }) -> Store                  seam: the read seam (1); config: `store.*`, `reader.*`, `limits.*` of the table below

Store.list({ folderKeys?, cwdHints?, limit?, signal? }) -> Result<{ items: Candidate[], truncated: boolean, notes: string[] }>
Store.resolve({ transcriptId, folderKey? }) -> Result<Ref>     transcriptId must match the uuid pattern; without folderKey a uuid found in two folders gives `ambiguous-id` (with the folder keys, never paths), never a silent pick
Store.scan(ref, { signal?, limits?, resume? }) -> Result<TreeIndex>
Store.readLine(ref, node) -> Result<object>                    parses and checks node.uuid; code stale-index on mismatch
Store.readCustomTitle(ref) -> Result<string | null>
Store.readSidecar(ref, name, { maxBytes? }) -> Result<{ text: string, truncated: boolean }>     `tool-results/<name>.txt` only; `sidecars-off` unless `reader.readSidecars` is true
Store.statSidecar(ref, name) -> Result<{ size, mtimeMs, ctimeMs, dev, ino }>     `custom-title.json`, or a `<name>.txt` under the rule of `readSidecar`; no content
Store.stat(ref) -> Result<{ size, mtimeMs }>
Store.probeHeads(refs, { signal?, headBytes? }) -> Result<HeadProbe[]>            head window only, no full scan; `headBytes` limits the fingerprint to that many first bytes, so that a transcript that was smaller than the window when it was confirmed can be compared after it grew; the `scanHead` function that the linked-sessions graph builder injects
Store.relatedIndex({ folderKeys?, signal? }) -> Result<{ byLocalId: Map<string, RelatedEntry[]>, probed: int, truncated: boolean, notes: string[] }>      the reverse index of 2.5

mapFolderName(path: string) -> string                          pure: path.replace(/[^A-Za-z0-9]/g, "-")   (Verify non-ASCII, 2.2)

Ref        { folderKey: string, transcriptId: string }         both validated; never a path
Candidate  { id, folderKey, bytes, mtimeMs, createdAtMs|null, lastAtMs|null, title|null, titleSource, cwdRecorded|null, partial: boolean }
HeadProbe  { ref, firstAtMs|null, cwdRecorded|null, hints: Hint[], partial: boolean, bytes, head: string|null }          hints only from the `environment` attachment and the first `queue-operation` (transcript-format 3.5)
RelatedEntry { ref, localIds: string[], firstAtMs|null, lastAtMs|null, cwdRecorded|null, title|null }      a transcript whose head claims at least one `local_<id>`
TreeIndex  { ref, size, mtimeMs, headFingerprint, resume: { offset, size, mtimeMs }, stable: boolean,
             nodes: Node[], byUuid: Map<string, number>, boundaries: Map<string, CompactMeta>,
             latest: { customTitle, agentName, lastPrompt, mode, permissionMode, cwd, relocatedCwd },   each: { value, nodeIndex } | null
             versions: string[], models: string[], linkHints: Hint[],
             counts: { linesRead, skipped: Map<string, number> } }
Node       { i, offset, length, type, subtype|null, uuid|null, parentUuid|null, logicalParentUuid|null, tsMs|null, flags }
flags      bit set: SIDECHAIN, META, COMPACT_SUMMARY, BOUNDARY, HAS_TOOL_USE, HAS_TOOL_RESULT, PEER, OVERSIZE
```

Warning notes also include `probe-limit` and `related-cap` (a truncated or capped related index). Error codes (stable): `store-missing`, `bad-ref`, `ambiguous-id`, `not-found`, `denied`, `file-too-large`, `too-many-nodes`, `scan-timeout`, `aborted`, `stale-index`, `sidecars-off`, `io-error`. Warning notes (never errors): `foreign-owner`, `rescan:<reason>`, `torn-tail`, `outside-sync-window-possible`.

`TreeIndex.byUuid` and `Node` hold offsets and metadata only; line bodies are never kept (architecture 4.2 step 2).

### Config keys

One table; C12 validates and owns persistence (ui config table), this spec owns the meaning and defaults. Defaults marked `Verify` are tuned by `node test/scale.js` on a 450 MB synthetic file.

| Key | Type | Default | Owner | Basis |
|---|---|---|---|---|
| `store.dir` | absolute path | `<home>/.claude/projects` | reader | `Verify` that the sync places sessions there (VF: it covers only "the projects store"); replaces the ui key `storeDir` |
| `reader.readSidecars` | boolean | `false` | reader | OD-6 (recommended off; threat model AC-05) |
| `limits.lineCapBytes` | int | 4 MiB | reader | observed maximum line 2.3 to 2.4 MB |
| `limits.fileCapBytes` | int | 1 GiB | reader | observed maximum 450 MB |
| `limits.maxNodes` | int | 500,000 | reader | observed 176k lines in the largest file; about 320 bytes a node, so about 150 MiB of node table at the cap (measured). A realistic 450 MiB file has about 173,000 nodes (1.3 s, 162 MiB RSS); one of that size with lines of 514 bytes has 918,404 and gives `too-many-nodes` |
| `limits.readChunkBytes` | int | 1 MiB | reader | |
| `limits.scanTimeMs` | int | 120,000 | reader | `Verify` by the scale test |
| `limits.probeHeadBytes` / `limits.probeTailBytes` | int | 64 KiB / 256 KiB | reader | listing only |
| `limits.maxFolders` / `limits.maxCandidates` | int | 500 / 200 | reader | listing only |
| `limits.maxSidecarBytes` | int | 1 MiB | reader | only with `reader.readSidecars` |
| `limits.maxLinkHints` | int | 500 | reader | |
| `limits.maxLinkProbes` | int | 500 (head probes per related-index call, newest files first) | reader | |
| `limits.linkProbeTimeMs` | int | 30,000 (`Verify` by the scale test) | reader | |

Shared leaf modules built by this component and used by every layer (L0, no dependency upward): `src/paths.js` (credential-name patterns, segment validators, `mapFolderName`) and `src/text.js` (`normalizeTitle`, control and bidi stripping, UTF-8-safe truncation; the title rules are written in context-reconstruction 6). Both files belong to C1's file list (architecture 4.1 is updated to match); C3 imports them.

Memory bound: peak heap above the node table is at most `limits.readChunkBytes` + 3 × `limits.lineCapBytes` (line bytes, decoded string, parsed object: `Verify` by test)
independent of file size. The node table grows with line count only.

## State ownership

One owner per stateful concept. Searches ran on 2026-12-19: `grep -rlE "createReadStream|createInterface" node_modules/@deepseek-ai/*/src`
(hits: attachment stores, `fs-local`, instruction file reading, speech runtime; none reads JSONL transcripts, and none is a plain-JS import for this plugin);
`grep -rlE "createReadStream|readline" plugins --include=*.js` over the sibling plugins `plugins/dsh-delegation-models` and `plugins/dsh-token-balance` (no hit); `grep -rliE "claude|transcript" plugins --include=*.js` (no hit, reviewer run, 2026-12-19); architecture 8 rows "Claude transcript", "Transcript index or cache".

| Concept | Single owner | Readers and writers, interface | Existing equivalents searched (commands or paths, result) | Second owner |
|---|---|---|---|---|
| Transcript bytes | Claude Code and its sync script (outside this plugin) | C1 reads through `store-fs.js` only | see above: none in DSH or siblings | none |
| `TreeIndex` (nodes, boundaries, latest metadata, hints) | The caller of `scan`; C1 builds it, returns it and keeps no copy | C2 and C5 read it; a resume token is the same object | none (D2 in architecture: derived, disposable) | none |
| Persisted index or cache | none in v1 (architecture D2) | If added later: C1 writes `<profile dir>/claude-sessions/index/<key>.json`, offsets only, mode 600 | `dsh-delegation-models/src/state.js` is policy state, a different concept | none |
| Related-transcript index | The caller of `relatedIndex` (the graph builder, linked-sessions); C1 builds it per call and keeps nothing | read-only, bounded, rebuilt per call; no file, no cache | `grep -rliE "claude|transcript" plugins --include=*.js` (no hit); no DSH service indexes foreign transcripts (architecture 8) | none |
| Store root, switches and limits | Plugin config (C12) | C1 receives them at `createStore` and never writes them | architecture 8 "Plugin config" row | none |
| Text helpers (`normalizeTitle`, truncation) | `src/text.js` (L0) | called by C1, C5 (context-reconstruction 6), C6 (session-import 3.5) and C11; one definition | one definition for the reader, C5, C6 and C11 | none |
| Shared path rules (`paths.js`) | C1 (L0) | C1, C3 import it | `paths.js` is in C1's file list; no other module defines credential patterns | none |
| Per-transcript scan lock | C11 (architecture 8 "Import lock") | C1 is stateless between calls | same row | none |

## Behaviour

### 1. The single read seam `store-fs.js` (INV-2)

`store-fs.js` is the only module under `src/` that imports `node:fs` or `node:fs/promises` for **reading**; `ledger-fs.js` (C7, session-import 4.6) is the one other importer, allowed for the continuation ledger alone (threat model INV-2 allows exactly these two; tests and the fixture generator are outside the `src/` check). It is read-only and rooted, and it serves every read of the plugin: the transcript store (this spec), and the user Claude folder and the project files read by C3
([instructions-and-settings.md](instructions-and-settings.md) 1). There is no second facade. Loaders receive the seam as a parameter and name a root on each call.

- Exports exactly `createSeam({ store, userClaude, toolResults })` returning `{ open, read, close, stat, lstat, fstat, readdir, realpath, registerProject, candidate }`. Every call takes a **root** (`"store"`, `"userClaude"`, or a project handle returned by `registerProject`) and a **relative segment array**, never a path. It never references any `write*`, `append*`, `rename`, `unlink`, `rm`, `mkdir`, `chmod`, `utimes`, `copyFile`, `symlink`, `truncate` or `createWriteStream`; `open` passes only `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`. `store-fs.js` has no `mkdir`. The only directory the plugin ever creates is the continuation ledger's own fixed directory (mode 0700), created by `ledger-fs.js` (session-import 4.6) and nothing else; no working directory is ever created (a missing cwd is `cwd-missing`). `store-fs.js` calls the platform through a default-object `fs` (not destructured named imports), so a test spy applies to every call.
- Roots:

| Root id | Real root | Allowed segment shapes |
|---|---|---|
| `store` (fixed at `createSeam`) | `store.dir` | `<folderKey>` (listing), `<folderKey>/<id>.jsonl`, `<folderKey>/<id>/custom-title.json`, `<folderKey>/<id>/tool-results/<name>.txt` **only when `toolResults` is true** (= `reader.readSidecars`), `<folderKey>/<id>/subagents` (listing, counts) with `folderKey` = `^[A-Za-z0-9._-]{1,255}$` (not `.` or `..`), `id` = lower-case uuid, `name` = `^[A-Za-z0-9._-]{1,128}$` |
| `userClaude` (fixed at `createSeam`) | `instructions.userClaudeDir` | an **allowlist by exact relative name**, nothing else: `CLAUDE.md`, `settings.json` (its `permissions` only, instructions-and-settings 5), `rules/<name>.md`, `agents/<name>.md`, `skills/<name>/SKILL.md`, and, for imports from a project file, top-level `<name>.md` files only. Everything else is refused (`denied`): `projects/`, `debug/`, `plans/`, `plugins/`, any other directory, any file with another name or extension, any credential-named file, any `*.jsonl` |
| project roots (registered later, any number) | `registerProject({ projectRoot, floor })` returns a **handle**; the seam keeps a map of project roots **keyed by real path**, so registration is idempotent (the same real root gives the same handle) and two Sessions with different roots coexist, each read going through its own handle and never reaching the other's subtree. Registration re-runs the always-refused checks of instructions-and-settings 2 (`/`, the home directory, the user Claude folder, the store) and requires `projectRoot` inside `floor`. Callers: `loadPack` registers before it reads (instructions-and-settings 2); it is reached by C11 at import (after the working directory was mapped and allowed) and by the delivery provider (C9) lazily on first use at resume, from the Session header's cwd (`locateProject` there gives the same `floor`; an explicit choice outside every allowed root registers with `floor` equal to the cwd itself: it was confirmed at import, and a forged header can only reach its own allowlisted files). At most 64 handles are kept; the oldest is dropped when exceeded, and the next use registers again. `floor` is the first allowed root that contains the cwd, or the explicitly chosen directory itself | the exact names of instructions-and-settings 1 and 5, and imports that pass its gate, **inside the subtree of `floor`**: the project root, the directories down to the cwd, and ancestor directories of the project root only up to `floor` |
| `candidate` (handle, not a root) | none | `stat`, `lstat` and `realpath` of an arbitrary absolute path for `mapCwd` and for resolving the path arguments of a tool call (`matchRule` callers). No `open`, no `read`, no `readdir`; results never leave as file content |

- For every call the seam joins the segments to the root's real path, resolves with `realpath`, and requires the result to be equal to or below the root's real path (a symlink pointing out of the root is `denied`).
  Any segment matching the credential patterns in `src/paths.js` (`credentials`, `.credentials`, `apiKey`, `token`, `secret`, `.key`, `.pem`, `.env`, `.netrc`, `id_rsa`, `id_ed25519`; case-insensitive substring on the segment) is `denied` on the `userClaude` and project roots; on the `store` root the pattern applies to the names **below** the folder key only, because a folder key is a working-directory path (a project folder called `token-service` is a legitimate key) and is validated by its own regex; the only exception is the exact names `settings.json` and `settings.local.json` on `userClaude` and `project` (they hold permissions, not credentials; instructions-and-settings 5).
- **Opened files** (`open` on any root): `lstat` first and refuse a symlink, a FIFO, a socket, a device, a directory, and a hard-linked file (`nlink > 1`); open with `O_NOFOLLOW | O_NONBLOCK`; `fstat` the descriptor and require a regular file whose `dev` and `ino` equal the checked entry (`changed-during-read` otherwise); then re-resolve the path and require it still inside the root. A mode with the world-writable bit (`0o002`) is `denied` for transcripts (AC-01); a file whose owner differs from the process user is read, and the result carries the warning note `foreign-owner`. `Verify` TV3: `O_NOFOLLOW` semantics on the host platforms (it only protects the last path component; the per-call `realpath` covers the rest).
- Tests inject a fake seam over memory buffers or a temp directory; every loader takes the seam as a parameter and never imports `node:fs`.

### 2. Store discovery and listing

#### 2.1 Store root

`store.dir` is configured by C12 (default and `Verify` in the config table). The plugin never
looks above it, so credential files beside it are unreachable. Missing root → `store-missing` with the hint to set `store.dir`.

#### 2.2 Folder-name mapping

`mapFolderName(p)` replaces every character that is not `A-Z`, `a-z` or `0-9` with `-` (observed rule). Properties: one output character per UTF-16 code unit (`Verify`: non-ASCII letters and astral characters;
the unit test pins the choice and the reader falls back to the folder scan below if no folder matches). The mapping is **not invertible**: `/a/b-c` and `/a-b/c` give the same name.
Therefore:

- To find sessions of a working directory, compute the key for each **candidate directory**: the Workspace path, each `instructions.pathMap` result and each `pathMap.from` prefix join (instructions spec 2), then
  compare to `readdir(root)`. Two candidates that map to the same key are one key (de-duplicated).
- A synced store may carry a renamed prefix (VF); listing therefore also supports `cwdHints = []` (no key filter): scan all folders up to `limits.maxFolders`, and each candidate's recorded `cwd` comes from its head probe, so the user can match by path text.
- Never convert a folder name back into a path for use on disk.

#### 2.3 Listing by head and tail probe

For each folder (filtered by `folderKeys` if given), `readdir` it; keep entries matching `^<uuid>\.jsonl$` that `lstat` reports as regular files (symlinks are `denied` and skipped silently, counted in `notes`).
Order by `mtimeMs` descending and keep `limits.maxCandidates`; set `truncated` if more existed.

For each kept file read **at most** `limits.probeHeadBytes` from the start and `limits.probeTailBytes` from the end (one `read` each; no full scan):

- Parse only complete lines inside each window (head: drop the last incomplete line; tail: drop the first partial line unless the window starts at 0). A window that holds no complete line yields no data, and `partial: true`.
- From the head: first `cwd`, first `timestamp` (`createdAtMs`), first `version` (diagnostic only).
- From the tail: last `timestamp` (`lastAtMs`), last `custom-title`, `agent-name` and `cwd` values (observed key names; a title line may lie outside the tail window, then the title is `null` or from the sidecar).
- Title: `custom-title.json` (a 4 KiB read) first, then `custom-title` line, `agent-name`, else `null`; a `last-prompt` line is never a title, because a list shows no text of a message (AC-16) (same order as context-reconstruction 6; `titleSource` is the winner).
  Titles are normalized by `normalizeTitle` from `src/text.js` (80 UTF-8 bytes).
- `lastAtMs` falls back to `mtimeMs` and `partial` is set when the tail is unreadable; an `mtime` of a synced file may be the sync time, not the last activity (VF: two-way newer-wins sync), so `mtimeMs` is shown only as a fallback.

Listing never reads a whole file and does not open sidecars except `custom-title.json`. Cost per candidate: at most two reads of ≤ 320 KiB.

#### 2.4 Sync-window caveat

The sync script copies the last 30 days, every five minutes, two-way, newer wins, no deletes (observed). Consequences the reader and UI must state, not hide:

1. A session older than 30 days may be absent: `not-found` carries the note `outside-sync-window-possible`.
2. A live session grows while listed; sizes and `lastAtMs` can lag by up to the sync cadence.
3. A sidecar (`custom-title.json`) may be older or newer than its transcript, or missing: tolerated.
4. The file may be replaced between `list` and `scan`: `scan` re-stats; the preview shows `stable: false` if it changes.

#### 2.5 Related transcripts: the reverse index (linked sessions)

The desktop app's linked sessions are separate transcripts. Two forms resolve a `local_<id>` to a transcript (verified facts): the parent's reminder gives local id and uuid (an extraction on the parent's own scan, transcript-format 3.5), and the **child's own head** carries the local id (an `environment` attachment near line 3 and the first `queue-operation` name a `side-session-notes/local_<id>` directory). The second form needs the heads of many transcripts, so C1 provides a bounded, read-only reverse index. The graph that uses it (resolution, `resumed` chains, ambiguity) belongs to linked-sessions; C1 only answers "which transcripts claim this local id".

`Store.probeHeads(refs, { signal, headBytes })`: for each ref, read at most `limits.probeHeadBytes` from the start through the seam; parse only complete lines inside the window (at most 200); take `cwdRecorded` and `firstAtMs` from the first conversation-like line, and `hints` **only** from `attachment` lines of `attachment.type` `environment` and the first `queue-operation` line, with the `side-notes` pattern of transcript-format 3.5 (so a hint can never come from a tool result or a prompt). Nothing else is parsed or kept; a window with no complete line gives `partial: true`. `bytes` is the file size and `head` the fingerprint (SHA-256, first 32 hex characters) of the window, or of its first `headBytes` bytes when that is given; the parsed lines are the same either way.

`Store.relatedIndex({ folderKeys? })`:

1. Folder scope: the folder of the transcript being imported first, then the other folders under `store.dir` (up to `limits.maxFolders`), or exactly `folderKeys` when given. A child may live in a different folder than its parent (another working directory).
2. Files: regular `<uuid>.jsonl` files as in 2.3, newest `mtimeMs` first across all scoped folders, at most `limits.maxLinkProbes` (`truncated: true` and the note `probe-limit` when more exist).
3. For each file apply the `probeHeads` logic. A file whose head carries at least one valid id (`^local_[0-9a-f]{6,64}$`) becomes a `RelatedEntry`; for those only, the tail window (`limits.probeTailBytes`) gives `lastAtMs` (fallback `mtimeMs`) and the title as in 2.3.
4. `byLocalId` maps each id to its entries ordered by `firstAtMs`, then `lastAtMs`, then uuid; more than 16 entries for one id keep the first 16 and add the note `related-cap` (a resumed session repeats its id: observed, 5 ids ambiguous). Two or more entries for one id are evidence of a resumed chain; whether that is ambiguous is the graph builder's decision.
5. The call honors the `AbortSignal` and `limits.linkProbeTimeMs`: on a time breach it returns what it has with `truncated: true` and the note `probe-limit` (an index is useful when partial; a scan is not).
6. Cost bound: at most `limits.maxLinkProbes` reads of `limits.probeHeadBytes` (about 32 MB at the defaults) plus the tails of the claiming files. No file is written and no cache is kept (the index is rebuilt per call).

Coverage is partial by nature (verified facts: 9 of 14 links resolved in the probed orchestrator; 5 cannot be resolved from synced transcripts, and only 10 of 171 transcripts carry the child-head form); a missing claim is reported by the graph as unresolved and is never guessed. The index never follows a path found in a hint: the only values taken from a hint are ids, matched by pattern, and a uuid is accepted only if `Store.resolve` finds its file inside `store.dir`.

### 3. Streaming scan

#### 3.1 Algorithm

1. Open through the seam (section 1 rules: no symlink, FIFO, device or hard link; `O_NOFOLLOW | O_NONBLOCK`; world-writable refused); refuse size over `limits.fileCapBytes` (`file-too-large`); take `fstat`: `size0` and `mtime0`. **Read at most `size0` bytes**: later growth is never read in this call (AC-03).
2. Read `limits.readChunkBytes` at a time into one reusable buffer. Search each chunk for byte `0x0A`. Multi-byte UTF-8 characters never contain `0x0A`, so splitting on bytes is safe.
3. Accumulate the bytes of the current line in a list of chunk slices up to `limits.lineCapBytes`. Past the cap the accumulated slices are dropped, the line is marked oversize, and following bytes are only counted until the next `0x0A`.
   An oversize line becomes a node `{type: "oversize", uuid: null, flags: OVERSIZE}` and is counted `oversize`. Its ids are unknown on purpose: extracting ids from a prefix of untrusted text could pick nested values.
4. For a complete line: strip a trailing `\r`; strip a UTF-8 BOM on the first line; ignore a blank line (counted `blank`); decode as UTF-8 (invalid sequences become U+FFFD); `JSON.parse` in `try/catch`; a throw or a non-object is counted `bad`.
5. Hand the object to `format.readLine` (transcript-format 3.1): it returns a `Node` plus side data (`latest.*`, boundary metadata, hints, version, model). Push the node; if `nodes.length` would exceed `limits.maxNodes` → `too-many-nodes`.
   `byUuid` keeps the **later** index for a duplicated uuid (`dup-uuid` counted; `Verify`).
6. After every chunk: if `signal.aborted` → `aborted`; if elapsed time over `limits.scanTimeMs` → `scan-timeout`. Neither returns a partial index.
7. At `size0`, a trailing partial line (no `0x0A`) is not parsed and is counted as the skip `torn-tail` (a torn last line is a counted skip, AC-03); `resume.offset` is the offset of its first byte. `fstat` again and `stat` the path: if size or `mtimeMs` differ from `size0`/`mtime0`, or the path now names another file, `stable = false`.
8. `headFingerprint` = SHA-256 of the first `min(size, 4096)` bytes, hex, first 16 characters. It detects replacement of the file by the sync.

Nothing is cached between calls. No whole-file `readFile`, `readFileSync`, `createReadStream().toArray()`, or `split("\n")` of a whole file exists in the module (static test).

#### 3.2 Resumable offsets

`scan(ref, {resume: previousIndex})` continues from `previous.resume.offset` when **all** hold: the new size ≥ the previous `resume.offset`; the new `headFingerprint` equals the previous one; the byte at `offset - 1` is `0x0A` (or offset is 0). The call parses only the new bytes
and returns a copy of the previous tables plus the new nodes. Otherwise it performs a full scan and adds the note `rescan:<reason>` where reason is `shrunk`, `head-changed` or `misaligned`. `Verify`: whether Claude Code ever rewrites earlier lines in place (the fingerprint and duplicate-uuid handling bound the damage, not remove it).

#### 3.3 Side data collected during the scan

- `latest.*`: for each metadata line type (`custom-title.customTitle`, `agent-name.agentName`, `last-prompt.lastPrompt`, `mode.mode`, `permission-mode.permissionMode`, `relocated.relocatedCwd`) and for the `cwd` key of conversation lines, the last occurrence in file order (key names observed in one orchestrator session, transcript-format 1.3; value normalized later by C5). `latest.lastPrompt` is kept for the interface; no component shows it.
- `boundaries`: for each `compact_boundary` node, the parsed `compactMetadata` (transcript-format 6, criterion 6).
- `versions` (sorted, at most 64) and `models` (at most 32) from lines the reader parses anyway.
- `linkHints`: the patterns of transcript-format 3.5, applied **only** to the injected line classes listed there (peer, reminder and other injected `user` lines classified by `classifyUser`, `environment` attachments, the first `queue-operation`) and never to `tool_result`, assistant, prompt or `user-unclassified` text, plus every `continued-in` and `derived-from` line; at most `limits.maxLinkHints`.

#### 3.4 Reading by offset

`readLine(ref, node)` validates the node is within `[0, size)`, the length ≤ `limits.lineCapBytes`, reads exactly `node.length` bytes, parses, and checks that the parsed `uuid` equals `node.uuid` (when not null). On mismatch → `stale-index`; the caller should re-scan. It never searches for a newline.

### 4. Concurrency and cancellation

`scan` accepts an `AbortSignal` and checks it per chunk. Calls hold no module state, so they are re-entrant; the single-import-per-transcript lock is C11's. File handles are closed in `finally`.

## Platform notes

Linux and macOS: `0x0A` splitting and POSIX path rules. Windows: `store-fs.js` path joining uses `path.join` and the `denied` containment check compares `realpath` values case-insensitively; v1 targets Linux (the build box) and macOS. Not tested on Windows: `Verify`.

## Testing

Fakes: an in-memory seam over `Buffer`s; a temp directory for the real-fs path (tests create everything with the synthetic generator, [context-reconstruction.md](context-reconstruction.md) section 9). No real transcript is read. Test files named in the threat model section 8 keep those names.

| Test file | Covers |
|---|---|
| `test/folder-map.test.js` | `mapFolderName` on ASCII, spaces, dots, slashes, Unicode (pins the code-unit choice), non-invertibility |
| `test/store-list.test.js` | head and tail probe, partial windows, title order, `limits.maxCandidates`, symlinked file skipped, no full read (fake counts bytes read per file ≤ 320 KiB), `ambiguous-id`, outside-sync-window note |
| `test/reader-scan.test.js` | counts, oversize line skipped without growth of heap, bad JSON, blank lines, CRLF, BOM, trailing partial line, duplicate uuid, 100k-deep array line, abort and time budget, `readLine` staleness |
| `test/reader-stability.test.js` | a stream stub that appends, shrinks or replaces the file mid-scan: `stable: false`, at most `size0` bytes read, torn tail counted; resume equals a full scan of the grown file; shrunk, replaced head and misaligned give `rescan:*` |
| `test/seam-projects.test.js` | project roots: idempotent registration returns one handle per real path; two Sessions with different roots coexist in one process and neither handle reads the other's files; a root outside its `floor`, `/`, home, the user Claude folder and the store are refused; a dropped handle is re-registered on next use; ancestors are read only up to `floor` |
| `test/related-index.test.js` | `probeHeads` and `relatedIndex` on generated linked sets (context-reconstruction 9, L01 to L05): a child claims a local id in its head, a resumed pair repeats it, an id with no claimant, a reminder planted in a tool result or prompt of a head window (no hint), hostile ids (`local_../..`, 10,000 distinct ids), `limits.maxLinkProbes` and the time budget truncate with `probe-limit`, abort, per-id cap 16, reads never exceed `limits.probeHeadBytes` plus the tail per claiming file, no file written |
| `test/hostile-store.test.js` | mode 0666 file refused; foreign owner warns (stat stub); symlink to a synthetic credential-named file, symlink loop, FIFO (open must not hang: 1 s timeout), device-like and directory named `x.jsonl`, hard-linked file, symlink as the store folder |
| `test/store-readonly.test.js` | static: `store-fs.js` export list and forbidden identifiers, and that exactly `store-fs.js` and `ledger-fs.js` are the `src/` modules importing `node:fs`, that `ledger-fs.js` touches only the ledger path, and that the only `mkdir` in `src/` is the ledger directory's in `ledger-fs.js`; runtime: a write-path spy on the default-object `fs` and `fs/promises` (every write-capable function) records every open flag and call during list, scan, readLine and a full import against a synthetic store: only read-only calls under the store and the user Claude folder, and at most the one allowed `mkdir` |
| `test/allowlist.test.js` | the user Claude folder by exact relative name only (`debug/x.txt`, `plans/x.md`, `plugins/x.md`, `projects/x.jsonl`, a symlink out of it, an unlisted top-level file are refused; `CLAUDE.md`, `rules/a.md`, `agents/a.md`, `skills/a/SKILL.md` accepted), a `token-service` store folder key accepted; traversal (`..`, absolute, encoded, NUL, backslash), credential-named segments, symlink out of a root, wrong id forms, the roots `store`, `userClaude`, `project` and the `candidate` handle (no `open`), `project` outside `floor`, the `settings*.json` exception only on `userClaude` and `project`, `tool-results/*.txt` untouched while `reader.readSidecars` is `false` (instrumented fs) |
| `test/hostile-reader.test.js` | line of cap+1 bytes, line without newline over the cap, 100k distinct `type` values, `type: "__proto__"`, giant `uuid`, deep JSON, empty file, file of only newlines, binary garbage, abort mid-scan |
| `test/fuzz-lines.test.js` | a seeded mutation fuzz over generated transcripts (and, once C3 exists, instruction files) through scan, selection and normalization: never a crash, hang, leaked sentinel or untyped error; fixed seeds, fixed iteration count, run under a heap limit |
| `test/cache.test.js` | AC-32 in v1: the reader writes nothing and keeps no index or cache; list, scan, related-index and import under a temp profile and data directory create no file there other than the continuation ledger (the one permitted exception, owned by C7 and `ledger-fs.js`, session-import 4.6: instrumented fs and a before/after directory listing allow exactly that path), nothing under the Claude store or a repository, and nothing else is written except by DSH's own Session store (the test double of `sessionPersistence`); if a cache is added later this test is extended with the mode, location and tamper cases of the threat model |
| `test/runtime-permissions.test.js` | AC-57: the integration run (list, scan, related index, an import against fakes, an instruction load) executes under `node --permission --allow-fs-read=<synthetic roots> --allow-fs-write=<ledger dir>` without `--allow-child-process` and `--allow-worker`, with the seam calling `fs` through an **injectable object** (default object, never destructured named imports) so the same run can also use a spy; negative controls: a read outside the synthetic roots, a write outside the ledger directory, a `child_process` spawn and a worker each fail with `ERR_ACCESS_DENIED` (`Verify`: Node version and flag support on the build box; the test is skipped with a visible note, never silently, where the flag is absent) |
| `test/no-spawn.test.js` | static: no `child_process`, `worker_threads`, `cluster`, `node:vm`, `eval`, `new Function`, `process.getBuiltinModule`, `process.binding`, `module.createRequire`, `process.dlopen` or non-literal `import()`/`require()` in `src/`; runtime: a spy on every `child_process` function across list, scan, import and the related index sees zero calls; negative control on a fixture |
| `node test/scale.js` (manual) | generates a 450 MB synthetic file (`make-transcript.js --bytes 450M`), scans it with `--max-old-space-size=512`, prints peak RSS, heap peak and time; records the figures for the `Verify` limits. Then measures a preview, a links report, an import and a restore of sessions with up to 20,000 small calls, 300 to 5,000 results of 0.2 to 12 KB, 10,000 results of 2 KB, results of 4 MB and 100 hostile results, and prints processor time and the longest block of the Host (Node 22.24.0: at most 0.25 s, and the processor time grows linearly) |

## Implementation steps

1. `src/paths.js` and `src/text.js`: credential pattern list, segment validators, `mapFolderName`, `normalizeTitle`. Tests: `folder-map`, `allowlist` (pure part).
2. `src/store-fs.js`: the seam with the open rules and roots. Tests: `store-readonly`, `allowlist`, `hostile-store`.
3. `src/store.js`: `createStore`, `list`, `resolve`, `stat`, `custom-title.json` and gated sidecar reads. Test: `store-list`.
4. `src/reader.js`: scan loop, node table, resume, `readLine`. Tests: `reader-scan`, `reader-stability`, `hostile-reader`.
5. `fuzz-lines` harness, `no-spawn`; then `test/scale.js` and recorded figures; update the defaults in the config table if the measurements differ.

## Acceptance criteria and verification status

| # | Criterion | Proven by | Status |
|---|---|---|---|
| 1 | Only `store-fs.js` (all reads, C1 and C3 included) and `ledger-fs.js` (the ledger only) import `node:fs`/`node:fs/promises` in `src/`; `store-fs.js` exposes only the listed read functions and passes no write flag; nothing is written under the Claude store, the user Claude folder or a repository, and the only directory ever created is the ledger's own (mode 0700, `ledger-fs.js`) (INV-2, INV-3, AC-07). Method: static import scan over `src/` and a write-path spy on `fs` | `test/store-readonly.test.js` | Passing |
| 1a | The integration run under the Node permission model, read-only outside the ledger directory and without child-process and worker rights, completes, and its negative controls fail as expected; the seam's `fs` is injectable (AC-57) | `test/runtime-permissions.test.js` | Passing (Node 22.24.0) |
| 2 | Any ref or path with traversal, absolute form, credential-like name, or a symlink pointing out of a root is refused with `denied` or `bad-ref`; only allowlisted names are opened (the user Claude folder by exact relative name, never by a denylist); a store folder key such as `token-service` is accepted; `tool-results/*.txt` is untouched while `reader.readSidecars` is `false` (AC-05) | `test/allowlist.test.js` | Passing |
| 3 | A file with a 6 MiB line scans without heap growth beyond `limits.lineCapBytes` × 3 and counts the line as `oversize`; every cap breach is a typed code (AC-04) | `test/reader-scan.test.js`, `test/hostile-reader.test.js` | Passing |
| 4 | Scanning a 450 MB synthetic file peaks below the stated memory bound and within `limits.scanTimeMs` | `node test/scale.js` | Passing (Node 22.24.0, heap limit 512 MiB, 450 MiB file: 173,312 lines of 2.7 KB in 1.3 s with a peak of 162 MiB; 918,404 lines of 0.5 KB pass the node limit, and without it take 3.7 s and 401 MiB) |
| 5 | `list` reads at most `probeHeadBytes + probeTailBytes` per candidate and never opens a whole transcript | `test/store-list.test.js` | Passing |
| 6 | A file that grows, shrinks or is replaced during the scan yields `stable: false`, at most `size0` bytes are read, a torn last line is a counted skip; a resumed scan equals a full scan of the grown file; a replaced or shrunk file forces a full scan with a reason note (AC-03) | `test/reader-stability.test.js` | Passing |
| 7 | `scan` stops on abort and on the time budget with `aborted` and `scan-timeout` and returns no partial index | `test/reader-scan.test.js` | Passing |
| 8 | Hostile type names, ids and nesting never throw out of `scan` and never add keys to any object | `test/hostile-reader.test.js` | Passing |
| 9 | No module launches a process or evaluates code (INV-1). Method: static import scan with the extended forbidden list and a spy on `child_process` | `test/no-spawn.test.js` | Passing (the spy runs in `test/e2e-chain.test.js`) |
| 10 | Not-found for a session outside the 30-day window carries the note `outside-sync-window-possible`; a uuid in two folders gives `ambiguous-id` | `test/store-list.test.js` | Passing |
| 11 | The store root default and the non-ASCII folder-name rule match the real sync layout | A listing on the real box with a synthetic-named test folder, or the owner's confirmation of the sync script | Verify |
| 12 | `custom-title.json` (one key, `customTitle`, observed in one orchestrator session) is read; the `tool-results` pointer shape stays unmeasured | `test/store-list.test.js`; pointer shape: sanitized probe (transcript-format 6, row 12) | Passing; pointer shape Verify |
| 13 | The seam serves `store`, `userClaude` and `project` roots and the stat-only `candidate` handle; a read of any other root, of a credential-named file, of a hard-linked, FIFO or device file, and of a world-writable transcript is refused (AC-01, AC-02); a foreign owner warns | `test/allowlist.test.js`, `test/hostile-store.test.js` | Passing |
| 14 | A seeded mutation fuzz over generated transcripts never crashes, hangs, leaks a sentinel or returns an untyped error (AC-36) | `test/fuzz-lines.test.js` | Passing |
| 15 | The reader itself never writes and v1 keeps no index or cache: a scan, a list and an import create no file under the profile or data directory except the continuation ledger (C7, `ledger-fs.js`), and nothing under the Claude store or a repository, and nothing else outside DSH's own Session store is written (AC-32) | `test/cache.test.js` | Passing |
| 16 | The seam holds several project roots at once (a map keyed by real path): registration is idempotent, the import and the delivery provider both register through `loadPack`, and one Session's handle cannot read another's root | `test/seam-projects.test.js` | Passing |
| 17 | The related index finds transcripts that claim a `local_<id>` in their head by head probe only, orders resumed chains, is bounded by `limits.maxLinkProbes`, `limits.linkProbeTimeMs` and a per-id cap, never reads beyond the head (and the tail of claimants), takes ids only from the injected line classes of the head and never a path, and writes nothing | `test/related-index.test.js` | Passing |
| 18 | Folder keys are never converted back to a path and refs are pattern-checked (AC-27); proven by the AC-26/27 row of [instructions-and-settings.md](instructions-and-settings.md), which owns that test | see that row | Passing (that row) |
