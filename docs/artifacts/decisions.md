# Decision records: @fesmazz/dsh-artifacts

Status: Draft for review (WP-00), 2027-01-01. [Index](README.md) · [Architecture](architecture.md)

## Owner decisions

| Id | Decision | State |
|---|---|---|
| OD-1 | Build an own plugin; do not depend on `dsh-artifact` | Decided 2027-01-01 |
| OD-2 | Pages first, then browser testing, then computer testing | Decided 2027-01-01 |
| OD-5 | One chart library first; others on demand | Decided 2027-01-01; library proposed in DR-08 |
| OD-7 | The live target is the DSH version in use | Decided 2027-01-01; the number is still to confirm |
| OD-9 | Only the user deletes; a full store refuses | Decided 2027-01-01 |
| OD-3 | The test browser reaches only the addresses that the user lists; both lists are empty at the start | Decided 2027-01-02 |
| OD-4 | Without Chromium's sandbox the browser part refuses; there is no setting against it | Decided 2027-01-02 |
| OD-6 | Browser tools work only in a separate setup without a terminal | Decided 2027-01-02; built as a DSH profile of its own (DR-14) |
| OD-8 | Computer testing after the trial | Open. The [trial](evidence/desktop-trial.md) is done and meets the plan's measure for a "go" with a container without root rights |

## Design decisions

DR-01 to DR-13 and DR-15 were proposed in WP-00. DR-14 is new text, and DR-16 to DR-18 are new, with WP-41; they hold when its review passes.

| Id | Decision | Consequences |
|---|---|---|
| DR-01 | Artifacts are own files under `$DSH_HOME/dsh-artifacts/`, not `ctx.storageDomain` (V2) | Pages are not held in memory; locking and crash handling are ours |
| DR-02 | One store lock for every write and cleanup, and one commit point: for a new artifact the rename of its finished folder, for a change the replacement of `meta.json` | A stop never damages the old version and never leaves half an artifact; writes wait for each other |
| DR-03 | A version never changes after it is written; restore makes a new one | History stays true; 50 versions can fill up, then a new artifact is needed |
| DR-04 | The workspace of an artifact is the real path of the directory in the Session header | Changing the directory in a Session does not widen the scope; a Session in a worktree has its own list |
| DR-05 | Two frames, with the policy in headers and document, and `sandbox` on both frames | One document for route, preview and download; a download has fewer protections and says so |
| DR-06 | The host decides from the browser's name whether a page is shown; the list of passed engines starts empty | No page appears before WP-02 has a result, also by a direct link. The name can be forged, but only by the user's own browser |
| DR-07 | Errors enter the chat as a quote in the draft, never by a host route (V3) | Two user acts before the agent reads them; no route can start a model turn |
| DR-08 | Chart.js is the first shelf library (V13) | MIT, one file to check; drawn on a canvas, so a page should also give the numbers as text or a table |
| DR-09 | The tab re-reads on signals, plus a 5-second check only while it is visible and the Session runs (V4) | No constant polling; a change by another Session shows at the next signal |
| DR-10 | The tab never opens by itself; a card in the chat opens it | The chat is never covered without a press |
| DR-11 | Expected failures are answers with a code, not exceptions | The agent can react; the part never stops a Session |
| DR-12 | Openness is stated, never implied: a way out is closed only with a recorded run for that engine | No page in an engine without a run; tab and guide name the open ways |
| DR-13 | The guard denies every `filename` and every non-empty `paths` of the browser provider | No upload test in the first version; pictures reach a report from the provider's own folder, by the image rules AS-1 to AS-5; the plugin has no folder for files of the test browser |
| DR-14 | Tests run in a DSH profile and process of their own; there the guard holds every call to one list (BT-22). In place of a mark on single Sessions | Nothing has to follow children, programs or results. The user starts a second DSH on another port; its Sessions and storage are kept apart; to write code the user goes back to the usual DSH |
| DR-15 | The browser part fails closed: no sandbox, no filter, no start script, a linked output folder or an unknown DSH port means no browser | Setup faults stop tests, never ordinary work |
| DR-16 | Tests use a folder of their own, because nothing switches downloads off (BT-32, BT-33) | Files named by a tested page never land in a project. An artifact made in a project folder cannot be previewed by a test (TL-2) |
| DR-17 | The switch in one of DSH's own profiles does not start the browser part (BT-31) | A mistake in the settings takes no tool from the normal Sessions |
| DR-18 | Linux only, and a self-check at each start | The status says before the first test whether browser and sandbox work |
