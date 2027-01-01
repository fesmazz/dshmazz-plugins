# Retrospective: wave W1 (contracts)

Status: Implemented. Written on 2026-12-31, after the wave, from the commit history, pull request #1 and its fix commits. [Plan](../plan.md) · [Docs index](../README.md)

**Result.** WP-01 to WP-08 merged on 2026-12-21 (`0954cf8`, pull request #1). 210 tests at the merge.

**What the reviews found.** Security pass: 0 Critical, 0 High, 2 Medium, 5 Low. Fixed in `7a8e7a5`.

| Bug class | Where | Rule for later packages |
|---|---|---|
| A static scanner that misses a way in | `test/helpers/static-scan.js` | Each scanner has a negative control for every form it claims to catch |
| Paths accepted without normalizing root and home | `config.js`, `model.js` | Normalize first, compare after, refuse on doubt |
| Text that looks like a role or a fence | `fence.js` | New delimiters go in the fence tests, never in a caller |
| A zero budget that switched a check off | `redact.js` | Zero and missing limits fail closed |

**Carried forward.** The ledger path is checked again at write time (WP-34). The fakes are more lenient than DSH about surface ordering.

**Measured cost.** Tokens and time per package were not recorded, so no figure is given. One review round and one fix verification.
