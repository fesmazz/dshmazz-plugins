# Retrospective: wave W2 (artifacts in the harness)

Status: written on 2027-01-01, at the end of the wave. [Plan](../plan.md) · [Docs index](../README.md) · [Wave 1](wave-1.md)

**Result.** WP-20 to WP-23: page document, tool `artifact`, routes, tab and chat card. The list of proven browser engines is empty, so **no page is shown**: milestone M1 waits for the frame proof on a computer and a phone. An agent can already create, change, read and list; the user can see the code, restore, delete and download.

**What ran.** 360 tests on fakes. On real DSH 0.2.2-rc.5 and 0.4.0-rc.2, without a browser: the tool, every route, the login, the refusals, and the client file in the page of DSH. **Not run:** the tab in a browser, at any width; the live frame cases are not written.

**What the reviews found.** No Critical or High. Round 1: security 1 Medium and 4 Low, quality 5 Medium and 7 Low. Round 2: security passed; quality 1 Medium (fixed, with a test) and 3 Low.

| Bug class | Where | Rule for later packages |
|---|---|---|
| A safety mark that only one of two readers sees | `src/tool.js`, value against text | Put it into the value too: a program gets the value, not the text |
| An answer that comes late and wins | `client.js`, versions | Number the questions; only the last one counts |
| A change marked as seen before it was read | `client.js`, change number | Store it after the reads succeeded |
| A focus that moves later than the press | `client.js`, restore | At once or not at all; leave it where the user went |
| One long block that stops all Sessions | `src/tool.js`, replacements | Give way between steps and look at the stop signal |

**What to read before the next packages.** `test/client-routes.test.js` joins the tab to the real routes; `test/helpers/proof.js` shows what an entry in the engine list needs.

**Follow-up.** When the frame proof exists: enter the results, fill the engine list under EN-5, write the live cases, walk the tab at 390 and 1280 px. The card shows the tool's message in English only; translate by code later.

**Accepted Low.** After a failed restore followed by a failed read, "Try again" reads and does not restore. Two lines of the fix have no failing test.

**Measured cost.** Agents only: about 1.9 M tokens (0.73 M to build, 0.33 M for fixes, 0.87 M for reviews).
