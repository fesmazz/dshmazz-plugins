# Threat model: @fesmazz/dsh-artifacts

Status: Draft, waiting for review. Written 2027-01-01. [Docs index](README.md) · [Plan](plan.md) · [Architecture](architecture.md)

## 0. Scope, method, words

**Scope.** The planned plugin with its three parts: pages in the harness, browser testing, computer testing. Pages are modelled in full.
The browser part follows the [browser proof](evidence/browser-proof.md) and its completed [specification](specs/browser-testing.md), and is built. The desktop part is modelled in outline until its trial.

**Method.** STRIDE for each trust boundary: spoofing (S), tampering (T), repudiation (R), disclosure (I), denial of service (D), elevation of privilege (E). T1 to T19 keep the numbers of plan section 5; T20 to T28 are new.

**Status words.** *Planned*: the answer is designed, no test has run. *Open*: nothing enforced stops it, or it was not measured. *Accept*: a rest risk that the owner must accept (section 6).
The column "Status" is that of the design. What a test shows today stands in [acceptance](acceptance.md), with a list of what has none. A way that was not measured counts as open.

**Sources.** `deepseek-harness@0.2.2-rc.5` and `@0.4.0-rc.2`; `playwright-core` 1.63.0-alpha-2026-08-31 `lib/coreBundle.js`, cited as `bundle:<line>`, the same file with both DSH versions. `Verify` marks what no primary source or run has confirmed.

**This is not a sandbox.** The plugin runs as the DSH user. DSH's shell sandbox governs file effects, not the network (`packages/sandbox/sandbox-policy/README.md`).
The network filter limits **page content**, not the agent: an agent with a shell reaches whatever the DSH user can. Only an operating system rule for that user limits both, and only the owner can set it.

## 1. Assets

| Id | Asset | Sensitivity | Where it lives | Lifecycle |
|---|---|---|---|---|
| A1 | DSH login: session cookie, its signing secret, the start token | Critical: whoever has it acts as the user | Viewer's browser; `$DSH_HOME/.credentials.yaml` | DSH creates, rotates and ends it. The plugin never reads, stores or logs it |
| A2 | Authority of the agent: shell, files, other tools | Critical | DSH Session | DSH and its user. The plugin only takes away (guard, test setup) |
| A3 | Files of the DSH user, keys and other Sessions included | Critical | Disk of the host | Not the plugin's. Images enter a page only by the path rules (T8) |
| A4 | Artifacts, versions and reports | Medium to high: an agent may copy private data into them | `$DSH_HOME/dsh-artifacts/<id>/`, 0700 and 0600 | Made by the tool or a report; deleted only by the user; a full store refuses. Kept when the plugin is removed |
| A5 | What a viewer types into a page, and the viewer's network address | High | Viewer's browser | Not stored by the plugin |
| A6 | Services on the host and its private network | High | Host | Not the plugin's. Reached by the test browser only through the filter |
| A7 | Preview address and filter port | Low; lives for one start | Memory; the filter port also in the 0700 start script | New at each plugin start; the script is removed on unload |
| A8 | Settings: switches, allowed ports and hosts | High for integrity | DSH profile row | The user edits; no tool of this plugin changes them |
| A9 | Shelf libraries and the plugin package | High for integrity | Plugin package | Changed only by a release; hashes in the manifest |
| A10 | The separate desktop | Low by design: throw-away, no accounts | Another user or container | Made for a test, thrown away after it |

The plugin holds no key and no password. The random path of the preview server is the only secret it makes.

## 2. Actors

| Id | Actor | What they control |
|---|---|---|
| X1 | Author of text that an agent read (web page, repository, issue) | Through the agent: page content, titles, `update` calls, tool arguments |
| X2 | Tested web app, and anyone whose content it shows | Page code, console text, dialogs, downloads, redirects, names |
| X3 | Author of the tested repository | Files and links in the workspace, among them links that wait for a tool to write through them |
| X4 | Another site, or an app on another port of the DSH host | Requests and frames in the viewer's browser |
| X5 | Another process or user on the host | Loopback connections; files where the modes allow |
| X6 | Supplier: library, provider or driver release | Code that runs in the page, the host process or the desktop |
| X7 | The agent by mistake | The same as X1, without intent |

The user and the owner are trusted. Someone who already writes to `$DSH_HOME` or to the plugin's files owns the host and is out of scope.

## 3. Trust boundaries

Drawing: `diagrams/src/artifacts-trust-boundaries.puml`.

| Id | Boundary | Who is on the other side | Authentication | Authorization | Input checks |
|---|---|---|---|---|---|
| B1 | Page content to the viewer's browser and the DSH page | X1 | None; the content is always hostile | Opaque origin, no storage, no cookie, no top navigation, no pop-ups | CSP, two frames; the tab takes messages only from the frame it mounted and treats them as forged |
| B2 | Agent's tool calls to the store | X1, X7 | DSH gives the calling agent and Session | Own workspace only; no delete | Schema, sizes, plugin-made ids, base version, exact replacements |
| B3 | Requests to the routes | X4, X5 | DSH session cookie | The logged-in user sees all workspaces | DSH's `Host` and `Origin` checks, our own `Origin` check, JSON-only bodies, closed fields |
| B4 | Tested page to the test browser, the host and the network | X2, X3 | None | Default deny: preview address, listed ports and listed hosts | Filter, launcher, guard on names and arguments |
| B5 | Page output to the model | X1, X2 | None | The user's press for page errors; a process without a shell for browser output | Cut, cleaned, fenced, marked as data; no live `dsh-session:` address |
| B6 | Local processes to the preview server and the filter | X5 | Random 128-bit path (preview); none (filter) | Loopback only | `Host`, method and size checks |
| B7 | Desktop to the DSH user | X2, X6 | One fixed command | Another user or container without the DSH home | Lease, guard |
| B8 | Supply chain: shelf, package, provider | X6 | Hashes for the shelf; exact versions | Releases by the owner only | Integrity check at build and at load |

This table owns the boundary ids; the plan and the architecture use them.

## 4. Threats

Tests are under `plugins/dsh-artifacts/test/`, live ones under `test/live/`.

### 4.1 Pages in the harness (B1, B2, B3)

| Id | B | Threat (STRIDE) | Answer | Verified by | Status |
|---|---|---|---|---|---|
| T1 | B1 | A page reads the DSH page, cookie or storage (I, E) | Never `allow-same-origin`. `sandbox allow-scripts` in the response header too, so a page opened in its own tab is also without an origin. DSH sends a plugin's CSP header unchanged on both versions (measured) | `page-policy.test.js`, `live/frame-origin.live.js` | Planned |
| T2 | B1 | A page sends its content or typed text out: fetch, image, style, WebSocket, form, link, own navigation, prefetch, `preconnect`, name lookup (I) | CSP, the inner frame, `Connection-Allowlist: ()` in the header. See section 5 for what is known of each way | `live/frame-escape.live.js`, one case for each way, from the route **and from a downloaded file** | Chrome and Firefox as in section 5; Safari open |
| T3 | B1 | The same by WebRTC; it also shows the viewer's address and probes the viewer's network (I) | No script trick counts as an answer: a page can make a child frame with fresh constructors. Only a browser-enforced block counts. The tab and the guide name the open way | `live/frame-webrtc.live.js`, child-frame case included | Open; Accept R1 |
| T4 | B2 | A path, link or name leaves the store; a huge, broken or half-written file; an agent fills the store so that nobody can save (T, D) | Plugin-made ids; no user path; real path checks; limits for a version, an artifact and the whole store; atomic writes. A full store refuses and says what to delete | `store-hostile.test.js`, `store-limits.test.js`, `store-crash.test.js` | Planned |
| T5 | B2 | A misled agent reads pages of another workspace (I) | The tool sees its own workspace only and gives the same answer for "not yours" and "not there". The workspace comes from DSH, never from an argument | `tool-scope.test.js` | Planned |
| T6 | B3 | Another site, or an app on another port of the same host, calls a route that changes something (S, T) | DSH refuses a foreign or `null` `Origin` and `Sec-Fetch-Site: cross-site` (`packages/client/connection/src/api-request-trust.ts`). It accepts a **missing** `Origin`, and another port counts as the same site, so our routes that change something demand an `Origin` that is ours and a JSON body. Cookies ignore ports: **an app served under the DSH hostname would receive the DSH cookie**, and no check of ours helps then. The cookie is `SameSite=Strict` (`packages/client/connection/src/browser-auth.ts`; `packages/host/authentication-token/src/browser-auth.ts` in 0.4.0-rc.2). That stops other sites, but not another port or a sibling subdomain, which are the same site. Guide: other apps under another registrable domain, never only another port | `routes-origin.test.js`, through the route list, with the missing-`Origin` case | Planned; Accept R7 |
| T8 | B2 | An image path reads a private file into a page (I) | Images only, by content; real path inside the Session's folder; no links; size limit | `asset-path.test.js`, `asset-type.test.js` | Planned |
| T21 | B1 | **A page deceives the viewer.** It imitates DSH or a login and asks for a token, password or approval. An open way out (T2, T3) carries the answer away (S, I) | The tab always shows its own line with the title and "Made by the agent" (TB-16), outside the page's reach. In a new tab, by a direct link and in a downloaded file there is no tab, so the outer document shows that line itself, outside the inner frame (PG-14). The page cannot cover the rest of DSH. The guide says: never type a secret into a page | `client-text.test.js` (the line is there in every state that shows a page), `page-policy.test.js` and `live/frame-origin.live.js` (PG-14); walk at 390 px | Planned; Accept R2 |
| T22 | B1 | Title, error text, source or file name runs as HTML **in the tab**, which has the DSH origin. This would undo T1 (E) | The tab shows such values as text through React only; no raw HTML, no `javascript:` address; control and direction characters are made visible; the download name is made from the id | `client-text.test.js` (hostile title, error and source), `static-scan.test.js` (no raw HTML call in `client.js`) | Planned |
| T24 | B1 | A page loops or eats memory and freezes the tab; after a reload the remembered tab opens it again (D) | A page is loaded only by a press or as the update of the page on view, never by itself after a reload. The list and delete work without loading a page. A sandboxed frame may share the process of the DSH page: `Verify`, mainly on phones | `client.test.js` (reload shows the list or a "show page" button), live walk with a looping page | Planned |
| T26 | B3 | Another page puts DSH in a frame and leads the user's press to restore, delete or "Add to message" (T, E) | Each of the three needs a second step, after one that shows what will happen (TB-7, ER-5). `SameSite=Strict` leaves a framed DSH without a login for other sites, but not for another port or a sibling subdomain. No header against framing was found for DSH's main page in either version (read, not tried; 0.4.0-rc.2 sets one on its sign-in page only), and the plugin cannot set it. Guide: other apps under another registrable domain, or `frame-ancestors 'none'` added at the proxy | `client.test.js` (restore, delete), `errors-source.test.js` (add), review in SA | Planned; part of R7 |
| T28 | B2 | Private data ends up in a page, a picture or a report and leaves with a download or a shared file (I) | No sharing and no public page. The store is 0700. A report names its content kinds; the skill says: no secrets in test data. The plugin does not scan for secrets and does not claim to | `store-hostile.test.js` (modes). No test that a report leaves private data out | Planned; part of R2 |

### 4.2 From pages to the agent (B5)

| Id | B | Threat (STRIDE) | Answer | Verified by | Status |
|---|---|---|---|---|---|
| T7 | B5 | Page errors carry instructions to the agent; the page forges errors or hides text in them (T, E) | The plugin never sends. The text goes into the draft after two steps, and the text shown is exactly the text given to `insertQuote`, hidden characters made visible; DSH then adds `> ` to each line (`quote-text.ts`). At most 10 entries and 8 KB (the tab keeps 50 entries of 2 KB). Fenced as data; the random mark is made when the text is first shown, and the fence cannot be closed from inside (ER-5, ER-7, ER-9) | `errors-fence.test.js`, `errors-limits.test.js`, `errors-source.test.js` | Planned |
| T17 | B5 | **A tested page instructs the agent** through text, console, dialog or picture (E) | Tests run in a DSH process of their own. Its profile has no shell, file, web or subagent tool (BT-30), and the guard holds every call to an **allow** list (BT-22). Its Sessions are kept apart, so no other DSH resumes such a transcript | `guard-test-session.test.js`, `live/setup.live.js`, `live/injection.live.js`: the calls of a misled agent lead to no command and no file | Planned; Accept R4 |
| T23 | B5 | Stored instructions: text from a hostile source is saved in an artifact or report, and a later Session with a shell reads it back (T, E) | `read` and `list` return content and titles as fenced data, cut to size, with the `kind` named outside the fence. This lowers the risk; it does not remove it, because a model may still follow fenced text. Through `run_code` a program gets the value without the fence; it starts with a constant `notice` (TL-14), but a program that prints only `text` leaves the text unmarked | `tool-fence.test.js` (fence not closed by content or title), `tool.test.js` (`notice`) | Planned; Accept R4 |
| T27 | B5 | The test agent gets around its limits: a subagent, program, schedule, workflow or another MCP server that has wider tools. Tools registered for one agent stay visible under `tools.restrict` (`packages/core/tools/README.md`) (E) | The rule holds for the whole process and not for a Session, so nothing has to be recognized or followed. Every executor, child and schedule of the process calls through the same guard (read on both versions; measured for direct calls and `run_code`). `run_code` is not on the list. A schedule of the normal DSH does not run in the test process, because storage is kept apart | `guard-test-session.test.js` (subagent, program call, scheduled turn, scoped tool, other MCP server, MCP resource, call without an agent), `live/guard.live.js` | Planned |

### 4.3 The test browser (B4, B6)

| Id | B | Threat (STRIDE) | Answer | Verified by | Status |
|---|---|---|---|---|---|
| T9 | B4 | **Provider tools act outside the page**, in the Playwright server process, outside the filter and DSH's shell sandbox: unsafe code, `filename`, `paths` (T, I, E) | The guard sees and stops them (measured: direct calls on both versions, program calls on 0.2.2-rc.5). Allow list of names; `browser_run_code_unsafe` and unknown names denied; **every** `filename` and every non-empty `paths` denied; addresses only `http` and `https` (BT-19, BT-20). In a process that is no test process, all provider tools are denied (BT-40) | `guard-tools.test.js`, `guard-args.test.js`, `live/guard.live.js` | Planned |
| T20 | B4 | **The provider writes files that no argument asks for**, into `.playwright-mcp` in the workspace: a console log as soon as a page writes to the console, a picture for each screenshot even without `filename`, and every page download under a name that the page mostly chooses (`bundle:64204`, `64751`, `67445`). The write of logs and downloads skips the path check, and the check of the others ignores links (`bundle:65054`). A repository that ships `.playwright-mcp` as a link chooses the folder; the page then chooses name and content: a path to code execution (T, E) | The guard and the launcher look at `.playwright-mcp` without following links and refuse unless it is absent or a real folder inside the real workspace, and nothing in it is a link. Downloads: no switch exists (measured). They land only in the test folder (BT-33), and above 1,000 files or 200 MiB the next call is denied (BT-21); a single call can still write more | `guard-output-folder.test.js`, `launcher-args.test.js`, `live/download.live.js` | Planned; Accept R5 |
| T10 | B4 | A tested page reaches the DSH port, private or link-local addresses, or the internet (I, E) | Filter with default deny; exact ports and hosts from the user; names resolved by the filter and pinned; private results and addresses of this machine refused; DSH's own port and its default 3080 refused even when listed (BT-12 to BT-15). Another DSH on another port cannot be recognized: the guide says never to list one, and it asks for a login that the test browser does not have | `net-rules.test.js`, `proxy-hostile.test.js`, `live/bypass.live.js` | Planned; part of R6 |
| T11 | B4 | The browser goes around the filter: loopback bypass, WebSocket, UDP, WebRTC, own name lookup (I) | Launcher flags (BT-10). **Measured with Chrome 158: closed in all 34 ways that had a control.** No proof for `preconnect`, `dns-prefetch`, speculation rules and service worker, whose control did not work either | `launcher-args.test.js`, `live/bypass.live.js`, one case for each | Planned; four ways stay named as not proven |
| T12 | B4 | Page code breaks out of Chromium. The provider passes `--no-sandbox` (measured) (E) | The launcher removes it, and the browser then refuses by itself where it has no sandbox (measured). A self-check at each start says so before the first test (BT-36). No setting allows a browser without its sandbox (OD-4). The GPU process and one utility process run without it even then (measured) | `launcher-args.test.js`, `live/sandbox.live.js` | Planned; not measured on the owner's server |
| T13 | B6 | A local process, or a tested app, finds the preview address and reads artifacts (I) | Loopback, random port, 128-bit path for each start, `Host` check, GET only, `no-referrer`, no folder list, and only versions that were asked for in this start, by the tool `artifact`, for an id of the calling Session's workspace (PV-5). A program of the DSH user can read the store anyway | `preview-server.test.js`, `tool-scope.test.js` | Planned |
| T14 | B4 | The browser part stops ordinary work (D) | The provider stands only in the test profile, so its faults stop no normal Session. The switch in one of DSH's own profiles starts nothing and limits nothing (BT-31). Two DSH processes on one home would overwrite each other's storage and run schedules twice, so the test profile has folders of its own (BT-30) | `status.test.js`, `guard-always-on.test.js`, `live/setup.live.js` | Planned |
| T18 | B4 | The test browser opens local files; the filter never sees `file://` (I) | The server refuses `file:` given to its navigation tools, and the guard allows only `http` and `https`. What a page does by itself is refused by the browser's own rule (measured: six ways). The launcher drops flags that loosen it | `guard-args.test.js`, `live/local-file.live.js`: address, redirect, link, frame | Planned |
| T19 | B4 | The browser part is off or the plugin is gone while the provider rows remain (E) | The guard is registered first and whenever the plugin is loaded, and denies all provider tools when the part is off. The start script is removed on unload and refuses when its DSH process is gone (process id and start time). With the plugin gone nothing guards the tools: remove the provider rows **first**. While DSH reloads the plugin there is a moment without the guard; the profile itself has no shell | `guard-always-on.test.js`, `launcher-off.test.js`, `guide.test.js` | Planned |

### 4.4 Desktop (B7) and supply (B8)

| Id | B | Threat (STRIDE) | Answer | Verified by | Status |
|---|---|---|---|---|---|
| T15 | B7 | The desktop agent or a tested app reaches DSH files, sessions or keys (I, E) | Another user or rootless container without the DSH home; one fixed command; no container group with root rights | `live/desktop-isolation.live.js` | Open until the trial |
| T16 | B7 | Two Sessions use one desktop, or one runs without end (D, T) | Lease, time limit, stop; the guard denies all others. Stop blocks the next call; input already delivered cannot be undone (`docs/subsystems/computer-use.md`) | `lease.test.js` | Planned |
| T25 | B8 | A library on the shelf, the package or the provider is altered, or a library has a known flaw (T, E) | No runtime dependency and no fetch at run time. The manifest holds version, source, licence and SHA-256, checked at build and before use. A library runs inside the page, so T1 to T3 bound it. Provider pinned to the exact DSH version; the owner installs it | `shelf-integrity.test.js`, `package.test.js` | Planned |

Repudiation: `meta.json` holds the Session that made the artifact and, for each version, the time and `agent` or `user`. It does not say which Session made a later version. It is a history for the user, not proof against the DSH user.

## 5. Ways out of a page, as known today

The [frame proof](evidence/frame-proof.md) ran on 2027-01-02 in Chrome 158 and Firefox 161 on Linux, with the policy, headers and frames of the plugin but not with its own route. Safari has not run: there every row counts as open.

| Way out | Chrome 158, from the route | Firefox 161, from the route | Downloaded file, any browser |
|---|---|---|---|
| fetch, beacon, image, style, script, worker, WebSocket, frame, form | Closed | Closed | Expected closed by the policy in the file; no proof |
| Link, own, outer and top navigation, meta refresh, `window.open` | Closed | Closed | Expected closed by the two frames; no proof |
| `prefetch` | Closed | Closed | No proof |
| `preconnect` | Closed by `Connection-Allowlist` | **Open** | **Open**: no header |
| `dns-prefetch` | Closed by `Connection-Allowlist`, seen in the packet log | **Open** | **Open** |
| WebRTC, child frame included | Closed by `Connection-Allowlist` | **Open** | **Open** |

In older Chrome versions and in browsers that ignore the header, at least the open ways of the middle column are open. The rest is not measured there. What leaves by an open way is what the page holds: its own content and what the viewer types into it. The DSH cookie and page are not in reach (T1).
The chain that matters: a misled agent copies a private file into a page, and the page sends it when it is opened. An agent with a shell can send the file without a page, so this adds the viewer's device as a second way, not a new reader of files.

## 6. Rest risks for the owner

| Id | Rest risk | When to answer | What lowers it |
|---|---|---|---|
| R1 | Where section 5 says open, a page can send its content out from the viewer's device. In a downloaded file this holds in every browser | Before M1, with the frame proof | Do not open pages made from secret material; use Chrome 152 or later once measured |
| R2 | A page can look like anything and ask for anything; private data can sit in pages and reports | Before M1 | Never type a secret into a page |
| R3 | The plugin runs as the DSH user and does not limit an agent that has a shell | Known since the plan | An operating system rule for the DSH user |
| R4 | Text from a tested page or a stored page can still mislead the agent inside what its Session may do: in a test, the listed apps, artifacts of the test folder and its report, which can then be wrong. A program of `run_code` in a normal Session that prints only the `text` of an answer shows it without any mark | OD-6 is decided; to accept with W4 | Read a report as the agent's word, not as proof. List only test versions of apps, with test data |
| R5 | Files named by a tested page land in `.playwright-mcp` in the test folder; nothing switches that off, and one call can write much before the limit is seen | To accept with W4 | Empty the test folder now and then; never run a file from it |
| R6 | A listed app or host is trusted with all it serves, and can receive whatever the page sends it. A development server that gives out source files gives them to the page too. On a listed host with TLS the filter cannot tell one site of a shared server from another | OD-3 is decided; to accept with W4 | List only the port under test, never the port of another DSH, and as few hosts as possible |
| R7 | An app served under the DSH hostname on another port receives the DSH cookie. An app on another port or a sibling subdomain can put DSH in a frame with the user's login | Before M1 | Another registrable domain for every other app, or `frame-ancestors 'none'` at the proxy against the frame |

## 7. Requirements for each release

- [ ] Every test named in section 4 for the released part passes; live cases that could not run are listed as "not run", and their way out stays open in the guide.
- [ ] Section 5 and the texts of the tab and guide agree with the recorded runs, with browser version and date (`guide.test.js` compares the lists).
- [ ] The tab shows no page in a browser engine whose frame proof has not passed.
- [ ] Every route that changes something is in the route list that `routes-origin.test.js` walks.
- [ ] No log line, error or status view holds page content, a cookie, a token or the preview path.
- [ ] Browser and computer parts are off by default, and the guard is on whenever the plugin is loaded.
- [ ] The security pass of the group (SA, SB, SC, SR) leaves nothing above Low.

## 8. Decision records this model needs

In [decisions.md](decisions.md), with their consequences: **DR-12** openness is stated, never implied; **DR-13** every `filename` and every non-empty `paths` is denied, because the server accepts only the workspace and its own output folder; **DR-14** a profile and process of its own for tests, with one allow list; **DR-15** the browser fails closed; **DR-16** a folder of its own for tests; **DR-17** no start in DSH's own profiles.

## 9. State ownership

The files of the test browser belong to the provider, not to this plugin. The test mark of the first design is gone: the mode of a process is computed from the settings and the profile name and kept nowhere. All state of the browser part is in [browser testing](specs/browser-testing.md), section 13.
Searches on 2027-01-01, here: `grep -rnE "createServer|listen\(" plugins` (one test), `grep -rnE "tools\.guard|\.guard\(" plugins` (`dsh-claude-sessions`, its own rules, no browser state), `grep -rliE "chromium|playwright|xvfb|cua" plugins` (none).
In DSH 0.2.2-rc.5: `packages/core/tools`, `packages/experimental/browser-use-runtime/src/mcp.ts`, `packages/sandbox/sandbox-policy`, `packages/interaction/permission-presets` (read): none marks a Session as having read browser output. On 2027-01-02, both versions: `packages/boot/app-boot` and `packages/host/webserver` (read): no list of running DSH processes or their ports.

| Concept | Single owner | Who reads or writes, interface | Equivalents found | Second owner |
|---|---|---|---|---|
| Files that the provider writes | The provider, `.playwright-mcp` in the test folder | C8 only checks the folder; C9 copies pictures by AS-1 to AS-5 | none: the plugin has no folder for them | none |
| All other state | As in plan section 6 | | | none |

## 10. Out of scope

- DSH itself, its login, its shell sandbox and its model providers; the security of a tested app; a hostile DSH user or owner.
- Other plugins in the same host process: they can read its memory and replace its tools.
- Public or shared pages, accounts inside pages, logged-in browsing: not planned, each would need its own model.
- Flaws in the viewer's browser. Keep it up to date.

## 11. Carried `Verify` items

V1 (section 5), V6 (T12, on the owner's server), V10 (T15). Answered: V5, V8, V9 and V15 ([browser testing](specs/browser-testing.md), section 2). New: a live try of DSH's page in a frame (T26); whether a sandboxed frame shares the process of the DSH page (T24);
program calls through the guard on 0.4.0-rc.2 (T9: read, not run). V14 is half answered: stop cannot undo delivered input; whether it ends a running call is open.
