# Changelog

All notable changes to `@fesmazz/dsh-claude-sessions`.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

First version, 0.1.0. How to use it: [docs/claude-sessions.md](../../docs/claude-sessions.md).

### Added

- **List, preview and import.** The slash command `/claude-sessions` and six agent tools find Claude Code sessions on this machine, show what an import would do and create a DSH Session that goes on from there. A preview writes nothing. An import writes only after you approve a question that names the session, the folder and the model that will get the text. When a file, an option or the model changed since the preview, the import is refused and you preview again.
- **History.** The new Session holds the messages, or the summary of Claude Code and the messages after it. Old tool calls are shown as history and never run again. A tool that DSH does not have is shown as a note. Reasoning and images are left out unless you switch them on. A long session is cut to a size budget: long tool results are shortened first, then the oldest turns go, and the Session says how much is missing. A long session is read and converted in small parts, so DSH can do other work in between. In measurements with up to 20,000 small calls, 10,000 results of 2 KB, 5,000 results of up to 12 KB or results of 4 MB, it never had to wait longer than about a quarter of a second. One line of 4 MB that is made to be slow can take most of a second.
- **Secrets.** Text that looks like a secret is masked in messages, tool calls with their keys, results, titles, names of tools and models, and pages of linked sessions. A token is also found when invisible characters split it, or when it is written in fullwidth or other compatibility forms of ASCII signs. A password or another value behind a name such as `token` is less sure: when only such a form shows that there is a name with a value, just a run of at least 8 ASCII signs at the start of the value is masked, and only when the value ends there or the run has a digit. Of a text with more than 100,000 secrets, or a long one that becomes more than three times as long when such forms are resolved, the rest or the whole is replaced. Letters of other alphabets that only look like ASCII ones, such as Cyrillic, are not recognized. The preview shows how many were found. With `redact.mode: "warn"` secrets in messages, tool calls, results and pages are only counted and stay in the text; those in titles, recorded folders and names of tools and models are masked all the same.
- **Quoted text.** Summaries, notices and messages of other sessions are quoted as data and not as orders. A quote loses its hidden characters, except those that shape an emoji or a word.
- **Project instructions.** A continued Session gets the instructions that DSH does not load itself: imported files, rule files and your own `CLAUDE.md`. The skills that the preview named can be used.
- **Project rules.** The `deny` and `ask` rules of the Claude settings restrict a continued Session and its subagents. They never allow anything. `policy.enforceProjectRules: false` switches them off, and every import then says so.
- **Linked sessions.** Sessions that the original one started can be confirmed at the import and restored as idle teammates, with no more tools than the Session that restores them. One that you did not confirm needs a question of its own. The agent can read and search the transcripts of the confirmed ones in quoted pages, within a limit for each turn, and a limit on messages keeps teammates from writing to each other without end.
- **Gates, off by default.** A limit for added lines, a required line on cost in the brief of a subagent, and a list of models that may not do reviews. A gate whose settings are not valid blocks its own tools and says so.
- **Ledger.** One private file in the DSH data folder remembers which Sessions continue which transcripts. It holds ids, counts and times, and no text of a session. It can be rebuilt with the slash command. A folder that every user can change is refused; one that only its group can change is used.
- **DSH 0.3 and 0.4.** The plugin works with the changed Session, tool, Workspace and subagent services of these versions. DSH 0.4 refused to install it before. The tests run a second time with fakes of DSH 0.4, and the whole way was run on 0.2.2-rc.5, 0.3.0-rc.5 and 0.4.0-rc.2 with made-up sessions.
- **Link to the plugin Artifacts.** For old artifact and browser tools, the preview and the notice of a new Session name `@fesmazz/dsh-artifacts` while that plugin is there. Without it the texts are as before, it is not needed, and old calls are never run.

### Limits

- Needs DSH 0.2.2-rc.5 or later, below 0.5.0, with Session format version 4. Later releases of DSH change the services that the plugin uses, so each new minor version has to be checked first.
- Since DSH 0.3 a restored linked session starts empty and gets its history right after. When that fails, its name is taken by an empty teammate, and the answer says how to go on.
- A linked session that was restored in a directory of its own on DSH 0.2 works in that of the main Session after an update to DSH 0.3 or later, because DSH ignores the earlier record of it. The project rules of both directories still hold.
- DSH can ask for approval only while the agent works, and it refuses every question under the approval policy `never`, so nothing can be imported under that policy. `import --yes` asks too.
- With the default memory budget one session is read at a time. A second preview, import or read of a linked session is told to try again.
- Project rules for shell commands and file paths are best effort, and masking of secrets is too. Neither is a security boundary.
- Hooks of Claude Code do not run. The Session gets a short list of checks to do by hand instead.
- After a restart of DSH, linked sessions have to be restored again before they can use a tool.
- A subagent can use no tool when not all Sessions that it comes from are known, for example when it is many levels below the main one, because it could belong to a linked session.
- When DSH stored a Session but did not put it into its Workspace, another import does not add it. Import again with `reimport` to make a second one.
- The plugin never writes into a Claude folder, so Claude Code does not learn what happened in DSH.
