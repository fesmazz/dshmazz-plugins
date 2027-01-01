# Changelog

All notable changes to `@fesmazz/dsh-claude-sessions`.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

First version, 0.1.0. How to use it: [docs/claude-sessions.md](../../docs/claude-sessions.md).

### Added

- **List, preview and import.** The slash command `/claude-sessions` and six agent tools find Claude Code sessions on this machine, show what an import would do and create a DSH Session that goes on from there. A preview writes nothing. An import writes only after you approve a question that names the session, the folder and the model that will get the text.
- **History.** The new Session holds the messages, or the summary of Claude Code and the messages after it. Old tool calls are shown as history and never run again. Text that looks like a secret is masked. Reasoning and images are left out unless you switch them on.
- **Project instructions.** A continued Session gets the instructions that DSH does not load itself: imported files, rule files and your own `CLAUDE.md`. The skills that the preview named can be used.
- **Project rules.** The `deny` and `ask` rules of the Claude settings restrict a continued Session and its subagents. They never allow anything.
- **Linked sessions.** Sessions that the original one started can be confirmed at the import and restored as idle teammates, with no more tools than the Session that restores them.
- **Gates, off by default.** A limit for added lines, a required line on cost in the brief of a subagent, and a list of models that may not do reviews.
- **Ledger.** One private file in the DSH data folder remembers which Sessions continue which transcripts. It holds ids, counts and times, and no text of a session.

### Limits

- Needs DSH 0.2.2-rc.5 or later, below 0.3.0, with Session format version 4. It was checked against the source of 0.2.2-rc.5 only, not on a running DSH and not against later releases.
- DSH can ask for approval only while the agent works, and it refuses every question under the approval policy `never`, so nothing can be imported under that policy.
- Project rules for shell commands and file paths are best effort, and masking of secrets is too. Neither is a security boundary.
- Hooks of Claude Code do not run. The Session gets a short list of checks to do by hand instead.
- After a restart of DSH, linked sessions have to be restored again before they can use a tool.
- The plugin never writes into a Claude folder, so Claude Code does not learn what happened in DSH.
