# Retrospective: wave W6 (links and release)

Status: written on 2027-01-02, at the end of the wave. [Plan](../plan.md) · [Docs index](../README.md) · [Wave 4](wave-4.md)

**Result.** WP-61: the [guide](../../artifacts.md), and links with the plugins Claude Sessions and Delegation Models. WP-62: an [acceptance table](../acceptance.md) kept true by a test, size and speed figures, and the final review. WP-63: the [sheet for the live check](../live-check.md), prepared and not done. W5 (desktop) is not part of this release.

**What ran.** Local tests of all four plugins on Node 24, and of the two changed most on Node 22 too. The commands of the guide on real DSH 0.2.2-rc.5 and 0.4.0-rc.2, with a stand-in browser.

**Not run.** The live suite with a real browser, last run at the end of W4; of the files that run, only the tab has changed since. The live check, the owner's server, Safari, a real model, the tab in a browser.

**What the final review found.** 3 Medium and 5 Low, all fixed. A second reader checked the fixes: no High or Medium, 5 Low, all in documents. The lead fixed these; that last text had no further reading.

| Bug class | Where | Rule for later packages |
|---|---|---|
| Text that the host reads, not the model: a page's error could name another Session, and DSH would add it to the message | `harmless` in `client.js` | For text that enters a message, list what the host itself scans for, not only marks for a model |
| A deletion that is right for one user in a block that all paste | live check, step 9 | One block, one decision. What cannot be undone stands alone, after its condition |
| Advice in one guide opens what another part keeps shut | visual check in the test folder | Read each example against the walls of the other plugins |
| A test passes on the developer's Node and fails on the host's | permission test of Claude Sessions: Node 24 refuses every `fsync` under its permission model | Run each suite on the Node version that the host uses |
| Status words that stay behind the evidence | threat model, page specification | The wave that measures also changes the sentences that say "not measured" |

**What made it smaller.** The acceptance test caught two wrong rows while this wave was being finished.
