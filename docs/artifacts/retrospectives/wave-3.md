# Retrospective: wave W3 (errors, shelf, images, compare)

Status: written on 2027-01-02, at the end of the wave. [Plan](../plan.md) · [Docs index](../README.md) · [Wave 2](wave-2.md)

**Result.** WP-30 to WP-32: page errors with a counter, a review and "Add to message"; a shelf with Chart.js 4.6.4 (MIT); images from the Session's folder; compare of two versions; the skill `write-artifact`. The list of proven engines is still empty, so no page is shown and the errors of a page have not been seen live.

**What ran.** 449 tests on fakes. On real DSH 0.2.2-rc.5 and 0.4.0-rc.2, without a browser, before the last small fixes: artifacts with a library and an image, refused images and libraries, the skill in the list. **Not run:** any browser; the relay of errors from a page to the tab; `insertQuote` from the tab.

**What the review found.** One round, pass for quality and security: 7 Low, all fixed, with a test for each change of behaviour. These fixes were not reviewed again.

| Bug class | Where | Rule for later packages |
|---|---|---|
| A check of a path and a check of the open file that can look at different things | `src/store-fs.js` | Compare the open file with the path again after the last path check |
| A failure that the agent cannot name | `src/page.js`, images | Say the name that failed and why |
| A limit in a text that another limit makes impossible | `src/tool.js` | Name the limit that applies first |
| A pattern copied almost exactly | `client.js`, role words | Test the copy with the cases of the original |

**Before the first engine is listed.** In a browser: the origin that the relay uses in a sandboxed document, the texts of blocked loads, line numbers, a chart and an image under the policy, and the tab at 390 and 1280 px.

**Accepted.** An update cannot remove an image. `srcset` lists are not replaced; the skill says so.

**Measured cost.** Agents only: about 1.2 M tokens (0.66 M to build, 0.24 M for fixes, 0.29 M for the review).
