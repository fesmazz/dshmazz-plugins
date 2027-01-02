# Retrospective: wave W4 (browser testing)

Status: written on 2027-01-02, at the end of the wave. [Plan](../plan.md) · [Docs index](../README.md) · [Wave 3](wave-3.md)

**Result.** WP-40 to WP-43: a DSH profile for tests without a shell, a guard that holds every tool call of that process to a short list, a start script that keeps Chromium's sandbox, a network filter, a preview address and a test report. Off by default, Linux only. The tab still shows no page, because the list of proven engines is empty.

**What ran.** 563 local tests. The live suite on GitHub's Ubuntu 24.04 with Google Chrome, real DSH 0.2.2-rc.5 and 0.4.0-rc.2 and the shipped profile file: 122 cases pass on each, none fails, four ways out have no proof (`preconnect`, `dns-prefetch`, prefetch by speculation rules, service worker), because the unprotected page did not use them either. The three planted faults of the sample app are found, by a fixed list of steps.

**Not run.** The owner's server. A test led by a real model. Debian's Chromium, macOS. The tab in a browser. `dsh plugin add` of this package.

**What the reviews found.** Round 1: security 1 High and 1 Medium, quality 3 Medium and a few Low. Round 2: both pass, 5 Low. Four of these are fixed by the lead, without a third round; one is accepted (two extra catches in the proxy have no test of their own).

| Bug class | Where | Rule for later packages |
|---|---|---|
| A throw inside an event of a foreign connection ends the process | `src/proxy.js` | Each event handler that touches foreign data catches by itself; the test watches `uncaughtException` |
| A rule for making a thing, none for changing it | `report` and `update` | Ask of each new kind what every older action does to it |
| Ending a process is not ending its children | `src/launcher.js` | Own process group, tested with a grandchild |
| A green run without proof | `live/run.mjs` | "No proof" fails, except for a named list with its reason |
| The test machine differs from a user's machine | Chrome writable for everyone on GitHub's image | Keep the strict rule in the product; change the test machine |

**What made it smaller.** A profile of its own in place of marks on Sessions: no mark travels, so none can be lost, and test Sessions never show in a DSH that has a shell.

**Measured cost.** Agents only: about 2.4 M tokens (0.47 M specification, 0.78 M to build, 0.31 M for fixes, 0.83 M for reviews).
