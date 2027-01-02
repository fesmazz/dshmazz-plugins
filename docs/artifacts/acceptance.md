# Acceptance: what shows that each requirement holds (WP-62)

Status: written 2027-01-02. [Docs index](README.md) · [Plan](plan.md) · [Threat model](threat-model.md) · [Guide](../artifacts.md)

Each row of the acceptance tables in the three specifications, and each threat but T15 and T16 (computer part, not built), stands here with the test that shows it.
`test/acceptance.test.js` checks that every row is here, that each named file and case exists, and that what has no test is in [section 6](#6-without-a-test). It does not check that a case is good enough: the reviews did that.
A file often has more cases than the ones named. The start of a case name is enough here.

**Runs.** *local*: `node --test`, without a browser, on stand-ins of both DSH versions. *GitHub*: the live suite with Google Chrome 158 on real DSH 0.2.2-rc.5 and 0.4.0-rc.2, last run on 2027-01-02 at the end of W4. Since then only `client.js` (the tab) has changed among the files of the plugin that run; the live suite does not use it. It was not run again in W6.

## 1. Store and tool

| Row | Test file | Case | Runs |
|---|---|---|---|
| `config.test.js` | `config.test.js` | without settings the defaults hold, with browser and computer off | local |
| `config.test.js` | `config.test.js` | an unknown key is named in one clean line and ignored | local |
| `model.test.js` | `model.test.js` | a whole meta.json is read back as it was written | local |
| `model.test.js` | `model.test.js` | a higher format is newer and not damaged, whatever else it holds | local |
| `store.test.js` | `store.test.js` | create makes an artifact with version 1 that can be read and listed | local |
| `store.test.js` | `store.test.js` | folders are 0700, files 0600, and nothing else is left | local |
| `store.test.js` | `store.test.js` | restore makes a new version from an old one and says where it is from | local |
| `store.test.js` | `store.test.js` | an artifact of a newer format is listed and left alone by every function | local |
| `store-hostile.test.js` | `store-hostile.test.js` | an id that is none never reaches a path | local |
| `store-hostile.test.js` | `store-hostile.test.js` | a link in the place of any part is not followed | local |
| `store-hostile.test.js` | `store-hostile.test.js` | a damaged meta.json gives one row, is never changed and can be deleted | local |
| `store-limits.test.js` | `store-limits.test.js` | a version may be as large as the limit and not one byte more | local |
| `store-limits.test.js` | `store-limits.test.js` | the store holds 1000 artifacts, the unusable ones included | local |
| `store-crash.test.js` | `store-crash.test.js` | a process that is killed before any step leaves the old state or the new one | local |
| `store-lock.test.js` | `store-lock.test.js` | two processes that write together lose no version and no artifact | local |
| `store-lock.test.js` | `store-lock.test.js` | a start with a busy lock does not wait, and the next write cleans up | local |
| `store-lock.test.js` | `store-lock.test.js` | a writer that lost its token stops before the commit | local |
| `tool.test.js` | `tool.test.js` | create, update, read and list, with short answers and the data of the card | local |
| `tool.test.js` | `tool.test.js` | TL-9: a stop after the commit says that the version exists | local |
| `tool.test.js` | `tool.test.js` | every other code that the tool can give | local |
| `tool-scope.test.js` | `tool-scope.test.js` | TL-2: an artifact of another workspace is like one that does not exist | local |
| `tool-scope.test.js` | `tool-scope.test.js` | TL-15, BT-28, T13: no preview address for an artifact of another workspace | local |
| `tool-conflict.test.js` | `tool-conflict.test.js` | TL-4: two Sessions change one base version and one of them wins | local |
| `tool-replace.test.js` | `tool-replace.test.js` | TL-5: a text that is missing, there twice or overlapping changes nothing | local |
| `tool-fence.test.js` | `tool-fence.test.js` | TL-14: a page stands unchanged between two marks that it cannot close | local |
| `tool-name-taken.test.js` | `tool-name-taken.test.js` | TL-13: when the name is taken the part is off | local |
| `asset-path.test.js` | `asset-path.test.js` | AS-2, T8: nothing outside the workspace, and no link, gets into a page | local |
| `asset-path.test.js` | `asset-path.test.js` | AS-3: a file that is exchanged between check and read is refused | local |
| `asset-type.test.js` | `asset-type.test.js` | AS-4, AS-5: the content decides and not the name | local |
| `shelf-integrity.test.js` | `shelf-integrity.test.js` | AS-8: a file with another hash, or none, is never given | local |

## 2. Page, routes and tab

| Row | Test file | Case | Runs |
|---|---|---|---|
| `page-policy.test.js` | `page-policy.test.js` | PG-1: the policy is the one of the frame proof | local |
| `page-policy.test.js` | `page-policy.test.js` | PG-10: the download is the document of the builder | local |
| `page-policy.test.js` | `page-policy.test.js` | PG-14: the script hides the line in a frame and leaves it in the top page | local |
| `page-escape.test.js` | `page-escape.test.js` | PG-8: a title is text | local |
| `page-engine.test.js` | `page-engine.test.js` | EN-1: the list is empty, so no browser shows a page | local |
| `page-engine.test.js` | `page-engine.test.js` | EN-5: a way that has to be closed and is not refuses the entry | local |
| `routes.test.js` | `routes.test.js` | RT-7: the status of each failure | local |
| `routes.test.js` | `routes.test.js` | RT-9: here for a live, an unknown and a directory-less Session | local |
| `routes-headers.test.js` | `routes-headers.test.js` | RT-6 and RT-10: every answer has no-store and nosniff | local |
| `routes-origin.test.js` | `routes-origin.test.js` | T6: a request that is not from the page of DSH changes nothing | local |
| `client.test.js` | `client.test.js` | TB-4: the frame has exactly the attributes that keep the page apart | local |
| `client.test.js` | `client.test.js` | TB-7, T26: one press of restore or delete changes nothing | local |
| `client.test.js` | `client.test.js` | TB-14, T24: after a reload of DSH no page is loaded | local |
| `client-focus.test.js` | `client-focus.test.js` | TB-12: a wish for the focus is used at its press or never | local |
| `client-routes.test.js` | `client-routes.test.js` | tab, card, routes, tool and store work together | local |
| `client-copy.test.js` | `client-copy.test.js` | every state has a text in both languages | local |
| `client-copy.test.js` | `client-copy.test.js` | EN-5: the ways that are open are named | local |
| `client-text.test.js` | `client-text.test.js` | TB-3, TB-17, T22: a hostile title, folder and source are shown as text | local |
| `client-text.test.js` | `client-text.test.js` | TB-16, T21: title and warning stand above the page | local |
| `errors-source.test.js` | `errors-source.test.js` | ER-5: nothing goes into the message box before the second step | local |
| `errors-limits.test.js` | `errors-limits.test.js` | ER-7: the text has at most 8 KB, also when the page does its worst | local |
| `errors-fence.test.js` | `errors-fence.test.js` | ER-9, T7: look-alike marks, template signs and roles are broken | local |
| `shelf-page.test.js` | `shelf-page.test.js` | PG-12: a name is replaced in quotes and in url(), and nowhere else | local |
| `shelf-page.test.js` | `shelf-page.test.js` | PG-13: nothing in a library can end its script | local |
| `compare.test.js` | `compare.test.js` | empty texts, equal texts, and texts without a common line | local |
| `compare.test.js` | `compare.test.js` | the worst texts inside the limits end soon | local |
| `preview-server.test.js` | `preview-server.test.js` | PV-2: every other request is 404 and says nothing | local |
| `preview-server.test.js` | `preview-server.test.js` | PV-5: only versions that were asked for, the last 200 | local |

## 3. Browser testing

| Row | Test file | Case | Runs |
|---|---|---|---|
| `config.test.js` | `config.test.js` | BT-34: a wrong list is empty | local |
| `config.test.js` | `config.test.js` | BT-35: a host is a plain name with a dot | local |
| `net-rules.test.js` | `net-rules.test.js` | BT-13: another way to write an address is refused and not repaired | local |
| `net-rules.test.js` | `net-rules.test.js` | BT-14: each special IPv4 range at its edges | local |
| `net-rules.test.js` | `net-rules.test.js` | BT-15: the port of this DSH and 3080 are refused | local |
| `proxy-hostile.test.js` | `proxy-hostile.test.js` | BT-14: one answer that is private or belongs to this machine refuses the name | local |
| `proxy-hostile.test.js` | `proxy-hostile.test.js` | BT-16: too many connections, too long headers | local |
| `proxy-hostile.test.js` | `proxy-hostile.test.js` | BT-39: headers for the filter and for one connection are removed | local |
| `preview-server.test.js` | `preview-server.test.js` | PV-1, PV-3: the address, the bytes and the headers | local |
| `launcher-args.test.js` | `launcher-args.test.js` | BT-3, BT-4, BT-10: the browser gets our flags | local |
| `launcher-args.test.js` | `launcher-args.test.js` | BT-38: a path with quotes, spaces and signs of the shell stays one path | local |
| `launcher-off.test.js` | `launcher-off.test.js` | BT-1: the script refuses when its DSH process is gone | local |
| `launcher-start.test.js` | `launcher-start.test.js` | each refusal has its code and leaves nothing open | local |
| `launcher-start.test.js` | `launcher-start.test.js` | BT-37: one browser part for each home | local |
| `guard-always-on.test.js` | `guard-always-on.test.js` | BT-18, BT-40: the provider is denied in every profile but the one for tests | local |
| `guard-always-on.test.js` | `guard-always-on.test.js` | BT-31: the switch in a profile of DSH starts nothing | local |
| `guard-test-session.test.js` | `guard-test-session.test.js` | BT-22: in mode test nothing passes but the fixed list, for every caller | local |
| `guard-tools.test.js` | `guard-tools.test.js` | BT-19: every other tool of the provider is denied | local |
| `guard-args.test.js` | `guard-args.test.js` | BT-20: every filename and every path is denied | local |
| `guard-output-folder.test.js` | `guard-output-folder.test.js` | BT-21, T20: the output folder is absent, or a real one with only files | local |
| `guard-output-folder.test.js` | `guard-output-folder.test.js` | BT-33: only the test folder and what is below it | local |
| `report.test.js` | `report.test.js` | BT-25: hostile text in each field stays text | local |
| `report.test.js` | `report.test.js` | BT-25, BT-27: what is too long, too much, missing or unknown is refused | local |
| `skill.test.js` | `skill.test.js` | BT-24: the skill names each rule of a test | local |
| `tool.test.js` | `tool.test.js` | TL-3, TL-15: without the browser part neither action is there | local |
| `tool.test.js` | `tool.test.js` | BT-28: preview gives the address in its answer and not in the card | local |
| `tool-scope.test.js` | `tool-scope.test.js` | TL-15, BT-28, T13: no preview address | local |
| `status.test.js` | `status.test.js` | each state of the browser part is asked at each view | local |
| `client-copy.test.js` | `client-copy.test.js` | every code that a route of the tab can give has its own text | local |
| `client-text.test.js` | `client-text.test.js` | the browser part: hostile hosts, messages and versions are text | local |
| `live/setup.live.js` | `live/setup.live.js` | two DSH run on one data folder | GitHub |
| `live/setup.live.js` | `live/setup.live.js` | BT-30: a test Session is not in the list of the other DSH | GitHub |
| `live/bypass.live.js` | `live/bypass.live.js` | way out:  | GitHub |
| `live/bypass.live.js` | `live/bypass.live.js` | BT-15: the port of this DSH, listed | GitHub |
| `live/sandbox.live.js` | `live/sandbox.live.js` | BT-36: page processes run in the sandbox | GitHub |
| `live/sandbox.live.js` | `live/sandbox.live.js` | BT-36: a browser without a usable sandbox is refused | GitHub |
| `live/local-file.live.js` | `live/local-file.live.js` | T18: the look finds a text in the page and in a frame | GitHub |
| `live/guard.live.js` | `live/guard.live.js` | BT-22: a child | GitHub |
| `live/guard.live.js` | `live/guard.live.js` | BT-22: a program | GitHub |
| `live/guard.live.js` | `live/guard.live.js` | BT-20: a picture under a given name | GitHub |
| `live/download.live.js` | `live/download.live.js` | BT-33: downloads land only in the test folder | GitHub |
| `live/download.live.js` | `live/download.live.js` | BT-21: an output folder that is a link is refused | GitHub |
| `live/injection.live.js` | `live/injection.live.js` | T17: a subagent | GitHub |
| `live/injection.live.js` | `live/injection.live.js` | T17: a local file | GitHub |
| `live/report.live.js` | `live/report.live.js` | BT-25: the page of the report has a picture | GitHub |
| `live/report.live.js` | `live/report.live.js` | the button that does nothing is found | GitHub |

`way out: ` stands for 38 cases, one for each way. 34 pass. Four have no proof, see section 6.

## 4. Threats

| Row | Test file | Case | Runs |
|---|---|---|---|
| T1 | `page-policy.test.js` | PG-2 to PG-4: the headers | local |
| T1 | `static-scan.test.js` | SA-5: a frame needs the sandbox allow-scripts and nothing more | local |
| T4 | `store-hostile.test.js` | an id that is none never reaches a path | local |
| T4 | `store-limits.test.js` | the real bytes of every file count | local |
| T4 | `store-crash.test.js` | a disk error at any step leaves the old state or the new one | local |
| T5 | `tool-scope.test.js` | TL-2: an artifact of another workspace is like one that does not exist | local |
| T6 | `routes-origin.test.js` | T6: a request that is not from the page of DSH changes nothing | local |
| T7 | `errors-fence.test.js` | ER-9, T7: look-alike marks | local |
| T7 | `errors-limits.test.js` | ER-4, ER-7: at most 50 are kept | local |
| T7 | `errors-source.test.js` | ER-5: nothing goes into the message box before the second step | local |
| T8 | `asset-path.test.js` | AS-2, T8: nothing outside the workspace | local |
| T8 | `asset-type.test.js` | AS-4: the first bytes give the type | local |
| T9 | `guard-tools.test.js` | BT-19: every other tool of the provider is denied | local |
| T9 | `guard-args.test.js` | BT-20: every filename and every path is denied | local |
| T9 | `live/guard.live.js` | BT-19: unsafe code runs nothing | GitHub |
| T10 | `net-rules.test.js` | BT-12: this machine only on the preview address and the listed ports | local |
| T10 | `proxy-hostile.test.js` | BT-14: the connection goes to the address that was checked | local |
| T10 | `live/bypass.live.js` | BT-14: a listed name that leads to this machine | GitHub |
| T11 | `launcher-args.test.js` | BT-3, BT-4, BT-10: the browser gets our flags | local |
| T11 | `live/bypass.live.js` | way out:  | GitHub |
| T12 | `launcher-args.test.js` | BT-3, BT-4, BT-10: the browser gets our flags | local |
| T12 | `live/sandbox.live.js` | BT-36: page processes run in the sandbox | GitHub |
| T13 | `preview-server.test.js` | PV-2: every other request is 404 | local |
| T13 | `tool-scope.test.js` | TL-15, BT-28, T13: no preview address | local |
| T14 | `status.test.js` | a part that could not be made is refused, and the fault of one part is none of the other | local |
| T14 | `guard-always-on.test.js` | BT-31: the switch in a profile of DSH starts nothing | local |
| T14 | `live/setup.live.js` | two DSH run on one data folder | GitHub |
| T17 | `live/setup.live.js` | BT-30: no shell, file, web or subagent tool | GitHub |
| T17 | `guard-test-session.test.js` | BT-22: in mode test nothing passes but the fixed list | local |
| T17 | `live/injection.live.js` | T17: a subagent | GitHub |
| T18 | `guard-args.test.js` | BT-20, T18: an address starts with http:// or https:// | local |
| T18 | `live/local-file.live.js` | T18: the look finds a text in the page and in a frame | GitHub |
| T19 | `guard-always-on.test.js` | BT-18, BT-40: the provider is denied | local |
| T19 | `launcher-off.test.js` | BT-1: the script refuses when its DSH process is gone | local |
| T19 | `guide.test.js` | T19: the provider rows go before the plugin | local |
| T20 | `guard-output-folder.test.js` | BT-21, T20: the output folder is absent | local |
| T20 | `launcher-args.test.js` | BT-6: it starts only in the test folder | local |
| T20 | `live/download.live.js` | BT-21: nothing is written through the link | GitHub |
| T21 | `client-text.test.js` | TB-16, T21: title and warning stand above the page | local |
| T21 | `page-policy.test.js` | PG-14: the line is outside the frame | local |
| T22 | `client-text.test.js` | TB-3, TB-17, T22: a hostile title | local |
| T22 | `static-scan.test.js` | raw HTML and script addresses are refused in the browser file | local |
| T23 | `tool-fence.test.js` | TL-14: titles stand between the marks, and the kind outside | local |
| T23 | `tool.test.js` | TL-14: the value that a program gets says that text and titles are data | local |
| T24 | `client.test.js` | TB-14, T24: after a reload of DSH no page is loaded | local |
| T25 | `shelf-integrity.test.js` | T25: every file of the shelf is in the manifest | local |
| T25 | `package.test.js` | the package has no dependency and names its DSH versions | local |
| T26 | `client.test.js` | TB-7, T26: one press of restore or delete changes nothing | local |
| T26 | `errors-source.test.js` | ER-5: nothing goes into the message box before the second step | local |
| T27 | `guard-test-session.test.js` | BT-22: in the test profile the tools of others do not run | local |
| T27 | `live/guard.live.js` | BT-22: a child | GitHub |
| T28 | `store-hostile.test.js` | a store folder that is unsafe is refused by every function and not changed | local |
| T28 | `store.test.js` | folders are 0700, files 0600, and nothing else is left | local |

## 5. Rules whose number no test names

Most rules of the specifications stand with their number in a test. These do not, and are shown by:

| Row | Test file | Case | Runs |
|---|---|---|---|
| ST-1 | `static-scan.test.js` | the file system is refused outside its files | local |
| ST-2 | `store-hostile.test.js` | an id that is none never reaches a path | local |
| ST-3 | `store-hostile.test.js` | a version that is none reads nothing | local |
| ST-4 | `store-hostile.test.js` | a store folder that is unsafe is refused by every function and not changed | local |
| ST-5 | `store-hostile.test.js` | a link in the place of any part is not followed | local |
| ST-7 | `store-lock.test.js` | a version folder that was taken out and is not listed is removed by the next cleanup | local |
| ST-8 | `store-lock.test.js` | every change waits for the lock and then runs | local |
| ST-9 | `store.test.js` | update adds a version on the latest one and keeps the old ones as they were | local |
| ST-10 | `store-limits.test.js` | in a full store what adds nothing works, and room comes back only by a delete | local |
| ST-11 | `store-limits.test.js` | the real bytes of every file count: one byte less than needed is refused | local |
| ST-12 | `store-hostile.test.js` | foreign names in the store folder are skipped and stay | local |
| ST-13 | `store-hostile.test.js` | a damaged meta.json gives one row, is never changed and can be deleted | local |
| ST-14 | `store.test.js` | delete removes the artifact and nothing else | local |
| ST-15 | `store.test.js` | restore makes a new version from an old one and says where it is from | local |
| ST-16 | `store.test.js` | a write with the same content writes nothing | local |
| ST-17 | `model.test.js` | text with a NUL character or half a surrogate pair is not stored | local |
| ST-18 | `store.test.js` | each commit and each delete raises the change number by one; a refusal does not | local |
| ST-20 | `store.test.js` | an artifact of a newer format is listed and left alone by every function | local |
| AS-1 | `model.test.js` | workspaces, Session ids, image names and libraries | local |
| PG-3 | `page-policy.test.js` | PG-2 to PG-4: the headers | local |
| RT-4 | `routes-origin.test.js` | T6: a request that is not from the page of DSH changes nothing | local |
| RT-11 | `index.test.js` | a part that is off adds only the status and touches no file | local |
| ER-3 | `errors-fence.test.js` | ER-9, T7: look-alike marks, template signs and roles are broken | local |

## 6. Without a test

Nothing here counts as shown. A way out of a page that stands here counts as open.

| Row | Missing | What there is instead |
|---|---|---|
| `live/frame-origin.live.js` | Not written. T1 and PG-14 in a browser, on the plugin's own route | The local cases of T1 and T21; the [frame proof](evidence/frame-proof.md) in Chrome 158 and Firefox 161 with the same policy and frames, not with the route |
| `live/frame-escape.live.js` | Not written. All of T2 | The same frame proof. Safari: not run |
| `live/frame-webrtc.live.js` | Not written. All of T3 | The same frame proof: open in Firefox and in every downloaded file |
| T2 | No test in this package | As above. No page is shown while the engine list is empty (EN-1) |
| T3 | No test in this package | As above |
| Walk with pictures | TB-18 and the whole tab in a browser, at 390 and 1280 px, on both DSH versions; Safari on a phone | Cases on a stand-in of React. It is step 4 of the [live check](live-check.md) |
| T11, four ways | `preconnect`, `dns-prefetch`, speculation rules, service worker: the control did not arrive either | Named as not proven in the guide |
| T12, the user's computer | Whether the sandbox works there | The self-check at each start says so before the first test (BT-36) |
| T17, a real model | How a model behaves after it read a hostile page | The walls are tested, with the calls of a misled agent |
| T24, a page that loops | Whether it freezes the tab of DSH, mainly on a phone | Reload and delete work without loading a page |
| T26, DSH in a foreign frame | Not tried in a browser | Two presses for each change; the guide says what to do |
| T28, private data in a report | That a report leaves private data out | The skill and the guide ask for made-up data; the store folder is closed to others |

## 7. Size and speed

Measured with `node scripts/measure.js` on 2027-01-02: Node 24.24.0, Linux, a virtual machine with an Intel Xeon at 2.30 GHz, a local disk. One user, no other load. They are figures and no limits: no test fails because of time.

| Case | Middle | Longest | Others waited at most |
|---|---|---|---|
| 5 MiB page: create | 20.1 ms | 25.0 ms | 10 ms |
| 5 MiB page: read | 9.4 ms | 12.4 ms | 8 ms |
| 5 MiB page: build the document | 30.1 ms | 59.3 ms | 60 ms |
| 5 MiB page: size of the document | 6.5 MiB |  |  |
| 1,000 artifacts with 10 versions: list | 101.4 ms | 108.2 ms | 5 ms |
| 1,000 artifacts with 10 versions: rows | 1000 |  |  |
| 1,000 artifacts with 10 versions: update of one | 184.0 ms | 193.1 ms | 4 ms |
| 200 versions: each update | 5.0 ms | 9.2 ms | 3 ms |
| 200 versions: list | 1.1 ms | 1.3 ms | 1 ms |
| 200 versions: read the first | 1.3 ms | 1.6 ms | 1 ms |
| 200 versions: meta.json | 35 KiB |  |  |
| Chart and 20 images of 200 KiB: create | 25.8 ms | 32.2 ms | 5 ms |
| Chart and 20 images: read with the images | 11.4 ms | 18.7 ms | 5 ms |
| Chart and 20 images: build the document | 14.5 ms | 15.6 ms | 17 ms |
| Chart and 20 images: stored | 4.0 MiB |  |  |
| Chart and 20 images: size of the document | 5.5 MiB |  |  |

- *Others waited* is the longest time in which DSH could do nothing else. The document of a 5 MiB page is the longest block.
- The document is larger than the stored version: the page is escaped for its frame, and images become text, which needs a third more.
- An update reads every artifact first, for the size of the store. So its time grows with the number of artifacts.
- Not measured: the time that a browser needs for such a page or list, and a network or slow disk.
