# Delegation Models

`@fesmazz/dsh-delegation-models` makes a requested delegation model stick. It routes
subagent work through model profiles (agent type × task type × tier × route ×
effort), remembers a session's profile, and adds a Web UI to edit the policy, watch
an auto-configure source, and inspect per-session usage.

## Surfaces

- **Plugins → Delegation Models** (settings page): Profiles, Rates and
  Auto-configure tabs.
- **Right-sidebar session panel**: inherits the global rows, allows per-row session
  overrides, and shows session usage split into Team and Subagent tables.

Both read and write the same host state; no credential crosses the wire.

## Tools

- **`delegate_model`** — starts a continuable subagent on a routed model. Accepts a
  named `profile`, an `agent_type` + `task_type` row lookup, or explicit
  `provider` + `model` + `reasoning_effort`, and an optional `name`. Returns the name
  and the `subagentId`; the child is a durable continuable subagent (`send_message`
  with the name steers or continues it).
- **`set_delegation_profile`** — records the profile this session should use for
  later delegations; `{ "clear": true }` removes it.

A system-prompt section publishes the current rows, the session override and how
instructions are honored. It appears only for scopes that can see the tool.

## State and routes

State is persisted atomically at
`<profile directory>/delegation-models/state.json` (profiles, rates, source, and the
overrides of the 200 sessions that changed last). The routes below belong to the API
channel of DSH, which asks for its login and refuses requests from other sites:

| Route | Purpose |
| --- | --- |
| `GET /api/dsh-delegation-models/state` | catalog, state, available models, teammate capability, session overrides (`?sessionId=`) |
| `POST /api/dsh-delegation-models/profiles` | replace rows, default row and, when given, the allowlist |
| `POST /api/dsh-delegation-models/rates` | replace a validated rate card |
| `POST /api/dsh-delegation-models/source` | save a `paste`/`file` auto-configure source |
| `POST /api/dsh-delegation-models/parse` | LLM-parse rules into proposals (no write) |
| `GET /api/dsh-delegation-models/usage` | Team/Subagent usage, cost and balance |
| `GET /api/dsh-delegation-models/monitor` | live agents with status, usage and enforcement for one session |
| `POST /api/dsh-delegation-models/overrides` | set or reset a session's rows and profile (`profile: null`) |

## Profiles and routing

Rows are keyed `agentType::taskType`; the bundled catalog covers tiers
(`light`/`capable`/`premium`), agent types (`lead`/`teammate`/`subagent`/`reviewer`)
and task types (`orchestration`/`planning`/`implementation`/`review`/`security-review`/
`verification`/`extraction`/`cleanup`). Copied and generalized from the owner's
guidelines on 2026-11-07; nothing links back to an external file.

Routing order: explicit `provider`+`model`; otherwise the row for `agent_type` +
`task_type` (session override row first); otherwise the named/default profile. A
profile's effort is used unless the call names one; changing the route without
naming an effort uses the model default. Explicit routes must be in the allowlist
when one is configured.

The original YAML config still works (same row id):

```yaml
- id: delegation-models
  name: '@fesmazz/dsh-delegation-models'
  config:
    provider: spawn
    defaultProfile: cheap
    allowedModels:
      - provider: deepseek-account
        model: deepseek-flash
    profiles:
      cheap:
        provider: deepseek-account
        model: deepseek-flash
        reasoningEffort: high
```

### Example: a visual check by a model that sees pictures

Some models take pictures and some do not. In DSH 0.2.2-rc.5 and 0.4.0-rc.2
`deepseek-flash` does and `deepseek-v4-pro` does not. So a Session on a model without
pictures can give the look of a screen to a subagent with a profile for that:

```yaml
- id: delegation-models
  name: '@fesmazz/dsh-delegation-models'
  config:
    profiles:
      visual-check:
        provider: deepseek-account
        model: deepseek-flash
```

Use the provider that you are signed in to. Add the profile to those you have; without
`defaultProfile`, the first one is also the default for every other delegation. Then ask
the agent, for example:

> Delegate with the profile `visual-check`: read the picture `shots/login-390.png` in this
> folder. Say what overlaps, is cut off or is hard to read, and quote the text you see.
> Do not change files.

The subagent works in the same folder and reads the picture with the DSH tool `read_image`.
Its answer is the word of a model: look at the picture yourself before you rely on it.

This works without any other plugin. The plugin [Artifacts](artifacts.md) can make such
pictures in its test profile, in the folder `.playwright-mcp` of the test folder.
That profile has no subagents, on purpose. Copy the picture into an empty folder and open a
Session of your usual DSH there. **Do not let it work in the test folder:** a tested
page can leave files there, also an `AGENTS.md`, which DSH reads as instructions for an agent
that has a shell. Pictures of a page can hold text that tries to instruct the agent, so check
only pictures of apps that you trust.

## Rates

A bundled USD snapshot (`per_1m_tokens`) of the
[DeepSeek list prices](https://api-docs.deepseek.com/quick_start/pricing) is the
default for cost estimates. The Rates tab can reset to the snapshot, edit values, or
apply a custom JSON card (`{ version: 1, currency, unit, models: [{ provider, model,
input, cacheRead, cacheWrite, output }] }`). A model may have a second price in
`peak`, with the same four fields; it counts in the `peakHoursUtc` (`[[1, 4], ...]`)
and on the `peakWeekdaysUtc` (0 is Sunday) of the card. A change of a row in the table
takes its `peak` away. Validation rejects missing fields, negative numbers and
duplicate routes. Costs are estimates, never billing.

## Auto-configure

Paste rules, choose a file, or give the path of a file on the computer that runs DSH; **Parse with agent** sends the text to the configured
default route through the `llm` service, which is asked for strict JSON. The reply
may be an object or an array, fenced, or wrapped in prose or reasoning tags; if no
value can be extracted, the plugin makes one repair turn and, failing that, returns
a diagnostic excerpt. Proposals are validated against the catalog and shown for
review; applying them replaces the profile rows.

A source with a path and `autoApply` is polled; when it changes the plugin re-parses and
re-applies it, recording `appliedAt` and `lastError`. The source path, the last
apply and the last error are shown in the tab.

## Session monitor and usage

`GET /monitor?sessionId=` lists the session and its subagents of every depth, also
those that have ended, and classifies Team members (Lead and teammates) versus
subagents. It folds the model calls in the log of each, prices every call with its own
model and time, and attaches the balance from the Token & Balance plugin when that is
installed. What a fork copied from its parent is left out, and calls without a price
are counted in `totals.unpriced`. It
also returns the enforcement picture: the team-routing mode, the session profile,
the row count and the recent successful delegations with the route that was applied.

The panel is a live monitor (polled every 15 seconds): Team and Subagent tables with
status, model, tokens and cost, plus the enforcement summary. Open it from a running
session with the **Delegation** chip in the composer dock, or from Plugins →
Delegation Models → Open session panel. `GET /usage` remains available for the
usage-only shape.

## Teammates (V1.2)

Teammate routing is gated by feature detection from the live tools:

| Mode | Meaning |
| --- | --- |
| `patched` | 0.2.1 with the `spawn_teammate` route fields (`provider`/`model`/`reasoning_effort`) |
| `native` | 0.2.2+, where teammates are continuable subagents and `subagent` takes a model |
| `native-unselected` | the same, but `subagent` takes no model; `delegate_model` does |
| `unpatched` | stock 0.2.1 `spawn_teammate`; teammate rows cannot change it |
| `unsupported` | neither tool is visible |

The mode appears in `GET /state`, in both UI surfaces, and in the policy prompt:
patched builds are told to pass the teammate row route to `spawn_teammate`; native
builds to use the subagent path; unpatched builds to use `delegate_model`. See
[the harness patch](../patches/deepseek-harness/README.md) for the 0.2.1 extension.

## Verification

- `node --test` covers the `src/` modules and the host half with a stand-in for DSH.
- On DSH 0.2.2-rc.5 and 0.4.0-rc.2 with a stand-in for the model: a delegation with
  `delegate_model`, a message to its subagent, the monitor of both, the login and
  origin checks of the routes, and the settings page and the panel in a browser, in
  light and dark.
- Earlier live checks on the desktop host (0.3.x): state read/write and validation, override
  round-trip, LLM parse of a three-rule sample (including a prose reply repaired by
  the second turn), watched file re-apply, `GET /monitor` with Team/Subagent rows
  and enforcement, and `GET /usage` with the Token & Balance summary.
- Harness patch: `git apply --check` passes against `dsh-v0.2.1-rc.5`; it was not
  built because the harness dependency tree is not installed in this workspace.

After an install, refresh the page.
