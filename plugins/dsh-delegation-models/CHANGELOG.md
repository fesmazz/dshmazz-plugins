# Changelog — @fesmazz/dsh-delegation-models

## [0.4.0] - Unreleased

### Security
- The routes of the plugin ask for the login of DSH and refuse requests from other
  sites on every supported version, for reads and for changes. Before DSH 0.3 they
  answered without a login. They are below `/api/dsh-delegation-models` now; the old
  addresses are gone.

### Added
- `delegate_model` takes a `name` for the subagent and returns it, for `send_message`.
- The rate card can have a second price for peak hours, as the bundled one has.
- Auto-configure takes the path of a file, so that "re-apply when the source changes"
  works in the browser too.
- The guide has an example of a visual check: a profile with a model that takes pictures.
- The monitor counts the calls without a price, and is there before any profile is.

### Changed
- The bundled rates are the list prices of DeepSeek, for the signed-in account and for
  the API key. The ones before were not. A card that you changed stays; an unchanged
  copy of the old one is replaced.
- The profile and the rows of a session survive a restart of DSH, for the 200 sessions
  that changed last. "Reset to global" clears the profile too.
- The routes on offer are those that DSH can call.

### Fixed
- `delegate_model` works on DSH 0.2.2 and later. It failed there on every call.
- Profiles, rates and the source are stored when DSH runs as `dsh web`. They were lost
  there with every restart.
- On DSH 0.3 and later the agent is told how it can route teammates, and the balance
  of Token & Balance is there again.
- The monitor counts subagents that have ended, prices each call with its own model and
  time, and leaves out what a fork copied from its parent.
- A session whose profile is gone from the rows uses the default again. Its delegations
  failed.
- A state file that cannot be read is kept as `state.json.unreadable` when the next
  change writes a new one.
- The balance in the monitor has its own currency and not that of the rates.
- The prompt names the routes of the session and not those that it overrides.
- Saving the rows keeps the list of allowed models. A new source keeps the time of the
  last apply, and a default row that is gone is no default any more.
- The main buttons can be read in the light theme.

## [0.3.2] - 2026-11-08

### Fixed
- V1.1.1: auto-configure parsing accepts JSON arrays, fenced replies, reasoning
  tags and prose-wrapped values; a non-JSON first reply gets one repair turn, a
  larger token budget, and a diagnostic snippet in the error.
- V1.1.1: the session panel is reachable from a running session through a
  composer dock chip and now acts as a live monitor — Team and Subagent rows with
  status, token and cost totals, plus enforcement (team mode, session profile,
  recent delegation routes).

### Changed
- Added `GET /monitor` (agents, usage and enforcement for one session) and a
  recorded delegation log; the client injects the conversation UI for the dock.

## [0.3.1] - 2026-11-08

### Changed
- Merged `main` (token-balance 1.2.0 and the `@fesmazz` scope rename) and renamed
  every delegation reference to `@fesmazz/dsh-delegation-models`, including the
  client module id and the sidebar tab type; no behaviour change. The 0.1.1 entry
  below records the package rename that `main` shipped.

## [0.1.1] - 2026-11-08

### Changed
- Renamed the package scope from `@mazz` to `@fesmazz` (the owner's handle;
  `@mazz` belongs to someone else). No behaviour change.

## [0.3.0] - 2026-11-08

### Changed
- V1.2 teammate routing is complete behind feature detection: teammate rows are
  published with a capability-aware prompt and a status line in both UI surfaces,
  and the four modes (`patched`, `native`, `unpatched`, `unsupported`) are covered
  by unit tests.
- Documentation rewritten for the V1.1 surfaces, routes, auto-configure watcher and
  V1.2 detection; the harness patch README records the reverse-apply verification
  and the stock-build limitation.

### Tests
- 50 `node --test` cases.

## [0.2.0] - 2026-11-08

### Added
- V1.1 settings page under Plugins → Delegation Models with Profiles, Rates and
  Auto-configure tabs; add/remove agent-type × task-type rows with tier, route
  and effort, and choose the default row.
- V1.1 right-sidebar session panel: inherits the global rows, allows per-row
  session overrides, and shows session usage split into Team and Subagent tables
  with token totals, estimated cost and the Token & Balance balance.
- V1.1 persistent state (profiles, rates, source) in an atomic JSON document under
  the profile directory, plus `state`/`profiles`/`rates`/`source`/`overrides`/
  `usage` host routes.
- V1.1 bundled generalized category catalog and rate-card snapshot, custom
  rate-card validation, and per-route cost estimation.
- V1.1 auto-configure from a file or paste: LLM parse into validated rows,
  review/apply, and a watched file source that re-applies on change with
  `appliedAt`/`lastError`.
- V1.2 groundwork: teammate-routing feature detection (`patched`, `native`,
  `unpatched`, `unsupported`) surfaced in state and the UI, with a
  capability-aware prompt line.

### Changed
- `delegate_model` accepts `agent_type`/`task_type` and routes through the stored
  profile rows.

### Tests
- 50 `node --test` cases.

### Known limits
- On a stock 0.2.1 harness the teammate rows cannot change `spawn_teammate`; use
  the V1.2 harness patch or a 0.2.2+ build.
- The client UI needs a page refresh after install; rendering was not visually
  verified in this environment.

## [0.1.0] - 2026-11-07

### Added
- `delegate_model`: starts a continuable subagent on a routed model (named profile,
  or explicit provider/model/effort) and returns its `subagentId`.
- `set_delegation_profile`: records the profile a session should use for later
  delegations, and clears it on request.
- Profile catalog derived from config, the live subagent model-selection allowlist,
  or the Lead default; system-prompt policy section; 13 `node --test` policy tests.
- Documentation: `docs/delegation-models.md`.

### Known limits
- Teammates started with `spawn_teammate` inherit the Lead model; per-teammate
  routing is planned for V1.2 (custom subagent provider plus team-tool config).
