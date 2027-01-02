# Claude Sessions

`@fesmazz/dsh-claude-sessions` lets you go on with a Claude Code session in DeepSeek
Harness (DSH). It reads the transcript that Claude Code left on this machine and
makes a new DSH Session from it, which works with the model and the tools of DSH.

**Status: not released.** The whole way, from the list to a restored linked session
that works, was run with made-up sessions and a stand-in for the model on DSH
0.2.2-rc.5, 0.3.0-rc.5 and 0.4.0-rc.2. It has not been tried with real sessions yet.

## What it does, and what it does not do

It does:

- list your Claude Code sessions, show a preview, and import one after you approve it;
- bring over the messages, or the summary that Claude Code made and what came after it;
- give the new Session the project instructions that DSH does not load by itself;
- apply the `deny` and `ask` rules of your Claude settings;
- bring back linked sessions as teammates, if you chose them.

It does not:

- change anything in your Claude folders, run `claude`, or read its credentials;
- run old tool calls again: they are only shown as history. For old artifact and browser
  tools, the preview and the new Session name the plugin [Artifacts](artifacts.md) when
  you have it. It is not needed;
- run Claude Code hooks, or take over `allow` rules;
- send anything back: Claude Code does not learn what you did in DSH.

The imported text goes to the model that DSH uses for new Sessions. The preview
names that model. Each import is one more copy of the conversation, kept by DSH.

## Install

You need DSH 0.2.2-rc.5 or later, below 0.5.0, with Session format version 4, and
`pnpm`, which `dsh plugin` uses.

```sh
dsh plugin --profile web add /absolute/path/to/dshmazz-plugins/plugins/dsh-claude-sessions
```

Restart `dsh web`, then type `/claude-sessions help` in a chat. DSH links to your
checkout, so keep that folder where it is.

DSH should run as the user who owns the transcripts and must be able to read them. They
are expected in `~/.claude/projects`; set `store.dir` if yours are somewhere else.

## Your first import

1. **List.** Type `/claude-sessions list`. Add words to search in titles and folders:
   `/claude-sessions list shop`. A session without a title shows its project folder and
   its date. The list and the preview show no text of your messages,
   apart from what a title quotes.
2. **Preview.** Type `/claude-sessions preview #2 --cwd "/srv/projects/shop"`, with the
   row number from your list and the folder the new Session should work in. The folder
   must exist. It cannot be your home folder or a Claude folder. Nothing is written yet.
3. **Read the preview.** Look at the lines that start with `ATTENTION`, at the folder,
   the model, the masked secrets and the project rules.
4. **Import.** DSH has to ask for your approval, and it can ask only while the agent is
   working. So there are two ways:
   - **The chat is idle (the usual case).** Ask the agent: "Import my Claude Code session
     about the shop into /srv/projects/shop. Show me the preview first." The agent
     makes a list and a preview of its own, so describe the session by its title. The
     row numbers of your list mean nothing to it.
   - **The agent is working on a message.** Type the import line that your preview
     printed. It ends with `--yes`. This works only while the preview is current, which
     is 10 minutes. Without a current preview you get a new one and nothing is imported.
5. **Approve.** DSH shows one question with the model, the session and the folder. Allow
   it once. Any other answer writes nothing, and you need a new preview to try again.
6. **Go on.** Open the new Session from the Workspace of that folder. Nothing runs in it
   before your first message.

If the approval policy of DSH is `never`, it refuses every question, and nothing can be
imported. The list and the preview still work.

A session is imported once. If you import it again, you get the name of the Session that
exists. Add `--reimport` to the preview step (`/claude-sessions import #2 --reimport`,
without `--yes`) to make a second one.

## Linked sessions

A Claude Code session can have started other sessions. The preview lists them with an
id such as `local_1a2b3c`.

1. Choose them at the import, separated by commas:
   `/claude-sessions import #2 --cwd "/srv/projects/shop" --children local_1a2b3c,local_4d5e6f`.
   Without `--yes` this is a preview; then import as above. Or tell the agent which ones
   you want. Each needs a folder that it may use: put the folder above it in
   `roots.allowedCwd`, or tell the agent which folder to take.
2. Open the new Session and type `/claude-sessions restore`. Each chosen session becomes a
   teammate. It waits until it gets a message, and restoring does not call the model.

**After a restart of DSH, run `/claude-sessions restore` again** in that Session. Until
then every tool call of the restored teammates is refused.

A teammate can use only the tools that the Session had when you restored it. To restore a
linked session that you did not choose at the import, ask the agent for it, or type
`/claude-sessions restore` with its id, read what it shows, and type it again with `--yes`
while the agent is working. DSH then asks you about it.

The number of messages between them is limited. To start counting again, type
`/claude-sessions links reset`.

## Configuration

The plugin works without configuration. To change something, add a block to the
`cordis.patch.yml` of your profile. With `dsh web` and the default data folder, that is
`~/.dsh/profiles/web/cordis.patch.yml`.

```yaml
- id: claude-sessions
  name: '@fesmazz/dsh-claude-sessions'
  config:
    store.dir: "/srv/claude/projects"
    roots.allowedCwd: ["/srv/projects"]
    redact.mode: "mask"
    ledger.enabled: true
    links.maxChildren: 4
    hooks.stopGate.enabled: true
    hooks.stopGate.maxAddedLines: 400
```

Write the keys with dots, as shown, and not as nested blocks. Write folders as whole
paths. A wrong value is replaced by its default and noted in the log of DSH.

| Key | Default | What it is for |
|---|---|---|
| `store.dir` | `~/.claude/projects` | The folder with the transcripts. |
| `roots.allowedCwd` | none | Folders whose projects an import may use without `--cwd`. With none, you choose the folder each time. |
| `instructions.pathMap` | none | Pairs of `from` and `to`, for sessions from another machine. The `to` folder must be in `roots.allowedCwd` as well. |
| `redact.mode` | `mask` | `mask` hides text that looks like a secret. `warn` only counts it, and the secret goes to the model. Titles and the names of tools and models are masked with both. |
| `ledger.enabled` | `true` | Keeps the list of continued sessions in `~/.dsh/claude-sessions/ledger.json`: ids, counts and times, no text. |
| `ledger.path` | empty | Another place for that file. It must be named `ledger.json` and be outside Claude folders and repositories. |
| `links.maxChildren` | `8` | Linked sessions for one import. |
| `links.maxMessagesPerChild`, `links.maxMessagesPerTree` | `100`, `300` | Messages to one linked session, and among all of them. |
| `policy.enforceProjectRules` | `true` | `false` switches the project rules off for every import. |
| `import.includeReasoning`, `import.keepImages` | `false` | Also bring over reasoning or images. |

Three gates can refuse tool calls. All are off by default, and they apply to continued
Sessions only, unless you set `hooks.scope` to `all`.

| Gate | What it refuses |
|---|---|
| `hooks.stopGate.enabled` | More edits after `hooks.stopGate.maxAddedLines` added lines. Reset it with `/claude-sessions hooks reset stopGate`. A restart of DSH resets it too. |
| `hooks.costJustification.enabled` | Starting a subagent when its brief has no line that begins with `Cost choice:`. |
| `hooks.modelPolicy.enabled` | A review by a subagent whose named model is in `hooks.modelPolicy.lightModels`. |

If a gate has a mistake in its settings, it blocks its tools until you correct it. The list
and the preview say so. All keys are in the
[configuration table](claude-sessions/specs/ui.md#5-configuration-c12).

## Project rules and their limits

The `deny` and `ask` rules come from your Claude user settings and from
`.claude/settings.json` and `.claude/settings.local.json` of the project. They can only
restrict, and they also cover subagents. After you change them, type
`/claude-sessions refresh`.

They are **best effort**, not a security boundary:

- a shell command can be written so that no rule recognizes it, and a file can be reached
  by a path that a rule does not see;
- a rule with a pattern, such as `Bash(rm *)`, does not see what code in the DSH tool
  `run_code` does. A rule for a whole tool, such as `Bash`, also covers `run_code`;
- a rule can also stop a harmless command that looks like a forbidden one.

Use the approval settings of DSH for what must not happen. Masking of secrets is best
effort too: an unusual secret can pass.

## Hooks: what to do by hand

Hooks of Claude Code do not run in DSH. The new Session is told to do these checks by hand:

- before the end of a turn, run the relevant tests and say what was not checked;
- before a large change, compare its size with the limit of the project, and ask you;
- before work goes to a subagent, say how its cost was chosen, if the project asks for it;
- never give a review to a lighter model than the project allows.

This is a request to the model and nothing enforces it. The gates above enforce parts of
it. If a hook of yours matters, run its command yourself.

## Troubleshooting

Messages show a short code in brackets.

| What you see | What to do |
|---|---|
| The command is unknown | Check that the plugin is on under Settings → Plugins, and restart DSH. |
| `store-missing`, or an empty list | Set `store.dir` to the folder with the transcripts. Check that DSH runs as the user who owns them. |
| `approval-denied` right after `--yes` | The chat was idle, you did not allow it, or the approval policy is `never`. In an idle chat, ask the agent to import. |
| `stale-list` or `not-listed` | Lists are valid for 10 minutes. List again. |
| `stale-preview` | The transcript, the rules, the model or an option changed. Preview again. Close the session in Claude Code first. |
| `busy` | The plugin reads one session at a time. Wait until the other preview or import has ended. |
| `too-many-nodes` | The transcript has more lines than `limits.maxNodes` (500,000). Raise it, and above 800,000 raise `import.budgetBytes` too. |
| `cwd-not-allowed`, `cwd-unmapped` or `cwd-missing` | Choose an existing project folder with `--cwd`. |
| `unsupported-dsh` | This DSH lacks something or has another Session format. Nothing can be imported with it. |
| `hook-config-invalid` | Correct the `hooks` keys in the configuration. Their tools are blocked until then. |
| Tool calls of a linked session are refused | Run `/claude-sessions restore` again, above all after a restart. |
| `rule-deny` or `rule-ask-bypassed` | A project rule stopped the call. If the rule is wrong, change the settings and type `/claude-sessions refresh`. |
| `marker-degraded` | The record of the import in this Session is damaged, so its instructions are missing. Import the session again with `--reimport`. |
| `ledger-corrupt`, or a list that forgot an import | Type `/claude-sessions rebuild`. The Sessions themselves are not affected. |

## Remove the plugin

```sh
dsh plugin --profile web remove @fesmazz/dsh-claude-sessions
```

Restart DSH, and delete your block from `cordis.patch.yml`.

- Imported Sessions stay. Delete them in DSH if you do not want them.
- **They lose their protection:** project rules, gates and the tool limits of restored
  teammates stop working.
- The ledger stays as well. You can delete the folder `~/.dsh/claude-sessions`.
- Your Claude folders are as they were.

The design is described in the [documents for developers](claude-sessions/README.md).
