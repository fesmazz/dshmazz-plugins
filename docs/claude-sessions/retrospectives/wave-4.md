# Retrospective: wave W4 (continuation)

Status: Implemented. Written on 2026-12-31, at the end of the wave. [Plan](../plan.md) · [Docs index](../README.md)

**Result.** WP-30 to WP-34: session ids and markers, the seed of the new Session, the import, the delivery of project instructions and the ledger of continued
sessions. No tool is registered yet, so a user cannot start an import.

**What the reviews found.** No Critical or High. Round 1: 3 Medium, about 16 Low. Round 2: 2 Medium, both in the ledger. Round 3: pass.

| Bug class | Where | Rule for later packages |
|---|---|---|
| Two modules agree with the plan but not with each other | import and ledger | A test that joins both sides, before either is reviewed |
| A rule that is lost when a parent is not loaded | grandchild agents in `deliver.js` | An unknown ancestor is treated as restricted, never as free |
| A file that is replaced while it is read looks damaged | `ledger-fs.js` | Read again before any judgement; test with two real processes |
| A fix that is stricter than the system allows | permissions of the data folder | Try a fix with the usual settings of a machine |

**What worked.** One reviewer used real processes that write and read at the same time. That showed a fault that no test with fakes could show.

**Carried forward.** One DSH process for each data folder is a stated limit.

**Measured cost.** About 1.6 M tokens to build, 0.9 M for fixes and 1.4 M for reviews, in three rounds.
