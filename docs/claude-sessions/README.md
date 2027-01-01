# Claude Sessions: documentation index

Status: Approved (revision 5). Plugin: `@fesmazz/dsh-claude-sessions` (`plugins/dsh-claude-sessions/`). It imports a Claude Code session from its
on-disk transcript as a stored DeepSeek Harness Session, restores its linked sessions as DSH teammates, and lets DSH continue the work. It never runs
`claude`, never reads Claude credentials, never writes into the Claude store (it keeps a small continuation ledger of its own elsewhere), and treats all
transcript text as data.

Start with the [architecture overview](architecture.md). It holds the shared contract (the normalized session model, section 6) that every
specification depends on, so a specification that needs to change the model changes the architecture first.

Citation tags in these documents: **VF** is the record of facts observed on real transcripts (aggregates only, no content); **D-S** and **D-A**
are digests of the installed DSH sources (sessions; agents, tools and UI). `Verify` marks a fact that is not yet confirmed from a primary source.

## Documents

Paths are relative to `docs/claude-sessions/`. Status values: Draft, Reviewed, Approved, Implemented. "Owner packet" names the planning packet
that produces or amends the document. Review state: the specification has had two independent reviews, and an independent security pass on the specification has been done; their findings are applied. Every owner question in architecture.md section 14 is decided, and the owner approved the specification set on 2026-12-20.

| Document | Purpose | Owner packet | Status |
|---|---|---|---|
| [../claude-sessions.md](../claude-sessions.md) | User guide: install, first import, linked sessions, configuration, limits, troubleshooting, removal | WP-45 | Implemented |
| [architecture.md](architecture.md) | Context, options, chosen design, normalized model (schema 1.1), state ownership (including the continuation ledger), failure modes, validation plan, decision records DR-01 to DR-14, owner decisions Q1 to Q6 and OD-1 to OD-8 (decided), register of every `Verify` marker | P1 | Approved, revision 5 |
| [specs/transcript-format.md](specs/transcript-format.md) | What the plugin accepts from Claude Code transcripts (line types, keys, blocks, tree, compaction, sidecars, drift, unknown-type policy) | P2a | Approved |
| [specs/transcript-reader.md](specs/transcript-reader.md) | Streaming reader, store discovery and folder mapping, session listing by head and tail probe, size and time bounds | P2a | Approved |
| [specs/context-reconstruction.md](specs/context-reconstruction.md) | Active-chain rule, keep and drop rules, budget, title and mode, interrupted tail, golden tests and the synthetic fixture generator | P2a | Approved |
| [specs/instructions-and-settings.md](specs/instructions-and-settings.md) | Working-directory mapping, `CLAUDE.md` with `@` imports, settings permissions as plain data, agents and skills exposure | P2a | Approved |
| [specs/tool-mapping.md](specs/tool-mapping.md) | Every Claude tool seen mapped to a DSH tool or a disposition; argument drift; result shapes; history-only rule | P2b | Approved |
| [specs/session-import.md](specs/session-import.md) | Normalized model to DSH Session, ids and marker, validation, durable preamble, multi-import admission, the continuation ledger (4.6), errors, tests | P2b | Approved |
| [specs/linked-sessions.md](specs/linked-sessions.md) | Rebuild linked sessions from transcripts, preview the tree, restore children as DSH teammates, map desktop operations (v1, owner decision Q1) | P2b | Approved |
| [specs/hooks-policy.md](specs/hooks-policy.md) | Hook kinds mapped to DSH events; manual fallback text; restrict-only project rules; three opt-in blocking gates (v1, owner decision Q3) | P2b | Approved |
| [specs/ui.md](specs/ui.md) | Tools and slash command, preview and confirm flow, config fields and defaults, access, copy, verification plan | P2b | Approved |
| [threat-model.md](threat-model.md) | Trust boundaries, threats, mitigations mapped to tests, invariants, per-release checklist, residual risks | P2c | Approved |
| [decisions.md](decisions.md) | Decision records DR-01 to DR-14, adopted from architecture.md section 13 | P1 (drafted), maintainer (adopts) | Approved |
| [plan.md](plan.md) | Implementation plan in waves, work packages, dependency chart, milestones (contracts first, as in architecture.md section 12) | Implementation planner | Approved |
| [retrospectives/](retrospectives/wave-1.md) | What each wave taught: [W1](retrospectives/wave-1.md), [W2](retrospectives/wave-2.md), [W3](retrospectives/wave-3.md), [W4](retrospectives/wave-4.md), [W5](retrospectives/wave-5.md), [W6](retrospectives/wave-6.md) | Orchestrator | Implemented, one for each finished wave |
| [diagrams/src/](diagrams/src/) | PlantUML sources and SVG renders (light and dark) listed below | P1 and the owning spec of each diagram | Approved with the documents that show them |

Diagrams (each has a `.puml` source in `diagrams/src/` and a light and a dark SVG in `diagrams/svg/`):

| Diagram | Kind | Shown in |
|---|---|---|
| [claude-sessions-components](diagrams/src/claude-sessions-components.puml) | Component: layers and components | architecture.md 4.1 |
| [claude-sessions-dsh-services](diagrams/src/claude-sessions-dsh-services.puml) | Component: DSH services each component uses | architecture.md 4.1 |
| [claude-sessions-import-sequence](diagrams/src/claude-sessions-import-sequence.puml) | Sequence: import a session tree, then restore its children in a separate later call (graph, one confirmation, root, ledger) | architecture.md 4.2 |
| [claude-sessions-import-states](diagrams/src/claude-sessions-import-states.puml) | State machine: one import attempt | specs/session-import.md |
| [claude-sessions-toolmap-decision](diagrams/src/claude-sessions-toolmap-decision.puml) | Activity: disposition of one tool call | specs/tool-mapping.md |
| [claude-sessions-hooks-mapping](diagrams/src/claude-sessions-hooks-mapping.puml) | Component: hook kinds to DSH events | specs/hooks-policy.md |
| [claude-sessions-trust-boundaries](diagrams/src/claude-sessions-trust-boundaries.puml) | Deployment: trust boundaries TB1 to TB9 | threat-model.md |
| [claude-sessions-waves](diagrams/src/claude-sessions-waves.puml) | Package: work packages, waves 1 to 3 | plan.md |
| [claude-sessions-waves-surface](diagrams/src/claude-sessions-waves-surface.puml) | Package: work packages, waves 4 to 6 | plan.md |

Each source includes the shared `_style.iuml` and `_tokens.iuml` in `diagrams/src/`.

## Documents of the full set that are skipped, and why

| Document | Decision |
|---|---|
| Separate specification per external standard or file format | Not skipped: the Claude transcript format is `specs/transcript-format.md`. No other external standard is implemented. The DSH Session format is not ours; `specs/session-import.md` cites it. |
| Separate cross-repository interface contracts | Skipped: the only cross-boundary contracts are the unversioned Claude format (tolerance policy in the format spec) and DSH services reached through `ctx` (checked at `apply`; architecture.md 4.3). The internal model contract is in architecture.md 6, not a second document. |
| A spec per component for C9 (instruction delivery), C12 (config) and C7 (marker and ids) | Folded into `specs/session-import.md`, `specs/instructions-and-settings.md` and `specs/ui.md`: each is a few functions sharing one owner spec and acceptance tests. |
| Diagram explainer pages | Skipped for now: the diagrams are shown in the documents that own them; explainer pages for the public diagrams are not written yet. |
| Per-release security checklist as its own file | Skipped: it lives in the threat model. |

## Reading order for an implementer

1. architecture.md sections 1 to 6 and 8.
2. `specs/transcript-format.md`, then `transcript-reader.md`, `context-reconstruction.md` (they produce the model).
3. `specs/tool-mapping.md`, `instructions-and-settings.md`, `session-import.md` (they consume it).
4. `threat-model.md` before any code that reads a file or writes a Session.
5. `specs/ui.md`, then the wave plan.

## Owner decisions

Listed once here and once with effects and costs in architecture.md section 14.

| Id | Subject | Status and default |
|---|---|---|
| Q1 | v1 scope | Decided 2026-12-19: the orchestrator session and its linked sessions |
| Q2 | Write-back to the transcript | Decided 2026-12-19: never write into the Claude store; a continuation ledger outside it |
| Q3 | Hook emulation | Decided 2026-12-19: three opt-in blocking gates and restrict-only project rules in v1 |
| Q4 | Desktop registry | Decided 2026-12-19: transcripts only |
| Q5 | Tools without an equivalent | Decided 2026-12-19: disable and explain |
| Q6 | Independent security pass | Decided: the specification pass ran inside DSH at the highest available effort; package-level passes run inside DSH on the premium tier (owner, 2026-12-20), one per package or group as scheduled in plan.md section 9 |
| OD-1 | Allowed roots for the mapped working directory | Decided 2026-12-19 (recommended default): empty, explicit user choice per import |
| OD-2 | Secret masking at import | Decided 2026-12-19 (recommended default): `mask` |
| OD-3 | Images and reasoning blocks | Decided 2026-12-19 (recommended default): both off |
| OD-4 | OS-level read-only mount of the store | Decided 2026-12-19 (recommended default): document only |
| OD-5 | Prompt excerpt in the preview | Decided 2026-12-19 (recommended default): none (counts and title) |
| OD-6 | Read tool-result sidecar files | Decided 2026-12-19 (recommended default): off |
| OD-7 | Expose Claude skills (`skills.expose`) | Decided 2026-12-19 (recommended default): `imported` |
| OD-8 | Treat lines without `turnOrigin` and `origin` as prompts | Decided 2026-12-19 (recommended default): off |
