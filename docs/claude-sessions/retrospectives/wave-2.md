# Retrospective: wave W2 (pipeline)

Status: Implemented. Written on 2026-12-31, after the wave, from the commit history, pull request #2 and its fix commits. [Plan](../plan.md) · [Docs index](../README.md)

**Result.** WP-10 to WP-14 merged on 2026-12-21 (`cbf60e7`, pull request #2). 370 tests at the merge, run again on 2026-12-31 with the same result.

**What the reviews found.** Security pass: 1 High, 3 Medium, 1 Low. Fixed in `03482e3` and `1ccb531`.

| Bug class | Where | Rule for later packages |
|---|---|---|
| Collections that grow with the input | `reader.js` | Every map, set and list fed by a transcript or a project has a cap and a test at the cap |
| Untrusted text on a side path without masking | titles in `normalize.js` | Titles, names and labels pass the same redaction and cleaning as bodies |
| Tool names passed on as they came | `normalize.js` | A name from a transcript is shown only after the charset check |
| A code used before it is registered | `codes.js` | Register the code in the same commit that returns it |

**Carried forward.** The generator writes lines far shorter than real ones, so the 450 MB run meets the default node limit (plan section 14, WP-46). Scenario G18 does not reach the budget (same section). Markers V1 and V7 need real transcripts, on the owner's side.

**Precedents for W3.** `store-fs.js` for every read, `normalize.js` for text cleaning, `store.js` (`relatedIndex`) for the graph.

**Measured cost.** Tokens and time per package were not recorded, so no figure is given. One review round and one fix verification.
