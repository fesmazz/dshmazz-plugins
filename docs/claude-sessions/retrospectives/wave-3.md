# Retrospective: wave W3 (project context)

Status: Implemented. Written on 2026-12-31, at the end of the wave. [Plan](../plan.md) · [Docs index](../README.md)

**Result.** WP-20 to WP-26: tool map, tool results, instruction files, permission rules, agents and skills, link graph, fallback text for hooks. Nothing is
registered with DSH yet. Project content can only restrict, never allow or run.

**What the reviews found.** No Critical or High. Round 1: 14 Medium, 16 Low. WP-23, the permission rules, needed six more rounds; the other packages passed in the second.

| Bug class | Where | Rule for later packages |
|---|---|---|
| A budget that is charged but not obeyed, or charged for less than the work | rule matcher | Every loop over input asks the budget, and the charge comes before the work |
| A shell reader that tries to understand everything | `settings.js`, bash rules | Match exactly only what is simple; for the rest the rule applies when its command word appears |
| A standard function with more than linear time on hostile input | `URL`, `normalize`, `posix.resolve` | Limit the length first, run it once per call, measure it on hostile input |
| Reading an input differently from the tool that will use it | headers of a patch | Compare with the parser of the tool on generated inputs |
| A confirmed name that later stands for other content | skills | Confirm name, source and path together |

**What worked.** Changing the design of the shell matcher after the second round closed more than two rounds of patches. Comparing old and new code on
millions of generated inputs found no lost rule. A reviewer with a narrow question found defects older than the fix it was checking.

**What to change.** Tests of generated shell text run without privileges and in a folder of their own: one run damaged tools of the build machine.

**Measured cost.** About 1.6 M tokens to build, 1.2 M for fixes and 2.1 M for reviews. Three reviews in round 1, one in each later round.
