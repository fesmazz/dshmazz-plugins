# Retrospective: waves W0 and W1 (design, contracts, store)

Status: written on 2027-01-01, at the end of W1. [Plan](../plan.md) · [Docs index](../README.md)

**Result.** Specifications, threat model, diagrams and the two proof tools (W0); package, contracts and store (WP-10 to WP-12). The plugin still adds nothing to DSH. W0 is not closed: the frame proof has no browser result yet, and the page design depends on it.

**What the reviews found.** No Critical. W0: one High and 14 Medium in round 1, 3 Medium in round 2. W1: 5 Medium and 3 Low in round 1; round 2 passed with 5 Low.

| Bug class | Where | Rule for later packages |
|---|---|---|
| A proof tool that can say "closed" without proof | `evidence/frame-proof/probe.mjs` | Every result needs a control that arrives; late, missing and mixed results count as open |
| A process that sleeps and comes back after its lock was taken | `src/store-fs.js` | Check again after every step that can wait; move aside before removing; test by stopping a writer at each step |
| A cleanup that deletes what a late writer has just saved | `src/store-fs.js` | Leaving something behind is harmless, deleting is not |
| "Unchanged" answered without looking at the disk | `src/store.js` | Verify what is stored before reporting success |
| A limit that leaves out a part | `meta.json` in the store size | Count real bytes of every file |
| A fake that is kinder than the original | `test/fakes/dsh.js` | Compare each fake with the source, refusals included |

**What worked.** The reviewer reproduced faults with stopped processes and random runs: 691 rounds with 4 to 6 writers and cleaners lost no version after the fixes, and lost 3 in 332 rounds before.

**What to read before W2.** `specs/page-and-tab.md`, `test/fakes/dsh.js`, `cleanUp()` in `src/store.js` (the plugin start must call it), and the frame proof when it exists.

**Follow-up.** In W2: a call that is stopped after the commit reaches the agent as "aborted" (TL-9). `list` took 1.9 s in an extreme store of 1,000 artifacts with 50 versions, 20 images and 50 libraries each; the tab must not poll it.

**Accepted Low.** Two cleanups suspended at once while a third process writes can lose a version; a late delete removes newer versions; the static scan does not stop deliberate hiding; the test of a root-owned data folder proves nothing when it runs as root.

**Measured cost.** Agents only: W0 about 1.6 M tokens; W1 about 1.2 M (0.41 M to build, 0.28 M for fixes, 0.47 M for reviews).
