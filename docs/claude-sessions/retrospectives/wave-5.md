# Retrospective: wave W5 (tools, approval and gates)

Status: Implemented. Written on 2026-12-31, at the end of the wave. [Plan](../plan.md) · [Docs index](../README.md)

**Result.** WP-40, 41, 50, 51 and 52: list, preview, links and import as tools, the approval by the user, the enforcement of project rules, and three gates
that are off by default. This is the first wave that a user can try.

**What the reviews found.** No Critical or High. Round 1: 11 Medium, about 18 Low. Round 2: pass. The release pass over the whole plugin found one more
Medium here, and the rounds on the permission rules one in `policy.js`. Both are fixed and checked again.

| Bug class | Where | Rule for later packages |
|---|---|---|
| An approval that covers less than what is written | `tree.js` | Every file whose text is used is in the key and in the last comparison |
| Text of a transcript that can push the facts out of the question | approval text | Facts of the plugin first; names quoted, capped and with visible spaces |
| A service read once at the start | `workingDirectory`, `agents` | Look a service up at each use |
| A setting with a mistake that reads as off | gates | A form that is not understood blocks, and is reported |
| A path folded before its links are followed | `policy.js` | Ask the system about the path as it was written |

**What worked.** A release pass over all modules found what the pass for each group could not see.

**What to change.** One commit was pushed with a failing test, because the command did not stop at the failure. Read the result of the tests before a commit.

**Measured cost.** About 0.9 M tokens to build, 1.4 M for fixes and 1.5 M for reviews.
