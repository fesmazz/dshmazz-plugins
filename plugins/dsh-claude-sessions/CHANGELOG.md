# Changelog

All notable changes to `@fesmazz/dsh-claude-sessions`.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Wave W1 scaffold: an installable bundle that resolves and activates without registering anything, plus the docs-lint, hygiene and static scanners and their negative controls.
- Model contract (`model.js`, `validateModel`), the labelled fence (`fence.js`), `Result` helpers and the code registry (`codes.js`) with the frozen 1.1 model fixture.
- Transcript line types, user classification, path and text rules (`format.js`, `paths.js`, `text.js`).
- The synthetic transcript generator (all 29 line types, scenarios G01–G27 and linked sets L01–L06, deterministic and streamable).
- DSH service fakes and frozen model fixtures.
- Configuration normalization (`config.js`): `normalizeConfig` and `CONFIG_KEYS` for the union table of `ui.md` section 5, with defaults, validation, removed-key and ledger-path confinement warnings, and the `check-config-table.js` gate that keeps code, fixture and table in step.
- Secret-shape redaction (`redact.js`) and image checks (`image-check.js`).
- Wave W1 traceability: a requirement-to-test gate that checks every test file named in the threat model's AC/INV rows sits in exactly one spec acceptance table, with a `--files` mode for later waves.
- Rooted read seam (`store-fs.js`): the single `node:fs` import under `src/`, read-only and rooted with `store`, `userClaude`, project and `candidate` handles, symlink/FIFO/device/hard-link and world-writable refusal.
- Active chain selection (`context.js`): `selectChain` over a scanned node table, with the V1 inferred splice order, cycle and step guards.
- Store listing and streaming reader (`store.js`, `reader.js`): head/tail-probe listing, `resolve` (`ambiguous-id`), `stat`, gated sidecar reads, a bounded streaming scan into a node table with resume, `readLine`, `probeHeads` (LS-V8 head fingerprint) and the bounded `relatedIndex` reverse index.
- Normalizer core (`normalize.js`): `buildModel` classifies, merges split assistant lines by `message.id`, pairs tool calls with repair, keeps fenced `user-unclassified` notices, drops and counts the rest, and produces a validated `NormalizedSession`; the golden harness pins scenarios G01–G11, G15–G17, G22–G24, G26 and G27.
- Budget, identity and disclosure wiring (`normalize.js`): the size budget with per-block caps, whole-turn drops and truncation notes; title order, `agentName`, `identity.mode` and cwd identity; gated tool-result sidecar pointers; image rules through `image-check.js`; reasoning dropped by default; and `redact.js` applied on every text path; goldens G12–G14, G18–G21 and G25.
- Manual hook fallback text (`hooks.js`): `hookFallbackText` tells a continued session which checks to do by hand, because hooks of the original project never run here.
- Tool map (`toolmap.js`, `toolmap-table.js`): every Claude Code tool name gets a disposition; a recorded call becomes a DSH call with valid, capped arguments or a fenced note, and is never executed.
- Tool results and notices (`result-parts.js`, `mapResult`, `unavailable`, `toolNotes`): every result part becomes a text or image block, results of tools without an equivalent become fenced notes, and the model gets the list of missing and renamed tools; plus the DSH schema check (fixture from the published source, live capture pending) and the `tool-key-census.js` script.
- Result conversion in the normalizer (`normalize.js`): tool results go through `result-parts.js`, so references, documents and unknown parts are no longer lost, and a cut result records its size and ends with a truncation note.
- Working-directory mapping and project instructions (`instructions.js`): `mapCwd` under the allowed roots, `locateProject`, the reading gate over the seam, and `loadSections` with `@` imports, the delta to what DSH renders and the pack budget.
- The read seam lists the fixed `rules`, `agents` and `skills` folders by name and opens a top-level `~/.claude/<name>.md` when an instruction file imports it; everything else stays refused.
- Project permission rules (`settings.js`): `permissions.deny` and `permissions.ask` of the three Claude settings files become restrict-only rules with a conservative matcher; every other setting is dropped and reported by a closed name or a count.
- Agents, skills and the instruction pack (`agents-skills.js`, `loadPack`, `loadPackMany`): a restricted frontmatter parser, the agent catalog, the skill list, exposure of the previewed skills to one agent (or a provider in the mode `always`), and one pack per project directory; a rule file with `paths:` says what it applies to.
- Linked-session graph (`links.js`): `buildGraph` resolves `local_<id>` links from injected evidence only and reports ambiguous and unresolved ones, `linkReport` renders the report, and `peerMessageText` quotes messages from linked sessions; the graph acts on nothing.
- Session ids, the continuation marker and the seed check (`continuation.js`, `seed.js`): an import gets an id derived from the transcript id, the marker, skill and linked-session lines are read back strictly and only from the plugin's own notice, and `validateSeed` refuses any seed with other event types, unanswered calls or a message that poses as the user.
- The Session seed and its notice (`seed.js`, `notice-template.js`): `toSeed` turns a normalized session into an ordinary, closed DSH conversation with answered tool calls, recalled prompts, fenced summary and notices and a pinned title; the first message states where the history comes from, what is not available here and which linked sessions and skills were confirmed.
- The import (`import.js`): `importSession` validates the converted session twice before it writes a DSH Session, never overwrites one, answers for a transcript that was already imported, takes a new id only on request, and gives every failure a code that names a Session left behind.
- Continuation ledger (`ledger.js`, `ledger-fs.js`, `createLedger` in `continuation.js`): one private file in the DSH data directory lists which DSH Sessions continue which transcripts, with ids, counts and times only; it is never placed in a Claude folder or a repository, a damaged file is set aside, every claim is checked against the Session, and the list can be rebuilt from the Session markers.
- Review fixes in the link graph, tool map and key census: an incomplete transcript search never resolves a link on its own, hints and notes name only tools that are available, omitted result parts are counted, and the census hides keys that look like ids and the names of MCP servers.
- Review fixes in the instruction, settings and skill loaders: rule matching has a work budget and reads more shell forms and DSH tools, a project without `.git` is its own directory, refused settings files are reported by source, a skill is exposed only when name, source and path match the preview, and the user's rules come before project text in the pack.
- The seed notice carries each previewed skill as name, source and path, so a file added later under a previewed name is not exposed, and it says that project rules are best effort for shell commands and file paths.
- Instruction delivery (`deliver.js`): a continued Session, and no other, gets the project instructions that DSH does not load itself, on every prompt and after a resume, as quoted text that is never interpolated and has a size limit; its previewed skills are offered to its own agent; subagents are governed by the Session they come from; and a marker or pack that cannot be read gives a warning in the prompt, never a failed or delayed agent.
- Shell rules (`settings.js`) are matched exactly only for simple commands; any other shell construct matches when the text holds the words of the rule. The limit of 128 skills no longer hides a previewed skill.
- Review fixes in the continuation ledger: a ledger that is replaced or cannot be read for a moment is read again and never set aside or called corrupt, forged entries cannot push out or hide true ones, a rebuild cut by its time limit keeps the entries it did not reach, a data directory that a group can write to is refused, and temporary files left by a crash are removed after a day.
