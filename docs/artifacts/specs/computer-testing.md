# Specification: computer testing (draft)

Status: **Draft until the desktop trial (WP-50).** Built only after a "go" (OD-8). A "no-go" closes this document.
[Plan](../plan.md) · [Threat model](../threat-model.md)

## 1. Scope and what is known

An agent operates a **separate, throw-away desktop** on Linux through DSH's experimental Cua Driver provider. It never operates the desktop of the owner or of the DSH user. On a Mac, DSH's own computer use applies and this plugin adds nothing.

Read in `deepseek-harness@0.2.2-rc.5` and `@0.4.0-rc.2`, not tried:

- The provider starts one fixed command with fixed arguments, without a shell, and names its tools `mcp__cua-driver-mcp__<tool>` (`packages/experimental/computer-use-cua-driver-mcp/README.md`).
- It does not keep Sessions apart: all share one desktop (same file).
- A cancelled call cannot undo input that the desktop already received (`docs/subsystems/computer-use.md`).

**Not known:** whether the driver works on Xvfb without a screen, in another user or in a container (V10), and whether stop ends a running call (V14).

## 2. Rules

| Id | Rule |
|---|---|
| CT-1 | The part is off by default and refuses to start when its self-check fails. |
| CT-2 | The desktop runs as another operating system user or in a rootless container. It must not read the DSH home, keys or sessions. |
| CT-3 | The DSH user gets exactly one fixed command into it. Membership in a container group with root rights is refused. |
| CT-4 | The desktop has no network unless the user lists a target, and no account or secret of the user. |
| CT-5 | One Session holds the desktop. The first desktop call takes the lease; any other Session gets `desktop-busy`. A child of the holder counts as another Session. |
| CT-6 | A lease ends after 20 minutes (setting, 1 to 60), on stop, or when its Session ends. It is not extended by calls. |
| CT-7 | Stop in the tab denies every further call at once. The tab says that input already delivered stays. |
| CT-8 | The guard denies all desktop tools without a lease, and unknown tool names always. The list of names is fixed after the trial. |
| CT-9 | Screen text and pictures are data. The Session limits of BT-22 in [browser-testing.md](browser-testing.md) apply here too. |
| CT-10 | The desktop is thrown away after the lease ends; nothing is copied out except pictures in a report. |

## 3. Error codes (draft)

`desktop-off`, `desktop-not-isolated`, `desktop-busy`, `desktop-lease-ended`, `desktop-stopped`, `desktop-tool-denied`.

## 4. Acceptance

| Rule | Test |
|---|---|
| CT-1 to CT-4, CT-10 | `live/desktop-isolation.live.js`: DSH home, keys and sessions unreadable; no network; second start is clean |
| CT-5 to CT-8 | `lease.test.js`: race, end of time, stop during a call, crash, child Session, unknown tool |
| CT-7 | `routes-origin.test.js` covers the stop route |
| CT-9 | `guard-test-session.test.js`, desktop case |

## 5. State ownership

Searched on 2027-01-01: `grep -rnE "lease" plugins --include=*.js` (no desktop or lease state); DSH `packages/computer-use/computer-use` and the provider README: one provider registration, no Session lease.

| Concept | Single owner | Interface | Equivalents found | Second owner |
|---|---|---|---|---|
| Desktop lease | C10, memory | Guard reads; tab reads and stops | The provider registration reserves the provider, not the desktop | none |

## 6. For the trial to answer

Answered on 2027-01-02 in [desktop-trial.md](../evidence/desktop-trial.md). After a "go", CT-7, CT-8 and section 1 change with it.

Go needs all five actions of WP-50 twice in a row and CT-2 and CT-3 shown. Also: the tool names, V14, and which isolation is simpler.
