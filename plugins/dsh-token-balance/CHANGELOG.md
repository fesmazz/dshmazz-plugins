# Changelog — @fesmazz/dsh-token-balance

## [1.4.0] - Unreleased

### Security
- The data route asks for the login of DSH and refuses requests from other sites on
  every supported version. Before DSH 0.3 it answered without a login. Its address is
  `/api/dsh-token-balance` now; the old one is gone.

### Added
- The cost of a session includes that of its subagents, and the hover summary says how
  much they cost.
- The call that writes the summary of a long session counts.
- Models without a price in the rate table are named below the chart. Their tokens
  count and their cost does not; before, they were priced as DeepSeek Flash. Earlier
  names of Flash keep its price.
- The service `tokenBalance` gives the balance to other plugins of the same DSH.

### Changed
- When the account has several wallets, the one in the currency of the prices is shown.
- The panel follows the light and the dark theme.

### Fixed
- A forked session no longer counts the usage that it copied from its parent.
- A session from before the window that was used inside it counts after a restart of DSH.
- A stored session that was used again is read again.
- A balance that cannot be read is said once, in normal size.

## [1.3.1] - 2026-11-08

### Changed
- Bucket size follows the selected range: 6h and 12h in 30-minute buckets, 24h
  hourly, 48h two-hourly; the panel chart title matches the bucket size.
- The dock bar shows the balance and this session's cost for the selected range;
  token totals are no longer shown there.
- The panel is cost-only (the Cost/Tokens tabs are gone); the time-range selector
  sits above the centered stat values, the balance leads at 34px with an inline
  Top up link, and the Consumption section collapses to give the chart more height.
- Consumption breaks cost down by project and by session kind (Chat, Team member,
  Sub-agent, Undefined) with responsive doughnuts, labels for large slices, hover
  overlays, and a grouped table carrying a Kind column.
- The Usage tab also appears as a Start-page guide card.
- The cost chart has a Y-axis range selector ($0.50–$100) that auto-upgrades when
  the data does not fit the chosen range.

## [1.3.0] - 2026-11-08

### Added
- The hover card compares this session with all sessions for the selected window
  and shows the session's share of the window's cost.
- A shared 6/12/24/48-hour range selector in the hover card, the panel header and
  the dock summary; 48-hour charts use two-hour buckets.
- The route accepts `hours` and `sessionId` and returns the session's totals for
  the requested window.

### Changed
- The hover card no longer draws the ambiguous sparklines; it shows the
  session-vs-all comparison and the percentage line.
- Reports are cached per range and session; a longer range re-reads a session once
  to include older events.

### Fixed
- 48-hour charts use relative time labels instead of repeating clock hours.

## [1.2.0] - 2026-11-08

### Changed
- Renamed the package scope from `@mazz` to `@fesmazz` (the owner's handle;
  `@mazz` belongs to someone else). No behaviour change: the client module id,
  the sidebar tab type id and the in-package references use the new scope.

## [1.1.0] - 2026-11-08

### Added
- Hover summary above the composer dock: estimated cost and token sparklines for
  the last 24 hours, with a click-through to the full panel.
- Right-Sidebar **Usage** tab (`ctx.sidebarRightTabs`), opened by clicking the dock
  line: Cost and Tokens views with 24 clock-aligned hourly buckets stacked by model,
  responsive SVG bars, and a per-bar breakdown on hover.
- The route now returns a 24-hour `window` report: per bucket and per model token
  counts, request counts and estimated cost, plus grand totals.
- `rates.json` editable list-price table (peak and off-peak cache-hit, cache-miss
  and output rates; peak windows and weekdays), with a plugin-config `rates` override.
- `ctx.sessionQuery` reads for live and persisted sessions, with a live-session
  fallback and a per-session cache keyed by log length.

### Changed
- The dock line summarises the rolling 24-hour window
  (`Balance … · 24h … · … tokens`) instead of per-session input/output totals.
- Cost is estimated from official DeepSeek list prices and the peak/off-peak UTC
  windows are applied per event; the report labels it as an estimate.
- The client half injects `@deepseek-ai/dsh-client-ui-sidebar-right` and the package
  version is now 1.1.0.

### Fixed
- A live session whose log grows during a report read is re-read on the next poll
  instead of caching a snapshot with a missing tail.
- The route keeps returning the balance when the usage report fails, and the panel
  shows a retry action instead of a blank column.
- The sidebar services are declared in the client plugin's inject list, so a
  dynamically loaded plugin can open the Usage tab as well as the static boot path.
- Guards for a missing ResizeObserver, locale-aware integer grouping, derived chart
  tick positions, React keys in the panel, and a preview width clamped to the
  viewport.
- The committed harness screenshots use placeholder copy instead of chat text.

### Known limits
- Persisted sessions are pre-filtered by `header.createdAt` inside the 24-hour
  window; a session created before the window and archived without being live while
  the plugin ran is not read.
- Chinese public holidays are not modelled for peak pricing, so peak-hour estimates
  on those days can be high.
- The component harness verifies layout and interaction; the live slot rendering
  needs a page refresh in the running profile.

## [1.0.0] - 2026-11-07

### Added
- Host route `GET /dsh-token-balance`: remaining balance from the signed-in DeepSeek
  account wallet, with the `DEEPSEEK_API_KEY` / `api.deepseek.com/user/balance`
  fallback, plus token usage summed from live sessions.
- Web UI entry in the composer dock showing balance, input/output tokens and cache
  reads.

### Changed
- Moved from the `@local/` placeholder package into `dshmazz-plugins` as
  `@fesmazz/dsh-token-balance`.

### Known limits
- Token usage covers live sessions only; archived history needs `ctx.sessionQuery`.
- The rendered dock line was not visually verified; it loads on page refresh.
