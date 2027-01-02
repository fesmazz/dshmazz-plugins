# Artifacts and app testing: documentation index

Status: the plan is approved for waves W0 to W4 and W6; W5 waits for approval. How to use the plugin: [user guide](../artifacts.md). Plugin: `@fesmazz/dsh-artifacts` (`plugins/dsh-artifacts/`); W1 (package, contracts, store), W2 (tool, page document, routes, tab and card) and W3 (page errors, charts, images, compare) and W4 (browser testing) are built, reviewed and merged; W6 (guide, links, acceptance, final review) is built, reviewed and merged. No page is shown in the tab yet: that waits for the frame proof on the owner's devices.

It is meant to let an agent in DeepSeek Harness (DSH) make HTML pages that open inside the harness and keep their versions, test web apps
with a headless browser, and, if a trial succeeds, operate a separate desktop to test desktop apps.

| Document | Purpose | Status |
|---|---|---|
| [plan.md](plan.md) | Plan in waves: what DSH already has, design, security, work packages, owner decisions | Approved for W0 to W4 and W6 |
| [architecture.md](architecture.md) | Components, flows, trust boundaries, design answers, state ownership | Draft for review |
| [decisions.md](decisions.md) | Owner decisions and design decisions | Draft for review |
| [threat-model.md](threat-model.md) | Assets, actors, threats, rest risks | Draft for review |
| [specs/store-and-tool.md](specs/store-and-tool.md) | Store, tool `artifact`, settings | Draft for review; built in W1 to W3 |
| [specs/page-and-tab.md](specs/page-and-tab.md) | Page document, routes, tab, page errors | Draft for review; built in W2 and W3, pages hidden until the frame proof |
| [specs/browser-testing.md](specs/browser-testing.md) | Test browser, filter, guard, report | Approved and built in W4 |
| [specs/computer-testing.md](specs/computer-testing.md) | Separate desktop | Short draft until the trial |
| [evidence/frame-proof.md](evidence/frame-proof.md) | Which ways out of a page are closed | Chrome and Firefox on Linux done, Safari not |
| [evidence/desktop-trial.md](evidence/desktop-trial.md) | Whether an agent can operate a desktop without a screen, apart from DSH | Measured on GitHub's machines; decision open |
| [evidence/browser-proof.md](evidence/browser-proof.md) | What the browser provider does | Measured on GitHub's machines |
| [acceptance.md](acceptance.md) | The test for each requirement and threat, what has none, size and speed | Written in W6 |
| [live-check.md](live-check.md) | Sheet for the check on the owner's computer | Prepared, not done |
| [diagrams/svg/](diagrams/svg/) | Diagrams, light and dark ([sources](diagrams/src/)) | Rendered |
| [retrospectives/wave-6.md](retrospectives/wave-6.md) | What W6 taught | Written |
| [retrospectives/wave-4.md](retrospectives/wave-4.md) | What W4 taught | Written |
| [retrospectives/wave-3.md](retrospectives/wave-3.md) | What W3 taught | Written |
| [retrospectives/wave-2.md](retrospectives/wave-2.md) | What W2 taught | Written |
| [retrospectives/wave-1.md](retrospectives/wave-1.md) | What W0 and W1 taught | Written |

`Verify` marks a fact that is not yet confirmed from a primary source. Sources are cited as `deepseek-harness@<version> <path>`.

[Repository home](../../README.md) · [Adding a plugin](../adding-a-plugin.md) · [Rules](../../AGENTS.md)
