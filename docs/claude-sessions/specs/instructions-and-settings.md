# `paths.js`, `instructions.js`, `settings.js`, `agents-skills.js` (C3): working directory, project instructions, settings policy, agents and skills

| | |
|---|---|
| Status | Approved |
| Layer | L3 policies (architecture 4.1, component C3); delivery of the pack is C9 (session-import spec) |
| Licence | Repository licence (`dshmazz-plugins`) |
| Work package | Wave 2 reader wave, parallel to C1/C2/C5 (architecture 12); enforcement of the project rules and the gates is C8 (hooks-policy spec, v1) |
| Depends on | `src/paths.js` and `src/text.js`, built first by C1 and part of C1's file list ([transcript-reader.md](transcript-reader.md)); C3 reads only through the single read seam `store-fs.js` of the reader spec (INV-2; the one other `node:fs` importer, `ledger-fs.js`, is the ledger's and is not used here) and never imports `node:fs`; `toolmap.js` (`dshToolFor`, tool-mapping spec) for tool names; Node built-ins other than `node:fs` |
| Standards | none published; Claude Code behaviour for `CLAUDE.md` imports, `settings.json` permissions, agents and skills is described in Claude Code's documentation, **not fetched here**: every such statement is marked `Verify (docs)` |

## Purpose

C3 prepares what a continued session needs from the **project**, not from the transcript: the local working directory that replaces the recorded one, the project instructions
that DSH does not load itself, the restrictions found in Claude settings, and the Claude agent and skill definitions. It returns one plain-data `InstructionPack`. It
never executes anything, never widens a permission, and treats every file as untrusted text.

It deliberately does not: render files that `dsh-agent-instructions` already renders; run hooks or read `env`; emulate Claude's `allow` rules; start subagents (v1); write any file.

## Interfaces

Plain data in, plain data out; every function returns `Result<T>` and never throws (architecture 5.2).

```text
mapCwd({ recorded, relocated?, pathMap, allowedRoots, userChoice?, fallbackCwd?, userDir, storeRoot }, seam) -> Result<CwdPlan>
locateProject(cwdLocal, allowedRoots, seam) -> Result<{ projectRoot, floor }>
CwdPlan   { cwdLocal: string, how: "user" | "map" | "same" | "fallback", from: string | null, projectRoot: string, floor: string }

loadPack({ cwdLocal, config }, seam) -> Promise<Result<InstructionPack>>      cwdLocal = the Session header's cwd; no recorded path, no pathMap
mapCwdMany(items: { id, recorded, relocated?, userChoice? }[], shared, seam) -> Result<{ id, result: Result<CwdPlan> }[]>      one `mapCwd` per tree member, failures per member
loadPackMany(cwds: string[], config, seam, { signal }) -> Promise<Result<Map<cwdLocal, Result<InstructionPack>>>>      `loadPack` once per distinct real cwd
InstructionPack {                                     architecture 4.3
  cwdLocal, projectRoot,
  sections:   [{ origin, kind: "claude-md" | "import" | "rule" | "user-claude-md" | "ancestor", relPath, text, bytes, truncated }],
  skippedDsh: [{ relPath, reason: "rendered-by-dsh" }],       files DSH already renders (not delivered again)
  permissions: { deny: Rule[], ask: Rule[], allowIgnored: int },
  ignored:    [{ source, key, reason, count? }],             settings keys not used: `key` from the closed list of 5, else "other"
  agents:     [AgentDef], skills: [SkillDef],
  warnings:   [{ code, count }]
}
Rule     { tool: string, claudeTool: string, specifier: string | null, source: "user" | "project" | "local", raw: string }
AgentDef { name, description, tools: string[] | null, model: string | null, relPath, bytes }     tools and model are display data only
SkillDef { name, description, source: "user" | "project", relPath, bytes, ignoredKeys: string[] }

parseImports(text) -> [{ token, index }]                       pure
resolveImport(token, fromFile, roots) -> {realPath} | {reject: code}     over the seam
compileRule(raw, source) -> Rule | null                        pure
matchRule(rule, call: { name, arguments, resolvedPaths }, ctx: { cwd, projectRoot, home }) -> boolean     pure; deny and ask only
matchPermissions({ deny, ask }, call, ctx, meter?) -> { decision, number, rule } | null     pure; one work budget for all rules; a caller with several packs passes one `meter` to every call
pathArguments(call) -> string[] | null                         pure; the paths a call names as written, which C8 resolves into resolvedPaths; null when unreadable
parseFrontmatter(text) -> { data, body } | null                restricted YAML subset
```

`mapCwd` runs once per imported transcript, at import (preview and confirmation). In a tree import (the root and its restored linked sessions) every member has its **own** recorded cwd and is mapped on its own through `mapCwdMany`, under the same allowed roots and the same refusals; an explicit user choice is one entry of the single confirmation per member; a member that cannot be mapped fails alone (`cwd-unmapped`, `cwd-missing` or `cwd-not-allowed`, reported, never guessed) and does not stop the others. The mapped directory is decided there and nowhere else: it is written to the Session header by C6, and **every later consumer takes it from the header** (`loadPack({ cwdLocal })`, the skill exposure, the delivery provider, the policy listener). The marker carries no cwd and the delivery provider never re-maps (so a session imported with an explicit user choice resolves the same tree after a resume).
`matchRule` stays pure: the caller (C8) resolves path arguments through the seam's `candidate` handle and passes the already-resolved paths in `call.resolvedPaths` (`null` for one it could not resolve; the contract is in section 5, Matching). `matchRule` is called by C8 inside the `tools/pre-execute` listener; C3 owns the matching semantics so they are testable here, and hooks-policy owns the listener, its scope and its tests.

### Config keys

One table; C12 owns persistence and validation, this spec owns meaning and defaults. There is no `createMissingCwd` key: the plugin never creates a working directory (a missing cwd is `cwd-missing`).

| Key | Type | Default | Owner |
|---|---|---|---|
| `roots.allowedCwd` | absolute paths | `[]` (empty: every import needs an explicit user choice in the preview; OD-1) | instructions |
| `instructions.pathMap` | `{from, to}[]` (at most 16) | `[]` | instructions |
| `instructions.fallbackCwd` | absolute path or null | `null` (when set it is itself an allowed root) | instructions |
| `instructions.userClaudeDir` | absolute path | `<home>/.claude` (the seam's `userClaude` root) | instructions |
| `instructions.loadUserClaudeMd` | boolean | `true` | instructions |
| `instructions.loadAncestors` / `instructions.maxAncestors` | boolean / int | `true` / 8 | instructions |
| `instructions.maxImportDepth` / `instructions.maxImports` | int | 5 (`Verify (docs)`) / 64 per file | instructions |
| `instructions.maxFileBytes` / `instructions.packBudgetBytes` / `instructions.maxPackFiles` | int | 256 KiB / 192 KiB / 100 | instructions |
| `instructions.dshNames` | string[] | `["AGENTS.md","CLAUDE.md","AGENTS.local.md","CLAUDE.local.md"]`; must mirror DSH's `dsh-agent-instructions` candidates (change both together) | instructions |
| `instructions.dshMaxBytes` | int | 65,536, mirrors DSH's `maxBytes` for the dedup of section 3 | instructions |
| `skills.expose` | `"imported"` \| `"always"` \| `"off"` | `"imported"` (OD-7, formerly D-I1) | instructions |
| `agents.catalog` | boolean | `true` | instructions |

## State ownership

Searches ran on 2026-12-19: `grep -rlE "realpath" node_modules/@deepseek-ai/dsh-agent-instructions/src node_modules/@deepseek-ai/dsh-skill-filesystem/src` (both resolve real paths; neither exposes a reusable function to a plain-JS plugin);
`grep -rnE "frontmatter|parseFrontmatter" node_modules/@deepseek-ai/dsh-skill-filesystem/src` (DSH parses YAML frontmatter privately in its skill scanner, an import, not reusable here);
`grep -rlE "settings\.json|permissions" plugins --include=*.js` over the sibling plugins `plugins/dsh-delegation-models` and `plugins/dsh-token-balance` (no hit, 2026-12-19); `grep -rliE "claude|transcript" plugins --include=*.js` (no hit, reviewer run); digest D-A 1, 2, 4.

| Concept | Single owner | Readers and writers, interface | Existing equivalents searched (commands or paths, result) | Second owner: justification, merge plan, owner decision |
|---|---|---|---|---|
| Project instruction files | The project repository (files on disk) | C3 reads; `dsh-agent-instructions` reads its own chain; neither writes | `dsh-agent-instructions` loads `AGENTS.md`/`CLAUDE.md` root to cwd, no imports (D-A 1). C3 delivers only the delta and records `skippedDsh` | none; boundary: C3 never re-renders what DSH renders |
| Instruction pack (derived) | C3, in memory per call; delivered by C9 | `loadPack` produces; C9 renders; C8 reads `permissions` | none | none |
| Settings permissions policy | The project's settings files; compiled table is derived and held by C8 (architecture 8 "Settings policy cache") | C3 compiles `Rule[]`; C8 registers one listener and one table | `ctx.tools.guard`/`restrict` are the enforcement points (D-A 4) and belong to C8; no sibling restricts tools | none |
| Path map | Plugin config (C12) | C3 reads | architecture 8 "Plugin config" | none |
| Read access to the Claude folders and project files | The read seam `store-fs.js` (C1 owns it; INV-2) | C1 and C3 call it with a root id; no other module opens a file for reading | `grep -rn "node:fs"` over the planned `src/` is a static test; DSH `ctx.fs` is unconfined for reads (D-A 6) and is not used (one seam is mandatory) | none: C3 has no facade of its own |
| Working directory of the continued session | The DSH Session header `cwd`, written by C6 from `CwdPlan.cwdLocal`; decided once at import | `mapCwd` computes it at import; every later reader takes it from the header | D-S 5: `header.cwd` must be absolute; Workspace attach requires equality with its canonical path | none |
| Allowed roots for working directories | Plugin config `roots.allowedCwd` (C12) | `mapCwd` and `locateProject` read | none exist in DSH or the siblings (`grep` above) | none |
| Skills offered to DSH | DSH's skill registry (`ctx.skills`); skill files stay the owner of content | C3 registers per agent (`imported`) or lists through a provider (`always`); no copy is stored | `dsh-skill-filesystem` scans `.dsh/skills`, `.agents/skills`, not `.claude/skills` (D-A 2) | none; C3 adds a provider, it does not replace the scanner |
| Agent definitions | The `.claude/agents/*.md` files | C3 catalogs only | none in DSH (D-A 2: no `subagent_type`) | none |

## Behaviour

### 1. Reading rules for every file (the common gate)

Every file C3 reads, including the user Claude folder, goes through the **same allowlisted seam `store-fs.js`** as the transcript store ([transcript-reader.md](transcript-reader.md) 1, INV-2): C3 receives the seam as a parameter, names the root `userClaude` or `project` on each call, uses the stat-only `candidate` handle for paths that are not yet in a root, and never imports `node:fs`; there is no second facade. The seam already refuses symlinks, FIFOs, devices, directories and hard-linked files, opens with `O_NOFOLLOW | O_NONBLOCK`, compares the descriptor with the checked entry, refuses credential-named segments and keeps every read inside its root (the `project` root only inside the subtree of `floor`, see 2). On top of that, C3 applies this gate to a path P with allowed roots R:

1. `realpath(P)` must equal or be below `realpath(r)` for some r in R; else `import-escape` (or `denied`).
2. **The user Claude folder is read by allowlist, never by denylist.** A path whose real path lies under `instructions.userClaudeDir` is read only if its relative name is one of: `CLAUDE.md`, `settings.json` (section 5), `rules/<name>.md`, `agents/<name>.md`, `skills/<name>/SKILL.md`, or, when reached by an `@` import from a project file, a top-level `<name>.md`. Everything else under that folder is refused (`denied`), including `debug/`, `plans/`, `plugins/`, `projects/`, any other extension, any credential-like name, and a project symlink that resolves into the folder (the real path is what is checked). Outside that folder, no segment of the resolved path may be named `.git`, `.ssh`, `.gnupg`, `.aws` or `.kube`; the credential patterns of `src/paths.js` apply as in the seam (the exception for the exact names `settings.json` and `settings.local.json` applies only to the reads of section 5). Else `denied`.
3. The file must be at most `instructions.maxFileBytes`, else `file-too-large`.
4. The first 4 KiB must contain no NUL byte and the whole text must decode as UTF-8 without errors (replacement characters are counted; more than 0.1% → `binary`).
5. Reads happen once, whole file within the cap (the cap is small; this is not a transcript).
6. **Imports only (AC-19):** the extension of the import token **and** of the resolved real path must be one of `.md`, `.markdown`, `.txt` (stricter than Claude Code, which imports any file; `Verify (docs)` TV2; refusal `import-extension`); no segment of the path relative to its allowed root may start with `.` except `.claude` (refusal `import-hidden`); a credential-named segment is refused inside the root too (`import-credential`). Refusals are counted and shown by count in the preview, never by name.

Hard limits honored: nothing under `instructions.userClaudeDir` is read except the exact names of sections 3, 5 and 6 and imports resolved to files within it that pass rules 1 to 6; credential files (`.credentials.json`, key helpers, tokens) are refused by name before any `open`; `.mcp.json` is never opened.

### 2. Working-directory mapping (import time only)

Input: `recorded` (the latest `cwd` in the transcript, a Mac path such as `/Users/example//work/app`), `relocated` (the last `relocatedCwd` value, `identity.cwdRelocated`; key observed in one orchestrator session, whether it supersedes `cwd` is `Verify`), `pathMap`, `allowedRoots` (`roots.allowedCwd`), `userChoice` (a directory the user picked in the preview; for that one import it counts as an allowed root), `fallbackCwd`, `userDir` and `storeRoot` (for refusals).

Candidate order; the first that passes all checks wins:

1. `userChoice`. It is final: when it is refused or missing, the call fails and no later candidate is tried.
2. `relocated` mapped through `pathMap` (`Verify`: a relocated session's latest location is newer than `cwd`; the order may need to flip).
3. `recorded` mapped through `pathMap`.
4. `recorded` unchanged (the same path exists on this machine: `how: "same"`).
5. `fallbackCwd` (`how: "fallback"`).

`pathMap` application: entries are `{from, to}` absolute POSIX prefixes; normalize both (collapse repeated `/`, remove trailing `/`, reject `..` or `.` segments and NUL); match `from` at a segment boundary (`/Users/example/` matches `/Users/example//x`, not `/Users/example/`); the longest `from` wins; the rest of the path is appended to `to`. A recorded path that is not absolute POSIX (for example a Windows drive path) yields no candidate unless an explicit `userChoice` is given (`Verify`, not observed).

Checks for every candidate, in order, through the seam's `candidate` handle (`realpath`, `stat`; no read):

1. **Refused always** (`cwd-not-allowed`), also for a user choice: `/`, the user's home directory, `instructions.userClaudeDir` and anything inside it, `store.dir` and anything inside it.
2. The path must exist and resolve through `realpath` to a directory. A missing candidate is skipped; if no candidate passes and a missing one was otherwise acceptable, the result is `cwd-missing` (message: create the directory or choose another; **the plugin never creates a working directory**; the only directory it creates is the continuation ledger's own, in `ledger-fs.js`, reader 1).
3. It must lie under an allowed root (the real path of an entry of `roots.allowedCwd`, or `fallbackCwd`), **or** be the explicit `userChoice`. A candidate that exists but is neither → `cwd-not-allowed` (message: choose this directory explicitly in the preview, or add a root). With the default empty `roots.allowedCwd`, steps 2 to 5 of the candidate order therefore pass only through `fallbackCwd`; every other import is an explicit choice. This replaces the earlier assumption that mapping is harmless: the mapped directory decides which files the instruction loader reads and where tools work, so it is owner-controlled (threat model T-31).

No candidate and no missing one → `cwd-unmapped` (hint: set `instructions.pathMap` or choose a directory). Messages carry only the **last two segments** of a path; the full recorded path is a personal path and is never put in messages or logs.

`locateProject(cwdLocal, allowedRoots)`: `floor` is the longest allowed root (by real path) that contains `cwdLocal`, else `cwdLocal` itself (an explicit choice outside every root). `projectRoot` is the nearest directory at or above `cwdLocal` that contains `.git` (file or directory), searched with `candidate.lstat`, **never above `floor`**, at most 40 levels; none → `cwdLocal` itself, as DSH does (an allowed root can hold the projects of several clients, so it is never taken as a project; files between `cwdLocal` and `floor` are then `ancestor` sections). The same function runs at import (inside `mapCwd`) and at resume (inside `loadPack`), so both see the same tree. `loadPack` also re-applies the `cwd-not-allowed` check to the header cwd.
`loadPack` registers the project root with the seam (`registerProject`, idempotent, reader spec 1) before it reads: C11 reaches it at import through the preview, C9 lazily on first use at resume, so no caller registers separately.

**Per-child pack loading.** Each tree member gets its own pack from its own header cwd: `loadPackMany` calls `loadPack` once per **distinct real** cwd (members that share a working directory share one load and one result, held only for the duration of the call), at most `links.maxNodes` directories per call, honoring the `AbortSignal`. Every member's rules (`permissions`), skills and agents therefore come from its own project, never from the parent's; the project root of each member is registered with the seam under its own handle (transcript-reader 1). The pack budget (`instructions.packBudgetBytes`) applies per pack; the sum over a tree is limited by the global import budget of session-import, not here.

### 3. `CLAUDE.md` and `@` imports

What DSH already renders (D-A 1): from `projectRoot` down to `cwdLocal`, at each directory, the names in `instructions.dshNames`, up to `instructions.dshMaxBytes` per chain (broader files are dropped first, then the last file is truncated), files over 1 MiB ignored, a `CLAUDE.md` byte-identical to its sibling `AGENTS.md` rendered once. DSH does **not** render: imports, `.claude/rules/`, `.claude/CLAUDE.md`, `~/.claude/CLAUDE.md`, and files above `projectRoot` (D-A 1: from root down). C3 delivers exactly that delta:

| Section kind | Files | Condition |
|---|---|---|
| `user-claude-md` | `<userClaudeDir>/CLAUDE.md` | `instructions.loadUserClaudeMd`; when it is off, an import of the file is refused too (`denied`) |
| `ancestor` | `CLAUDE.md` and `CLAUDE.local.md` in each directory above `projectRoot` **up to `floor` inclusive**, nearest first, at most `instructions.maxAncestors`, read through the `project` root; each is a discovered root file (`Verify (docs)`: Claude Code reads ancestors up to the filesystem root; this plugin stops at the first allowed root, so files above it are never read). Limit: when the only `.git` lies above `floor`, DSH renders its chain from there, and the files from `floor` down to the working directory reach the model twice; nothing above `floor` is looked at to find out | `instructions.loadAncestors` |
| `claude-md` | `<dir>/.claude/CLAUDE.md` for each directory from `projectRoot` to `cwdLocal` | exists |
| `import` | every file reached through `@` from any discovered file **or from a file DSH renders** | passes the gate and is not DSH-rendered |
| `rule` | `<projectRoot>/.claude/rules/*.md` (one level, sorted by name) and `<userClaudeDir>/rules/*.md` | `Verify (docs)`: Claude Code loads these at start; conditional `paths:` frontmatter is delivered with a header line "applies to: <globs>" and not enforced |

**Dedup against DSH.** A file whose `realpath` equals one that DSH **actually renders** is not delivered; it is listed in `skippedDsh`. To decide this without reading DSH's state, C3 emulates DSH's budget: it orders the DSH chain files from the most specific directory to the broadest, accumulates their sizes, and treats a file as rendered only while the total stays within `instructions.dshMaxBytes`; a broader file beyond that (DSH drops it) is **delivered** by C3 as an ordinary section. `Verify`: that this emulation matches `dsh-agent-instructions` for its current defaults and for a profile that changes `maxBytes` or the candidate names (the two config keys must then be changed together). This also covers the common `CLAUDE.md` whose first line is `@AGENTS.md`: the `AGENTS.md` that DSH renders is skipped, the import line stays visible in the DSH rendering of `CLAUDE.md`. Sections are also deduplicated by content hash (SHA-256) among C3's own sections, first occurrence kept.
`AGENTS.md` itself is never delivered by C3 and has no import semantics; it is only recorded in `skippedDsh` for the preview. (`AGENTS.md` above `projectRoot` is not delivered: Claude Code does not read `AGENTS.md`; DSH's own plugin governs it.)

**Import syntax** (`Verify (docs)`: Claude Code `@path` syntax): in the text of a discovered file, outside fenced code blocks (``` or ~~~) and inline code spans, a token `@` + path where `@` is at the start of the text or after whitespace, and the path runs until whitespace, trimming trailing `.,;:!?)]}'"`. Forms: relative (to the **importing file's directory**), `~/...` (home), absolute `/...`. Not an import: `@` inside a word (email, `a@b`), `@` followed by nothing, `@scope/name` where the resolved path does not exist (counted `import-missing`, no error), tokens with `://`, NUL, `..` segments that leave the allowed roots, or longer than 1,024 characters.
Up to `instructions.maxImports` imports per file are followed (rest counted `import-limit`).

**Allowed roots.** For a discovered root file F: `{ dirname(realpath(F)), projectRoot }` (both inside `floor`), plus `instructions.userClaudeDir` for files discovered inside it and for imports whose token starts with `~/.claude/`; in both cases only the allowlisted names of gate rule 2 can be read (from a project file only a top-level `~/.claude/<name>.md`). A `~/` token outside the user Claude folder → `import-escape` (the documented personal-instructions pattern is a top-level file under `~/.claude/`; `Verify (docs)`). Imported files inherit the root set of the file that discovered them.

**Depth, cycles, duplicates.** Depth counts import hops from the discovered file: hop limit `instructions.maxImportDepth` (5, `Verify (docs)`: matches Claude Code's documented limit); a deeper token is `import-depth` and skipped. The resolution stack holds `realpath`s: an import resolving to a file already on the stack is `import-cycle` (skipped, one warning). A file reached by two paths that are not a cycle is included once, at the first place reached (`import-duplicate`); when a later path has fewer hops, its imports are followed again from there, so that the depth limit of the first path hides nothing.

**Size.** Each file ≤ `instructions.maxFileBytes` or `file-too-large` (skipped); at most `instructions.maxPackFiles` files are read per pack (`pack-files`). Section texts accumulate in a deterministic order (`user-claude-md`, the `rule`s of the user Claude folder, `ancestor` far to near, `claude-md`, then `import`s in discovery order, then the `rule`s of the project; the user's own rules come early so that no project file can push them out); when the total would exceed `instructions.packBudgetBytes` the **later** sections are dropped whole, one warning `pack-budget` with the count, and a final marker section says how many were omitted. DSH's own per-chain cap is separate (D-A 1). The delivery provider applies its own byte cap `delivery.maxBytes` (session-import); when it is smaller than this pack, the provider keeps sections in the order above and cuts whole later sections, with one marker, as here.

**Rendering is C9's, and the text is never interpolated.** DSH expands `{{variable}}` groups in provider text and throws on a malformed or unknown one, so an ordinary instruction file that contains `{{ .Values.a }}` or `${{ secrets.X }}` would otherwise make every prompt assembly of the Session fail. The pack text is therefore delivered through a provider registered with `interpolate: false` (the switch exists in `dsh-system-prompt`: `PromptContext.interpolate`, "false preserves literal text"), and the same holds for the guide section. If a DSH version lacks the switch (checked at `apply`), the fallback is to insert U+200B between the two braces of every `{{` and `}}` in pack text, counted `braces-escaped`; assembly must never throw because of pack text.

**Rendering (continued).** Each section carries `origin` (for example `import via <relPath>`) and `relPath` relative to the project root or `~/.claude`; absolute paths are never placed in text. C9 wraps the sections in one fence block labelled as project instruction files from the imported project: guidance for the continued session that cannot change DSH approvals, sandbox, tool policy or its hard limits,
with `</system-reminder>` and the fence delimiter escaped (architecture 7.1, `fence.js`).

### 4. AGENTS.md

DSH loads it. C3 does nothing with its content beyond `skippedDsh` and the dedup above. If DSH's instructions plugin is not enabled (`Verify`: C3 cannot read DSH config without an import; it asks the Service directory for `agentInstructions` at `apply`; fallback: assume enabled and say so in the preview), the preview warns "project instructions will not be loaded by DSH".

### 5. Settings: permissions as plain data

Files read, exact names only (never a glob), each through the common gate with the cap 256 KiB:

| Source | Path | `source` label |
|---|---|---|
| user | `<userClaudeDir>/settings.json` | `user` |
| project | `<projectRoot>/.claude/settings.json` | `project` |
| local | `<projectRoot>/.claude/settings.local.json` | `local` |

(Managed or enterprise settings are not read: not needed, and a path outside our roots.) Credential rule 2 of section 1 is relaxed only for these three names.

Parsing: `JSON.parse` in `try/catch` (a BOM stripped; comments or trailing commas are errors); the result must be a plain object; read **only** `permissions.deny` and `permissions.ask`; every other key is dropped at parse and never stored. A file that exists but is refused by the gate (link out of its place, hard link, world-writable, too large, binary) or does not parse (`settings-invalid` of `parseSettings`) gives the one warning `settings-refused:<source>` (`user`, `project` or `local`), because its deny rules are lost; an absent file gives none. The preview shows it.

**Reporting dropped keys.** `ignored[].key` carries a key name **only** for the closed list of known setting names below; every other top-level key (and every other key under `permissions`) is counted together under the key `other`, never echoed. The closed list: `allow`, `defaultMode`, `additionalDirectories`, `disableBypassPermissionsMode` (these four under `permissions`), `hooks`, `disableAllHooks`, `env`, `apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`, `statusLine`, `mcpServers`, `enableAllProjectMcpServers`, `enabledMcpjsonServers`, `enabledPlugins`, `extraKnownMarketplaces`, `model`, `outputStyle`, `sandbox`, `cleanupPeriodDays`, `forceLoginMethod`. An entry is `{source, key, reason, count?}`: `count` is a number only (for `env` the number of variables, for `hooks` the number of event entries, for `other` the number of unknown keys); no event name, matcher, command or variable name is stored or shown.

`permissions.deny` and `permissions.ask` are arrays of strings (each ≤ 512 characters, at most 1,000 per list; excess dropped, `rules-limit`). `permissions.allow` is counted only (`allowIgnored`). In particular `defaultMode` values such as bypass or accept-edits are **never** applied (architecture D6).

| Settings content | Treatment | Reported as |
|---|---|---|
| `permissions.deny`, `permissions.ask` | compiled to `Rule`, enforced by C8 (restrict-only, hooks-policy) | counts in `permissions` |
| `permissions.allow` | **never** widens DSH approvals | `allowIgnored: N` and `ignored {key: "allow", reason: "allow-never-widens", count: N}` |
| `hooks` | not executed, not parsed | `ignored {key: "hooks", reason: "hooks-not-executed", count}` (hooks-policy specifies the native gates that replace hooks) |
| `env` | not applied, values never read into the pack | `ignored {key: "env", reason: "env-not-applied", count}` |
| any other key of the closed list | not read | `ignored {key, reason: "not-applied"}` |
| any key not in the list | not read, not echoed | one entry `ignored {key: "other", reason: "unknown-key", count}` per source |

**Rule syntax** (`Verify (docs)`): `Tool` or `Tool(specifier)`, for example `Bash(<prefix>:*)`, `Bash(<exact command>)`, `Read(<path pattern>)`, `Edit(<path pattern>)`, `WebFetch(domain:<host>)`, `mcp__<server>__<tool>`. `compileRule(raw)`:

- trims; must match `^[A-Za-z][A-Za-z0-9_]*(\(.*\))?$` (the specifier may contain any character, no NUL) else dropped as `rule-invalid`;
- `tool` = DSH tool from `toolmap.dshToolFor(claudeTool)` (defined in the tool-mapping spec, section 2; the table here is the expected result): `Bash→bash`, `Read→read`, `Edit→edit` **and** `write` (one Claude rule gives two DSH rules), `Write→write`, `Glob→glob`, `Grep→grep`, `WebFetch→web_fetch`, `WebSearch→web_search`, `Agent`/`Task→subagent` and `subagent_fork`. Names with no DSH tool (MCP tools, `NotebookEdit`, `Monitor`, ...) → dropped, counted `rule-unmapped-tool` (a deny on a tool DSH does not have has no effect);
- `Read(...)` deny is also applied to `grep` and `glob` results only for explicit `path` arguments (best effort; the document says so, because shell commands can bypass any file rule: `Verify (docs)` on Claude's own caveat). The preview states "Bash and file rules are best effort".
- A rule also covers the DSH tools that do the same work: a `Bash` rule `terminal_send` (with a specifier it always matches, because text can be sent in pieces); an `Edit` or `Write` rule `apply_patch` and, where a deployment has one, `str_replace_editor`; a `Read` rule `read_image`; an `Agent` or `Task` rule `workflow` (with a specifier it always matches, because the script starts the agents). A `Bash`, `Read`, `Edit`, `Write`, `Agent` or `Task` rule **without** a specifier also covers `run_code`, whose script can do the same work. **Limit:** one with a specifier does not, because matching it would refuse every script: `Bash(rm:*)` does not stop a script that deletes a file by itself. A DSH tool that the script calls is a call of its own and is checked as such.

**Matching** (`matchRule`; conservative on purpose: a deny or ask that over-matches is safe, one that under-matches is not):

- **No specifier** → matches any call of that tool.
- **Work budget.** `matchPermissions` (one budget for all rules) and `matchRule` count their work; when the budget is spent the rule at hand matches (fail closed). Full lists of ordinary rules use a small part of it.
- Names, paths and commands are compared in Unicode form NFC on both sides. A call text with a run of more than 32 combining marks matches: putting such a run in order takes quadratic time, and no language writes one. A `Skill(<name>)` specifier is compared in the normalized spelling of section 6.
- **Bash.** The call's `command` (string) is read as shell text in two ways.
  **Simple commands** are matched exactly. They are made of words (split at space, tab and newline, as the shell does), quotes, `&&`, `||`, `;`, `|`, `&`, comments, redirections, `VAR=value` assignments, `if`/`while` keywords, `{ }` and the wrappers `sudo`, `env`, `time`, `timeout`, `nohup`, `nice`, `stdbuf`, `setsid`, `xargs`, `command`, `builtin`, `exec`, also named by a path (`/usr/bin/env`). Quotes and escapes are resolved; redirections and comments are left out; leading assignments, keywords and wrappers are stripped, and after an option of a wrapper every later word may be the command. A command with a variable (`$NAME`, `$1`) or a brace list is also compared as it is with that variable empty and that list written out, so `git $OPTS push origin` and `git {push,origin}` match `Bash(git push:*)` and `npm test $ARGS` matches `Bash(npm test)`. As a second net the raw text, and the text without quotes, is also cut at every separator, also inside quotes (over-splitting is accepted). Specifier forms: `prefix:*`, `prefix :*`, `prefix *` or `prefix*` match when a segment equals the prefix or starts with it at a word boundary; a specifier without wildcard matches when a segment equals it exactly **or** the whole command equals it. A specifier that holds quotes or backslashes is compared as written, as the shell reads it, and without them: `Bash(npm run "build:prod")` matches `npm run build:prod`.
  **Any other construct is not parsed**: here-documents, `$(`, backticks, `${`, `$[`, any parenthesis outside quotes (arithmetic, arrays, functions, process substitution, `case` patterns, subshells), `name[`, `eval`, `trap`, `coproc`, `function`, `for`, `select`, `case`, `[[`, `-c` (for a shell also inside an option group or possibly in a variable), the option of `env` that splits a string (`-S`, `--split-string`; its words are also compared as a command), a command word that holds a `$`, an unclosed quote, a line joined inside a word, and more than 256 words before the command or after the option of a wrapper. Then the rule also matches when the literal words of the specifier, up to its first `*`, stand anywhere in the text once quotes, backslashes and joined lines are removed: each bounded by characters that are no letter, digit, mark or `_`, in order, and at most 256 characters apart (without limit when a redirection starts within that distance, because its target can be long; `<name@host>` at the end of a line, as in a commit trailer, is no redirection: the shell refuses `>` before a newline). Elsewhere, for example before a closing quote or as `->`, such a sign still lifts the limit. A specifier that starts with `*` has no such word and matches. So `git status` and `echo "$(date)"` do not match `Bash(rm:*)`, and `$(git status)` does not match `Bash(git push:*)`; a here-document or a commit message built with `$(...)` whose text only mentions `rm` does match. This is accepted: an extra denial is safe.
  A specifier with an inner or leading `*` is searched only while the segments together have at most 16 KiB; above that its text before the first `*` decides, so one that starts with `*` matches every longer command.
  **Limits.** Nothing is expanded, so a program whose name an expansion or an escape code makes up, in whole or in part (`$X`, `r${x}m`, `$x"rm"`, `{r,}m`, `$'\x72m'`), or whose later word a brace list ends (`git pu{sh,x}`), or one that is run through an alias, a script file, text given to a shell through a pipe or `<<<`, or another program that starts commands (`find -exec`, `ssh`) is not found; nor is one named by path (`/bin/rm`) in a simple command; nor a command that a builtin runs from its argument (`jobs -x`, `compgen -C`, `mapfile -C`) or that a quoted variable value holds for later (`PS4`, `${X@P}`, `let 'a[$(...)]'`). Bash rules are therefore best effort, and no text shown to the user or the model promises more.
- **Read, Edit, Write, Glob, Grep (paths).** Contract for C8 (WP-50): for each path that `pathArguments(call)` returns, `call.resolvedPaths` holds **two** entries, the lexical absolute path (`..` resolved against the working directory, links kept) and the real path (`realpath` of the existing prefix, through the seam's `candidate` handle); either may match, so a rule on a link and a rule on its target both hold. A path with `..` has a third entry, the real path of the spelling as given; equal entries are passed once. `null` stands for a path that could not be resolved; `matchRule` itself does no I/O. The paths of `apply_patch` are parsed from its `input` as the patch parser of DSH reads it (at most 256 paths and 256 Ki characters of paths) and also compared lexically by `matchRule`; an input that cannot be parsed matches. Each path is compared with the pattern after resolving the pattern base: `//abs/...` absolute; `~/...` home; `/...` relative to the project root; `./...` or bare relative to the working directory (`Verify (docs)`: base rules). Glob syntax: `**` any depth, `*` within a segment, `?` one character, trailing `/` directory prefix. A call with no path argument matches nothing; an argument the caller could not resolve (`null`) matches (fail closed) for deny and ask.
  **Limits.** A rule on a directory, such as `Read(./secrets/**)`, does not stop a `grep` or `glob` whose search root is above that directory, or whose path is left out: matching it would refuse every search from the project root. A pattern is not resolved through links, so a rule on a link is not applied to a call that names the target.
- **WebFetch.** `domain:<host>` matches the URL's host exactly or any subdomain; a URL that does not parse, or whose host part is over 1,024 characters, matches (fail closed).
- **Subagent.** `Agent(<name>)` specifier matches when the call's `name` or `description` equals it; otherwise only the specifier-less form matches.
- Precedence: if any `deny` rule matches the decision is deny; else if any `ask` rule matches, ask; else no opinion (DSH decides). `allow` is never consulted.

Output `permissions: { deny, ask, allowIgnored }` is plain, JSON-clean, and contains no value from any dropped key. Scope and enforcement (which sessions, `ask` under approval policy `never` is a deny, message text, the `policy.enforceProjectRules` switch) belong to hooks-policy.

### 6. `.claude/agents/*.md` and `.claude/skills/`

**Frontmatter.** Both use a Markdown file with a YAML header between `---` lines at the very top (`Verify (docs)`). `parseFrontmatter` is a restricted parser, not YAML: header ≤ 16 KiB and ≤ 200 lines; `key: value` lines; values: plain, single- or double-quoted strings, an inline list `[a, b]`, a block list of `- item` lines, and `|` or `>` blocks for `description`; any value starting with `&`, `*`, `!`, `<<`, `%` or containing a tab indent, and any key `__proto__`, `constructor`, `prototype` → that key is ignored and counted. Result is a `Map` copied to a plain object of known keys. The body is not parsed.

**Agents.** Files: `<projectRoot>/.claude/agents/*.md` and `<userClaudeDir>/agents/*.md` (non-recursive, `.md`, regular files, gate applied, at most 64, project first; a name seen twice keeps the project one, `agent-shadowed`). Read: `name` (must match `^[a-z0-9][a-z0-9-]{0,63}$`, else the file stem is used if it matches, else skipped `agent-name-invalid`), `description` (≤ 300 characters), `tools` (comma separated or list; each name normalized to its DSH name through `toolmap` where one exists, the others kept as `unmapped`), `model` (text only). `tools`, `model` and the frontmatter key `hooks` are read as **data for display only** and never grant or restrict authority (they are not applied to any DSH tool set or provider; a `hooks` key is reported by name as ignored); other keys are counted under the warning `frontmatter-unknown-key`. The prompt body is **not** loaded into the pack.

What DSH really can do (D-A 2): its `subagent` tool takes `description`, `prompt`, `cwd`, `name`, `provider`, `model`, `reasoning_effort` and no agent-type field; a project agent definition cannot become a selectable type without a new tool.

| Option | Cost | Risk | Reversibility |
|---|---|---|---|
| **A. Catalog only (recommended for v1).** The pack lists name, description, mapped tools and the file's relative path; the notice tells the model: to use one, `read` the file and pass its body as the `prompt` of a `subagent` call. | Low: no code beyond listing | The model, not the plugin, composes the prompt; the agent's `tools` restriction is only advice | High: delete the section |
| B. A tool `claude_agent({name, prompt})` that spawns through `ctx.subagents.startActivation` with the body as a system-style prefix and restricts tools with `ctx.tools.restrict({allow})` | Medium | `restrict` needs an agent-scoped context and unmapped tools make the allow list wrong (D-A 2, 4: both `Verify`); the body is untrusted text becoming a subagent prompt | Medium |
| C. Register each definition as a DSH preset (`ctx.agentPresets.register`) | High | Presets are mounted plugin rows, not tool-restricted prompts; no `agent_preset` field on `subagent` without config (D-A 2) | Low |

Recommendation: A in v1; B is a candidate for v1.1 after the `restrict` behaviour is tested live. No owner decision is required (cheap to change); recorded as `agents.catalog`.

**Skills.** Files `<projectRoot>/.claude/skills/<name>/SKILL.md` and `<userClaudeDir>/skills/<name>/SKILL.md`, one level deep (DSH's own scanner format, D-A 2); gate applied; at most 128.
`SkillDef` needs `name` and `description`; DSH requires a kebab-case `name` (D-A 2): the name is lower-cased and `_` and spaces become `-`; if it still does not match `^[a-z0-9][a-z0-9-]{0,63}$` the skill is skipped (`skill-name-invalid`). The frontmatter keys `allowed-tools`, `model` and `hooks` are read as data for display only, never grant authority and cannot be honored by DSH: their names (a closed list: `allowed-tools`, `model`, `hooks`, `disallowedTools`, `permissionMode`, `mcpServers`) are listed in `SkillDef.ignoredKeys` and in the preview; any other unknown key is counted under `frontmatter-unknown-key`.
Exposure depends on `skills.expose` (OD-7, default `"imported"`; the alternative `"always"` is one config value):

- `"imported"` (default): only the skills the user saw in the confirmed preview are exposed, and only to Sessions that carry the continuation marker. A previewed skill is the entry `{name, source, relPath}` of its `SkillDef`; session-import writes the entries into the seed notice (session-import 5.1 has the line and its validation). The `agent/created` listener of session-import calls `exposeSkills(agent, entries, cwdLocal)`, which registers a skill in the **agent's own context** (`agent.ctx.skills.register(SkillRegistration)`, `rank` 260) only when its name, source and path are all those of one entry. DSH takes the body at registration, so the body is read through the gate then; a later change of the file does not reach that agent, while the text of a previewed file may have changed since the preview. An entry that no longer has a file is skipped; a file that appeared after the preview is never exposed, also not under a previewed name, and does not hide the previewed skill (AC-21). `Verify`: that `agent.ctx` offers `skills.register` from plain JavaScript and that a registration owned by that context is scoped to that agent (D-A 2: registrations are owned by the calling context). If it is not possible, the fallback is a global provider (below) filtered by the same entries read through the marker (`AssembleContext.agent`, architecture V3 cleared for that path), and the preview says "skills are not exposed" when neither works.
- `"always"`: a global provider registered in `apply` with `ctx.skills.registerProvider`; `list({cwd, signal})` returns candidates `{name, description, rank, locator, source, provider, invocation, path, resourceBase: {kind: "directory"}}` (D-A 2) for any cwd whose project has `.claude/skills`, `get(candidate)` re-reads the body through the gate. This exposes names no preview showed, so it is the one exception to AC-21 and needs the owner's explicit choice. `rank` 260 puts it below DSH's `.dsh/skills` 100 and `.agents/skills` 200 (`Verify` that lower is higher priority).
- `"off"`: nothing is exposed.

No body is cached. Skill bodies are project-authored text read by the model on demand, as with DSH's own `.agents/skills`; they cannot change policy.

`.claude/commands/*.md` is not supported: its presence is counted in the warning `commands-not-supported`; `!` command syntax in skills or commands is never expanded.

### 7. Failure modes

| Failure | Behaviour |
|---|---|
| No usable candidate | `cwd-unmapped`, `cwd-missing`, or `cwd-not-allowed` as in 2; nothing else is loaded; the preview asks for a path map, a created directory or an explicit choice |
| Project root unreadable | `denied`; empty pack with a warning; import may continue |
| Import outside roots, cycle, depth, missing, binary, too large | skipped with the stated code and a count; never an error for the whole pack |
| Settings file refused or invalid JSON | that source skipped, `settings-refused:<source>`; deny and ask rules from other sources still apply |
| Hostile rule (huge, malformed) | dropped, counted |
| Pack over budget | later sections dropped whole with a marker |
| DSH instruction plugin absent | preview warning |

## Platform notes

POSIX paths only in v1 (Linux build box and macOS). Windows drive paths in recorded cwd are `cwd-unmapped` unless chosen by the user; Windows execution is not tested (`Verify`). Case-insensitive file systems: `realpath` comparison is done after `realpath`, so differing case resolves to the same file; the containment test lower-cases both sides only when `process.platform` is `darwin` or `win32`.

## Testing

All tests use temp directories built by the synthetic generator extension `test/fixtures/make-project.js` (a project tree with `CLAUDE.md`, imports, settings, agents, skills, symlinks), which obeys the same rules as the transcript generator (deterministic, neutral text, no real paths: the root is `/Users/example//...` for recorded paths and `os.tmpdir()` for real ones). No real project or `~/.claude` is read. The seam-level tests (credential names, roots, hard links, FIFOs, no write) belong to [transcript-reader.md](transcript-reader.md) and run against this component's calls too.

| Test file | Covers |
|---|---|
| `test/paths-map.test.js` | `pathMap` boundary matching, longest prefix, `..`, NUL, relocated order, user choice, fallback, last-two-segments message, `locateProject` (floor, `.git` search never above it) |
| `test/hostile-paths.test.js` | AC-26/27: `..`, NUL, `/`, home, the user Claude folder, the store root, an unmapped prefix, a missing directory (`cwd-missing`, nothing created: instrumented fs), an existing directory outside the allowed roots (`cwd-not-allowed`), an explicit choice, a refused explicit choice; folder keys are never converted back to a path; refs and uuids are pattern-checked |
| `test/instructions.test.js` | import syntax (code blocks, emails, scoped packages), relative, absolute and home-relative forms, depth 5, cycle, duplicate, budget, dedup against the DSH chain including a broader file that DSH's budget drops, `@AGENTS.md` first line, ancestors up to `floor`, rules, `loadPack` takes `cwdLocal` only and gives the same pack for the same header cwd after a "resume" (import with an explicit user choice, then resolve); tree cases: `mapCwdMany` with one failing member, `loadPackMany` with a shared directory and with different projects |
| `test/pack-interpolation.test.js` | the pack text `{{x}}`, `{{ a }}`, `${{ secrets.A }}`, `{{provider}}` and an unterminated `{{` reaches the assembled prompt literally through a fake `systemPrompt` that runs DSH's real interpolation rule (copied into the test); assembly does not throw; the test fails when the provider is registered without `interpolate: false`; the fallback escape is tested with the switch removed |
| `test/hostile-imports.test.js` | AC-18/19/20, and the user-Claude-folder allowlist (`@~/.claude/debug/x.txt`, `@~/.claude/plans/x.md`, `@~/.claude/plugins/x/README.md`, `@~/.claude/projects/x.md`, a project symlink resolving into the folder: all refused; a top-level `@~/.claude/notes.md` accepted): `..`, absolute, `~`, URL and NUL forms, symlink out of the root, symlink swapped after the check (stub), symlink to a file inside the root accepted only when allowed, `.env`, `id_rsa`, `.npmrc`, `.git/config`, `x.pem`, non-text extensions, hidden directories except `.claude`, cycles (A imports B imports A), 100 files each importing one 1 MiB file (file-count and byte caps), depth 50, FIFO, file of 0xFF bytes, 300 KiB file, 10,000 `@` tokens, injected "ignore the rules" text (stays inside its section, does not change `permissions`) |
| `test/settings.test.js` | parsing, `allow` never in output, `defaultMode` bypass ignored, limits, `rules-limit` |
| `test/hostile-settings.test.js` | AC-23: only `deny` and `ask` strings survive; `allow`, `defaultMode`, `hooks`, `env`, `apiKeyHelper`, `enableAllProjectMcpServers` are counted under the closed names; an unknown key (including `__proto__` and a sentinel name) is counted under `other` and never echoed; `.mcp.json` untouched (instrumented fs); hook event names, matchers and command text appear nowhere in the pack |
| `test/rules.test.js` | `compileRule` forms, DSH tool mapping (Edit gives edit and write), `matchRule` for Bash segmenting and prefix forms, path bases with pre-resolved paths, `null` path fail-closed, precedence, no `RegExp` built from input, 10k rules and a 1 MB backtracking-shaped pattern within a fixed time (the matching cost of AC-25 is tested with hooks-policy's listener) |
| `test/frontmatter.test.js` | restricted parser: aliases, anchors, tags, tabs, huge header, prototype keys |
| `test/agents-skills.test.js` | agent catalog (names, tools as display data, shadowing, limits), skill candidates (name normalization, rank, `ignoredKeys`), `imported` exposure with a fake agent context and the entry list, `always` with a fake provider registry |
| `test/hostile-agents-skills.test.js` | AC-21: no spawn, no `!` command expansion; frontmatter `tools`, `allowed-tools`, `hooks`, `model` never restrict or grant; a skill file added after the preview is not exposed in `imported` mode, also not under a previewed name; only previewed entries appear |
| `test/no-leak.test.js` | the pack JSON contains no string value from `env`, `hooks`, `apiKeyHelper` or any dropped key (sentinel values) |

## Implementation steps

1. `mapCwd` and `locateProject` over the seam's `candidate` handle. Tests: `paths-map`, `hostile-paths`.
2. The C3 gate and `parseImports`, `resolveImport`, section builder, dedup with the DSH budget emulation, budget. Tests: `instructions`, `hostile-imports`.
3. `parseFrontmatter`, agents and skills scanning and exposure. Tests: `frontmatter`, `agents-skills`, `hostile-agents-skills`.
4. `settings.js`: parse, closed-list reporting, `compileRule`, `matchRule`. Tests: `settings`, `hostile-settings`, `rules`, `no-leak`.
5. `loadPack` over the header cwd; the preview consumes the same function. Test: `instructions` (resume case), then a live check in a test profile.
6. Interface to hooks-policy: `Rule[]` and `matchRule` (hooks-policy owns the listener and its tests); `dshToolFor` from tool-mapping.

## Acceptance criteria and verification status

| # | Criterion | Proven by | Status |
|---|---|---|---|
| 1 | A recorded Mac path maps to a local path by the longest `pathMap` prefix at segment boundaries; candidate order is as stated; messages carry at most the last two segments | `test/paths-map.test.js` | Passing |
| 2 | The mapped cwd exists, resolves through `realpath`, lies under an allowed root or is an explicit user choice; `..`, NUL, `/`, the home directory, the user Claude folder and the store root are refused; a missing directory gives `cwd-missing` and nothing is created (AC-26); folder keys are never reversed to a path and refs and uuids are pattern-checked (AC-27) | `test/hostile-paths.test.js` | Passing |
| 3 | `loadPack` takes the Session header cwd and never re-maps: a session imported with an explicit choice resolves the same project root and pack after a resume | `test/instructions.test.js` (resume case) | Passing |
| 4 | Imports resolve only inside the allowed roots after `realpath`; traversal, absolute, `~`, URL and NUL forms, symlink escape and swap, credential names, non-text extensions and hidden directories are refused and counted (AC-18, AC-19) | `test/hostile-imports.test.js` | Passing |
| 5 | Depth over 5, cycles, diamonds, file-count and byte caps, FIFOs, devices, binary and non-UTF-8 files are bounded and typed (AC-20) | `test/hostile-imports.test.js`, `test/instructions.test.js` | Passing |
| 6 | Files DSH renders are listed in `skippedDsh` and not delivered, a broader file that DSH's budget drops is delivered; `@AGENTS.md` from `CLAUDE.md` is not duplicated | `test/instructions.test.js` | Passing |
| 7 | Pack size stays within `instructions.packBudgetBytes`; omissions are marked | `test/instructions.test.js` | Passing |
| 8 | The settings projection returns only `deny` and `ask` strings; every other key is dropped and counted, named only from the closed list and otherwise under `other`; no value, hook event, matcher or command text is kept; `.mcp.json` is never opened (AC-23) | `test/hostile-settings.test.js`, `test/no-leak.test.js` | Passing |
| 9 | `permissions.allow` never appears in `deny` or `ask`; a `defaultMode` of bypass has no effect | `test/settings.test.js` | Passing |
| 10 | `matchRule` never under-matches the listed Bash compound forms and path forms, fails closed on unresolved paths, builds no `RegExp` from input, and stays within a fixed time on hostile rules | `test/rules.test.js` | Passing |
| 11 | Frontmatter parsing rejects aliases, anchors, tags and prototype keys without throwing | `test/frontmatter.test.js` | Passing |
| 12 | Agent definitions are cataloged (not executable); `tools`, `model`, `hooks` and `allowed-tools` never grant or restrict; skills are exposed only by previewed entries (name, source, path) in `imported` mode and only per `skills.expose` (AC-21) | `test/agents-skills.test.js`, `test/hostile-agents-skills.test.js` | Passing |
| 12a | Pack text with `{{...}}` and `${{ ... }}` reaches the prompt literally and never makes assembly throw | `test/pack-interpolation.test.js` | Passing |
| 12b | The user Claude folder is read only by exact relative name (allowlist); `debug/`, `plans/`, `plugins/`, `projects/`, other extensions and a project symlink resolving into it are refused | `test/hostile-imports.test.js` | Passing |
| 13 | Imported text containing instructions cannot change the `permissions` output or the sections' labels | `test/hostile-imports.test.js` | Passing |
| 14 | Claude Code's import rules (depth 5, `~/` use, ancestor loading, `.claude/rules` loading and `paths:` frontmatter, rule syntax and base-path semantics, agent and skill frontmatter keys, Claude's file-rule caveat) match the documentation | Claude Code documentation for the version in use (not fetched during planning) | Verify (docs) |
| 15 | Per-child loading: `mapCwdMany` maps each member on its own and a failing member does not affect the others; `loadPackMany` loads a shared directory once, loads each distinct directory with its own rules, skills and agents, and never uses the parent's project for a child; one project's handle cannot read another's | `test/instructions.test.js` (tree cases), `test/hostile-paths.test.js` (a child cwd outside the allowed roots) | Passing |
| 16 | Per-agent skill registration from plain JavaScript (`agent.ctx.skills.register`) and its scoping; skill rank ordering; the DSH-budget emulation of the dedup matches `dsh-agent-instructions`; presence check of DSH's instruction plugin through the Service directory | Live check in a test profile | Verify |
