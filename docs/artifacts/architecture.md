# Architecture: @fesmazz/dsh-artifacts

Status: Draft for review (WP-00), 2027-01-01. [Index](README.md) · [Plan](plan.md) · [Decisions](decisions.md) · [Threat model](threat-model.md)

Specifications: [store and tool](specs/store-and-tool.md) · [page and tab](specs/page-and-tab.md) · [browser testing](specs/browser-testing.md) · [computer testing](specs/computer-testing.md) (draft).
Where a specification and the plan differ, the specification wins. Section 8 lists what changed since the first text of the plan.

Sources are cited as `deepseek-harness@<version> <path>`. "Both versions" means 0.2.2-rc.5 and 0.4.0-rc.2. `Verify` marks a fact that is not confirmed yet.

## 1. Context and limits

An agent in DeepSeek Harness (DSH) writes HTML pages. The user sees them beside the chat, with versions. Later waves add web app testing and, after a trial, desktop testing.

| Fixed | Value |
|---|---|
| Code | Plain JavaScript, no runtime dependency, no import of `@deepseek-ai/*` |
| Host half | `index.js` and `src/`, in the DSH process, as the DSH user |
| Browser half | `client.js`, loaded by DSH, needs only React |
| Writes | Only inside `$DSH_HOME/dsh-artifacts/` |
| Order | Pages first (W1 to W3), then the browser (W4), then the desktop trial (W5) |
| Deleting | Only the user, in the tab. Never the agent, never by age |

**A plugin is not a sandbox.** Its code runs as the DSH user, and an agent with a shell can read or change the store directly. The workspace rule of the tool stops a misled tool call, not a shell.

## 2. Components

One owner for each responsibility. Files are under `plugins/dsh-artifacts/`.

| Id | Component | Files | Responsibility | May use |
|---|---|---|---|---|
| C1 | Store | `src/store.js`, `src/store-fs.js` | Artifacts and versions on disk; the only writer of them | C11; `node:fs` in `store-fs.js` only |
| C2 | Tool | `src/tool.js`, `src/skill.js` | `artifact`: `create`, `update`, `read`, `list`; the skill `write-artifact`, which is text only. W4, test profile only: `preview` and `report` | C1, C11; in W4 C6 for the preview address and C9 for the report, handed in by `index.js` |
| C3 | Page builder | `src/page.js`, `src/page-scripts.js`, `src/shelf.js`, `shelf/` | Turns a version into the safe document, with the two scripts that report page errors; holds the policy text and the list of browser engines that passed the frame proof | Pure; reads `shelf/` only |
| C4 | Routes | `src/routes.js` | `/api/dsh-artifacts/*` | C1, C3, C11 |
| C5 | Tab and chat card | `client.js` | What the user sees and presses | C4 over HTTP, DSH slots |
| C6 | Preview server (W4) | `src/preview-server.js` | Gives versions to the test browser on loopback | C1, C3 |
| C7 | Network filter (W4) | `src/net-rules.js`, `src/proxy.js` | The only way out for the test browser | C11 |
| C8 | Launcher and guard (W4) | `src/launcher.js`, `src/guard.js`, `setup/` | Starts and stops the browser part and writes the start script of Chromium; holds all tool calls of a test process to a fixed list; the file for the test profile | C6, C7, C11 |
| C9 | Test skill and report (W4) | `src/skill.js`, `src/report.js` | Steps for the agent; the result saved as an artifact | C1 |
| C10 | Desktop lease (W5) | `src/lease.js` | One Session at a time, time limit, stop | C11 |
| C11 | Settings, shapes and checks | `src/config.js`, `src/codes.js`, `src/model.js`, `src/result.js`, `src/status.js` | Options, error codes, shapes of artifact, error and report, shape of an answer, state of each part | none |

Dependencies point one way: surface (C2, C4, C5, C9) to services (C1, C3, C6 to C8, C10) to C11. C1 takes its limits and codes from C11 and never knows a route, a tool or a page. A static scan keeps file access and listeners in the named files.

Diagrams (PlantUML sources): [components](diagrams/src/artifacts-components.puml), [trust boundaries](diagrams/src/artifacts-trust-boundaries.puml), [page sequence](diagrams/src/artifacts-page-sequence.puml),
[test sequence](diagrams/src/artifacts-test-sequence.puml), [package dependencies](diagrams/src/artifacts-package-dependencies.puml).

Rendered pictures, light and dark, are in [`diagrams/svg/`](diagrams/svg/). `diagrams/tools/render.sh` makes them and checks that the text stays readable; it passed on 2027-01-01.

## 3. Flows

**A page, from agent to eye**

1. The agent calls `artifact` with `create` or `update`. C2 takes the workspace from the Session, never from the arguments.
2. C1 takes the write lock and checks the limits. A new artifact is built whole in a temporary folder and renamed: that is its commit point. An update writes the version folder, then replaces `meta.json`: that is its commit point.
3. The chat shows a card with the title, the version and an "Open" button. The page loads only when the user presses it, or as the update of the page already on view.
4. The tab learns of the change (section 5), reads the list and loads `GET /api/dsh-artifacts/page`.
5. C3 builds the outer document with the artifact in an inner frame. The policy is in the headers and in the document.

**A change made by the user.** Restore and delete are `POST` routes. Restore copies an old version into a new one. Delete removes the whole artifact. Each needs a second press in the tab, after the tab has said what will happen.

**An error, from page to agent (W3).** A small script in the inner frame reports errors to the outer document, which passes them to the tab. The user presses "Review errors", sees the exact text and then presses "Add to message". The text goes into the message box as a quote. The agent gets it only when the user sends the message.

**A test (W4).** The user starts a second DSH process with a profile of its own, without a shell, in a folder for tests. See [browser testing](specs/browser-testing.md). C6 serves the same document as C4, so a test sees what the user sees.

## 4. Trust boundaries

The ids are those of the [threat model](threat-model.md), section 3, which owns them.

| Id | Between | Rule in one line | Specified in |
|---|---|---|---|
| B1 | Page code and the viewer's browser | Two frames without `allow-same-origin`; closed policy; no page in an engine without a passed proof | page-and-tab PG, EN |
| B2 | Agent's tool call and the store | Own workspace only; ids from the plugin; no delete | store-and-tool TL, ST |
| B3 | Requests and the routes | DSH cookie, own `Origin` check, JSON-only bodies | page-and-tab RT |
| B4 | Tested page and the test browser, host and network | Filter with default deny, guard, browser with its own sandbox | browser-testing |
| B5 | Page output and the model | Errors only on the user's acts; stored text marked as data | page-and-tab ER, store-and-tool TL-14 |
| B6 | Local processes and preview server or filter | Loopback, random path | page-and-tab PV, browser-testing |
| B7 | Operated desktop and the DSH user | Separate user or container | computer-testing |
| B8 | Supply: shelf, package, provider | Hashes, exact versions | store-and-tool AS-8 |

What stays open at B1, until a browser run shows otherwise:

- **No way out has been measured in a browser.** All count as open ([frame proof](evidence/frame-proof.md)).
- WebRTC and name lookups are stated as open in every browser that does not know `Connection-Allowlist`, and in every downloaded file in any browser.
- Whether the inner frame inherits `Connection-Allowlist` is V1.

## 5. Design questions answered here

### V2: own files, not `ctx.storageDomain`

`ctx.storageDomain` keeps small typed records. It loads and validates every record at open and answers reads from memory (`deepseek-harness@0.2.2-rc.5 packages/storage/storage-domain/README.md`, "Use this package" and "Open sequence").
With 500 MiB of pages that is 500 MiB of memory. It also needs `defineDomain` from a `@deepseek-ai` package, which this plugin may not import, and its change event stays inside the process.

| Option | For | Against |
|---|---|---|
| **Own files (chosen)** | Pages are read one at a time; files can be looked at and copied; clear commit point | We write locking and crash handling |
| Domain for the list, files for pages | Validated list | Two places for one fact; the same import problem |
| `ctx.attachments` | Exists | Images only, never deleted (`packages/attachment/README.md`) |

### V3: an error text enters the chat as a quote in the message box

Every component in a Session slot gets `inputActions` (`packages/client/ui-conversation/src/client/contract/slots.ts`, `SessionStandardProps`). The tab's slot `sidebar.right.pane.tab` has Session scope (`packages/client/ui-sidebar-right/src/client/contract/slots.ts`).
So the tab calls `props.inputActions.insertQuote(text)`. It returns `false` when the message box is not in its plain state, the Session was removed, or a block is shown (`packages/client/ui-conversation/src/client/input/facade.ts`). Both versions have it.

| Option | For | Against |
|---|---|---|
| **Quote in the draft (chosen)** | The user sees the text and sends it; the draft is kept; no host route | One more press |
| `setDraft` | Simple | Deletes what the user was typing |
| `insertText` | Goes to the caret | Loose text, easy to mix with the user's own words |
| Host route that prompts the agent | One press | A route that starts a model turn: a new target for another site (T6) |

Not run in a browser. WP-30 shows it on both versions.

### V4: signals first, a small check only while it matters

A plugin cannot push its own event to the browser: the forwarded events are a fixed list (`packages/api/remotes/src/remote-events.ts`). The tab therefore re-reads the list on these signals:

- the chat card of an `artifact` call gets its result (slot `tool.call.toolview`, `packages/client/ui-tool/src/client/contract/slots.ts`);
- the Session stops running (`useSession(s => s.running)`);
- the tab becomes visible (`useTabInfo().tab.visible`) or the window gets the focus.

A call inside `run_code` or in a folded row may show no card. So, only while the tab is visible **and** the Session runs, the tab asks a tiny route for a change number every 5 seconds. Otherwise there is no timer.

**The tab never opens by itself.** Below 768 px it would cover the chat. The card's "Open" button calls `ctx.sidebarRight.openTab(kind, { params })`.

### V13: one chart library, Chart.js

Read from the npm registry on 2027-01-01. Size is the unpacked package, not the file we would ship.

| Library | Version | Licence | Package | Last release | Judgement |
|---|---|---|---|---|---|
| **Chart.js** | 4.6.4 | MIT | 6.7 MB, one dependency | 2026-12-24 | **Recommended:** common chart types, one file, well known to models |
| uPlot | 1.6.32 | MIT | 0.5 MB, none | 2025-03-14 | Smallest, but made for time series and quiet for 21 months |
| Frappe Charts | 2.3.1 | MIT | 1.4 MB, none | 2026-12-22 | SVG; second choice |
| ECharts | 6.1.0 | Apache-2.0 | 60 MB, two | 2026-05-19 | Too large for a small shelf |
| ApexCharts | 8.11.0 | own licence text | 32 MB | 2026-12-31 | Out: not a standard open licence |

For a later diagram library: Mermaid 13.0.0 (MIT, 16.7 MB, many packages) or nomnoml 1.7.0 (MIT, 0.4 MB, last release 2024-12). Not in the first version.

`Verify` in WP-31: the exact file, its size and hash, and the notice of the bundled `@kurkle/color`. They were not readable here. The package limit of 3 MB stays.

## 6. Failure and recovery

| Failure | What happens | Recovery |
|---|---|---|
| Stop during a write | The old version stays current, or the new artifact does not exist; left folders are ignored | Cleaned under the lock at the next write or start |
| Two writers | One lock; a wrong base version is refused | The agent reads again and repeats |
| Store full | New writes refused; nothing deleted | The user deletes in the tab, or raises the limit |
| `meta.json` cannot be read | That artifact is shown as damaged; others work | The user deletes it, or repairs the file by hand |
| `meta.json` has a newer format | Shown as made by a newer plugin; nothing is changed, no delete offered | Update the plugin |
| Tool name `artifact` taken | The artifact part is off and says so | Remove the other plugin |
| Store folder unsafe or missing | The part is off and says why; DSH still starts | Fix the folder |
| Browser engine without proof | No page; source and download stay | Run the frame proof, add the engine |
| Browser part cannot start: no browser, no sandbox, no test folder, wrong profile | It is `refused` with a code and the next step; browser calls are denied; artifacts work | Follow the message, then reload the plugin |
| Plugin removed | Files stay; nothing else depends on them | Delete the folder by hand |

`apply` never throws for one of these. A fault in one part never stops a Session or another part.

## 7. State ownership

Searches, 2027-01-01. In this repository: `grep -rliE "artifact" plugins patches docs README.md` (tool map, format and tests of `dsh-claude-sessions`; none stores artifacts), `grep -rnE "createServer|listen\(" plugins` (one test),
`grep -rn "DSH_HOME" plugins --include=*.js` (the ledger of `dsh-claude-sessions`, another file). In DSH, both versions: `grep -rlE "dsh-artifacts|name: 'artifact'" packages` (none), the READMEs of `packages/storage/*`, `packages/attachment`, `packages/deliverables`, `packages/client/ui-sidebar-right`.
Community: `lib/store.js` of `dsh-artifact` 0.8.1. Details of C1 and C5 state are in their specifications.

| Concept | Single owner | Who reads or writes, interface | Equivalents found | Second owner |
|---|---|---|---|---|
| Artifacts and versions | C1 | C2, C4, C6, C9 through C1 functions | `present` keeps paths only; storage and attachments: V2; `dsh-artifact` uses another folder | none |
| Artifact list | none stored; C1 reads the folders | C2, C4 | as above | none |
| Change number of the store | C1, memory of this start | C4 reads it for the tab | none | none |
| Write lock | C1, file `lock` | C1 only | the ledger of `dsh-claude-sessions` has none | none |
| State of each part | C11, memory | C4 `status`, tool | none | none |
| Settings | DSH profile row, read by C11 | The user edits it in DSH | sibling plugins do the same | none |
| Engines that passed the proof | C3, constant in code | C4 | none | none |
| Page errors | C5, memory of the open page | Into the draft on a press | none | none |
| Message draft | DSH `ui-conversation` | C5 through `inputActions.insertQuote` | `dsh-ui-conversation` is the owner; not copied | none |
| Open tab and layout | DSH right Sidebar | C5 registers | `dsh.sidebar-right.v1.<sessionId>` | none |
| Library files and hashes | `shelf/manifest.json` | C3 | none | none |
| Test reports | C1, kind `report` | C9 through C1 | none | none |
| Preview address, filter port, start script, test folder, browser, desktop lease | as in [browser testing](specs/browser-testing.md) section 13, [plan](plan.md) section 6 and the draft on computer testing | as there | as there | none |

## 8. Changes since the first text of the plan

The plan is corrected in place and says the same.

| First text | Now | Why |
|---|---|---|
| "Send to agent" has a route (WP-30, T6) | No route; a quote in the draft | V3 |
| A lock for each artifact (WP-12) | One write lock for the store | The total limit needs one; writes are rare |
| Routes: list, meta, page, source, download, restore, delete | Also `status` and `revision` | The card and the tab need to know that the part is on; V4 |
| Tab only (WP-23) | Also a card in the chat | The way to open the tab |
| Workspace of a Session | The directory in the Session **header**, not the current one | An agent can change the current directory (`packages/session/working-directory`), which would widen its own scope |
| Folder `run/files/` for files of the test browser (T9) | No such folder; every `filename` and every non-empty `paths` is denied | The provider cannot write there ([browser proof](evidence/browser-proof.md)) |
| Test Sessions marked after the first browser call; the mark travels to children and results (BT-22) | A profile and process of its own, in which every call is held to one list | The mark needed to follow every result; a whole process needs nothing to follow |
| A run file beside the start script | The script holds the values | One file less to check |
| Browser tests in the workspace of the project | Only in a folder for tests | Downloads cannot be switched off |

DSH exact routes take no path parameters (`packages/client/connection/src/rpc-host.ts`, `registerFetchRoute`), so ids travel in the query.

## 9. Carried open points

V1 (WP-02, and the owner for Safari) · V5, V8, V9 and V15 are answered ([browser testing](specs/browser-testing.md), section 2) · V6: the owner's server · V7 is answered; a program on 0.4.0-rc.2 is read, not run (WP-42) · V10, V14 (WP-50) · V11 (WP-10) · V12 (M1, WP-63).
