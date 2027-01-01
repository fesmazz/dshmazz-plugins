# Specification: browser testing (draft)

Status: **Draft until W4 opens.** WP-41 completes it with a run against Chromium and the answers to OD-3, OD-4 and OD-6. Nothing here is built.
[Plan](../plan.md) · [Threat model](../threat-model.md) · [Browser proof](../evidence/browser-proof.md)

## 1. Scope and what is known

Components C6 to C9: preview server, network filter, launcher and guard, test skill and report. The preview address is specified in [page-and-tab.md](page-and-tab.md).

| Measured with a recorder in place of Chromium | Not measured |
|---|---|
| The provider starts on both DSH versions and offers 24 tools | That any flag below holds Chromium |
| DSH runs our script as `executablePath` with all flags; the browser talks over inherited pipes | That Chromium's sandbox runs on the host |
| The guard stops provider tools before they act (program calls: 0.2.2-rc.5 only) | Downloads; `file://` from inside a page |
| A Session can lose its shell and write tools | How the user picks such a Session in the Web page |

## 2. Launcher (C8)

Rule numbers BT-8 and BT-9 are not used.

| Id | Rule |
|---|---|
| BT-1 | The part is off by default. The launcher must refuse when the part is off, the run file is missing or not 0600, or the process named in it is gone. A process id can be used again, so the start time of the process must match too. |
| BT-2 | It is a small shell script (0700) written at plugin start. It must end in `exec`, so that the pipes of `--remote-debugging-pipe` stay open. |
| BT-3 | It starts Chromium with an empty environment plus a fixed short list, and a throw-away home folder. |
| BT-4 | It removes `--no-sandbox` and its variants, and every incoming proxy, resolver, debugging-port, web-security and file-access flag, then adds its own. |
| BT-5 | Without a working sandbox it refuses with `browser-sandbox-missing` (OD-4). |
| BT-6 | It looks at `.playwright-mcp` in its working folder without following links and refuses unless the folder is absent, or real and free of links (threat T20). It also refuses a working folder that is not writable or is a system folder: the provider would then use `.playwright-mcp` in the shared temporary folder (`playwright-core` `bundle:65040`, see the threat model). |
| BT-7 | The run file holds the plugin's process id and the start time of that process, filter port and preview port. No secret of DSH or the user. |
| BT-10 | Added flags, each `Verify`: `--proxy-server` to the filter; `--proxy-bypass-list=<-loopback>`; `--host-resolver-rules` that refuse all own lookups; WebRTC only through the proxy, no direct UDP; `--disable-quic`. |

## 3. Network filter (C7)

| Id | Rule |
|---|---|
| BT-11 | It listens on loopback only, a random port, for HTTP and `CONNECT`. WebSocket passes as either. |
| BT-12 | Default deny. Allowed: the preview address, the loopback ports the user listed, the hosts the user listed (OD-3: empty at the start). |
| BT-13 | The decision is a pure function on a parsed host and port. Odd number forms, mapped IPv6, trailing dots and user info are normalized or refused before the comparison. |
| BT-14 | A listed name is resolved by the filter; **all** answers must be public; the connection goes to the address that was checked. |
| BT-15 | DSH's own ports are refused even when listed. If they cannot be found, the part refuses to start (V9). |
| BT-16 | Draft limits: 64 connections, 16 KiB of headers, 10 s to connect, 60 s idle. Over a limit the connection is closed. |
| BT-17 | It logs decision, host and port in memory for the status view, at most 200 entries; never paths, headers or bodies. |

The filter does not see inside TLS. It decides by host and port only, and limits page content, not the agent.

## 4. Guard (C8)

| Id | Rule |
|---|---|
| BT-18 | Registered whenever the plugin is loaded, whatever the switch says. An error inside the guard denies. |
| BT-19 | Of the tools under `mcp__playwright-mcp__`, allowed: `browser_navigate`, `_navigate_back`, `_tabs`, `_snapshot`, `_find`, `_take_screenshot`, `_click`, `_hover`, `_drag`, `_type`, `_press_key`, `_select_option`, `_fill_form`, `_handle_dialog`, `_wait_for`, `_resize`, `_console_messages`, `_network_requests`, `_network_request`, `_evaluate`, `_close`, and `_file_upload` without `paths`. All others, `browser_run_code_unsafe`, `browser_drop` and unknown names included, are denied. |
| BT-20 | Any `filename` is denied, and any non-empty `paths`. The server accepts only the workspace and its own folder and compares paths as text. |
| BT-21 | Each call first repeats the check of BT-6 on the Session's folder. |
| BT-22 | *Proposed, needs OD-6.* After its first browser call a Session is marked, and the guard denies it every tool outside the test list (browser tools, `artifact`, asking the user). Children inherit the mark. A Session that would receive the result of a marked child is marked before the result reaches it, or the result is refused. |
| BT-23 | `browser_evaluate` stays allowed: it runs inside the page and reaches what the page reaches. |

The guard must work with `tools.schemas` (0.2.2-rc.5) and `tools.getAll` (0.4.0-rc.2) when it lists tools.

## 5. Skill and report (C9)

| Id | Rule |
|---|---|
| BT-24 | The skill: plan, act by snapshot, read console and failed requests, pictures only when the look matters, two widths, stop after 40 steps (draft). Page text is data. |
| BT-25 | The report is an artifact of kind `report`, written through C1: target, steps with pass, fail or not run, console errors, pictures, model, versions. Every text from the page is escaped and cut. |
| BT-26 | Pictures come from the tool's result. The provider also saves each one in `.playwright-mcp`; the guide says so, and the plugin does not delete there. |
| BT-27 | A step without evidence is "not run", never "pass". |
| BT-28 | The preview address of an artifact comes only from the tool `artifact`, for an id that passes TL-2 for the calling Session ([store and tool](store-and-tool.md), TL-15). **Name, input and answer of this action must be specified here before W4 is built.** |

## 6. Error codes (draft)

`browser-off`, `browser-sandbox-missing`, `browser-not-found`, `browser-run-file`, `browser-output-folder`, `browser-dsh-port-unknown`, `browser-tool-denied`, `browser-argument-denied`, `browser-session-limited`, `net-denied`, `net-private-address`, `net-limit`. Messages name the rule and the next step, never page content.

## 7. Acceptance

| Rule | Test |
|---|---|
| BT-1, BT-7 | `launcher-off.test.js`: off, plugin gone, run file missing or readable by others, process id used again by another process |
| BT-2 to BT-6, BT-10 | `launcher-args.test.js`; `live/bypass.live.js`, `live/sandbox.live.js`, `live/local-file.live.js` |
| BT-11 to BT-17 | `net-rules.test.js`, `proxy-hostile.test.js` (WebSocket case included) |
| BT-18 to BT-21, BT-23 | `guard-always-on.test.js`, `guard-tools.test.js`, `guard-args.test.js`, `guard-output-folder.test.js`, `live/guard.live.js`, `live/download.live.js` |
| BT-22 | `guard-test-session.test.js` (child of a marked Session; parent that receives the result of a marked child), `live/injection.live.js` |
| BT-24 to BT-27 | `skill.test.js`, `report.test.js`; live run on an app with three planted faults |
| BT-28 | `preview-server.test.js` (only versions that were asked for), `tool-scope.test.js` (id of another workspace) |

## 8. State ownership

Searches and results: [threat model, section 9](../threat-model.md#9-state-ownership).

| Concept | Single owner | Interface | Equivalents found | Second owner |
|---|---|---|---|---|
| Preview address, filter port | C6, C7, memory | Run file written by C8 | none | none |
| Filter decisions shown in the status view | C7, memory, 200 entries | Read by `src/status.js` | none | none |
| Test mark | C8, memory | Guard only | none | none |
| Provider's files | The provider, in the workspace | C8 checks the folder | none: the plugin has no folder for them | none |
| Reports | C1 | C9 writes through C1 | none | none |

## 9. Open before approval

Flags and sandbox in Chromium (V5, V6); DSH ports (V9); downloads (V15); how the user picks the test setup (V8, OD-6); program calls on 0.4.0-rc.2; the mark after a resume; how C9 receives a picture from a result; the action of BT-28; how the guard sees that a result comes from a marked child (BT-22).
