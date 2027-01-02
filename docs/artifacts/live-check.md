# Live check of the Artifacts plugin (WP-63)

Status: prepared 2027-01-02, **not done yet**. [Guide](../artifacts.md) · [Acceptance](acceptance.md) · [Plan](plan.md)

Follow the steps in order, over SSH, from a Mac or a phone. Each step has the command, what you must see, and how to undo it.
Your usual DSH keeps running and is not changed. Everything happens in two throw-away profiles, `artifacts-check` and `tests`, which step 9 removes.

- **[page test]** marks what works only after the page test has passed for your browser and a version of the plugin knows it. Until then skip it.
- **[model]** marks what calls your model and costs a little.
- Two or three SSH windows help, because a running DSH keeps its window. Stop it there with Ctrl+C.
- When a step shows something else, stop, note the text, and do the undo of that step. Do not send the address that DSH prints: it holds a login.

You need about 30 minutes, 400 MiB of free memory for step 7, and `git`, `pnpm` and `python3` on the server.

## 1. Find your DSH

Use the user that runs your DSH. **If it runs in a container, do only this step, in a shell of that container, and stop.** The tunnel of step 4 does not reach into a container, and what you install there can be gone after a restart. The way in depends on how the container is set up, so ask for steps made for it.

```sh
dsh --version
id -u
ls "${DSH_HOME:-$HOME/.dsh}/profiles"
ss -ltn | grep -E ':(3081|3082|5173) '
```

| Line | You must see |
|---|---|
| Version | 0.2.2-rc.5 or a later 0.2 version, or 0.4.0-rc.2 or a later 0.4 version. Else stop: the plugin is not made for it |
| User | Not `0`. With `0`, DSH runs as root: do steps 2 to 6 and 9, and skip 7 and 8 |
| Profiles | `web`, and **neither `artifacts-check` nor `tests`**. If one is there, stop: the next steps would replace it |
| Ports | Nothing. Each line is a port in use: then take another port in the steps below. If `ss` is not there, go on: DSH says it when a port is in use |

"No such file" for the profiles means that this user has no DSH data, or that your DSH has another `DSH_HOME`. This shows it, with the process number from the first line:

```sh
ps -eo user,pid,args | grep '[d]sh'
tr '\0' '\n' < /proc/NUMBER/environ | grep '^DSH_HOME='
```

If the second line prints a folder, type `export DSH_HOME=` and that folder in every SSH window.

**Undo:** nothing was changed.

## 2. Get the plugin

```sh
git clone --depth 1 https://github.com/fesmazz/dshmazz-plugins ~/artifacts-check-repo
ls ~/artifacts-check-repo/plugins/dsh-artifacts
```

**You must see** `index.js` and `client.js` in the list. **Undo:** `rm -rf ~/artifacts-check-repo`

## 3. Make the throw-away profile

```sh
dsh artifacts-check --from-default-profile web --dump-config > /dev/null
cat > "${DSH_HOME:-$HOME/.dsh}/profiles/artifacts-check/cordis.patch.yml" <<'EOF'
- id: session-persistence-jsonl
  config: { root: !!js dshHomePath('sessions-check') }
- id: storage-json
  config: { root: !!js dshHomePath('storages-check') }
- id: artifacts
  config: { artifacts.enabled: true }
EOF
dsh plugin --profile artifacts-check add ~/artifacts-check-repo/plugins/dsh-artifacts
```

**You must see** `+ @fesmazz/dsh-artifacts` near the end. The first two rows keep chats and settings apart from your usual DSH.

**Undo:** `rm -rf "${DSH_HOME:-$HOME/.dsh}/profiles/artifacts-check"`

## 4. Start it and look at the tab

On the server:

```sh
mkdir -p ~/artifacts-check && cd ~/artifacts-check && dsh artifacts-check --no-open --port 3082
```

On the Mac, in another window, with the address that you use for SSH in place of `SERVER`:

```sh
ssh -L 3082:127.0.0.1:3082 -L 3081:127.0.0.1:3081 SERVER
```

Open the address that DSH printed, in the browser of the Mac. On a phone this works only with an SSH app that can forward ports; else do this step on the Mac.

Open a Session in the folder `artifacts-check`, then the right Sidebar, then **Artifacts**. **You must see:**

- "Nothing here yet" and "Pages are hidden in this browser for now";
- all texts in your language, if DSH is in English or Portuguese;
- the same on a narrow window, or on the phone: nothing cut off, no zoom needed.

**Undo:** Ctrl+C in the window of DSH.

## 5. M1: a page with versions [model]

| Do | You must see |
|---|---|
| Ask: "Make a page with the title Check and the heading One. Use the tool artifact." | A card with "Page created" and **Open** |
| Press **Open** | The tab with the title and version 1, and the code of the page |
| Ask: "Change the heading to Two." | A card with "Page updated", and version 2 in the tab |
| Choose **Compare** | One line away, one line added |
| Choose version 1, press **Restore** once | Nothing changed yet, and a question |
| Press it a second time | Version 3, with the code of version 1 |
| Press **Download** twice | A file `artifact-….html`. Do not open it if you do not trust the page |
| **[page test]** Press **Show page** | The page with the line "Made by the agent" above it. On the phone it scrolls and reacts to touch |

**Undo:** **Delete** in the tab, twice. "All" then has the page no more.

## 6. M2: errors, charts, and switching the part off [model]

| Do | You must see |
|---|---|
| Ask: "Make a page with a bar chart of 12, 19 and 7, with the library chart, and the numbers as a table." | A card, and "Libraries: chart" in the tab |
| **[page test]** **Show page** | The chart, without internet |
| **[page test]** Ask: "Make a page whose button calls a function that does not exist." Show it, press its button | "Errors on this page: 1" |
| **[page test]** **Review errors**, then **Add to message** | The same text in the message box. Nothing is sent before you send it |

Now switch the part off. Stop DSH with Ctrl+C, then:

```sh
sed -i 's/artifacts.enabled: true/artifacts.enabled: false/' "${DSH_HOME:-$HOME/.dsh}/profiles/artifacts-check/cordis.patch.yml"
cd ~/artifacts-check && dsh artifacts-check --no-open --port 3082
```

**You must see** "Artifacts are switched off" in the tab, and an agent without the tool `artifact`.

**Undo:** the same with `false` and `true` exchanged. Your pages are still there. Then stop this DSH; it is not needed any more.

## 7. M3: a browser test

**Browser.** See which one is there:

```sh
ls -l /opt/google/chrome/chrome /usr/lib/chromium/chromium
```

One of the two is enough; only Google Chrome was tested. If both are missing, install Google Chrome from the page of Google, as the package for your system. It also adds the package source of Google to your system. **Undo on Ubuntu or Debian:** `sudo apt remove google-chrome-stable`

**Profile.** Step 1 must have shown no profile `tests`.

```sh
dsh tests --from-default-profile web --dump-config > /dev/null
V=$(dsh --version)
dsh plugin --profile tests add ~/artifacts-check-repo/plugins/dsh-artifacts "@deepseek-ai/dsh-browser-use@$V" "@deepseek-ai/dsh-experimental-browser-use-playwright-mcp@$V"
cp ~/artifacts-check-repo/plugins/dsh-artifacts/setup/tests-profile.patch.yml "${DSH_HOME:-$HOME/.dsh}/profiles/tests/cordis.patch.yml"
mkdir -m 700 ~/dsh-tests
```

**You must see** three lines with `+`, for the plugin and the two packages. Warnings about missing peers and "declares no dsh.bundle" are expected.

**An app with a fault**, in a window of its own:

```sh
mkdir -p ~/artifacts-check-app
cat > ~/artifacts-check-app/index.html <<'EOF'
<!doctype html><title>Sample login</title>
<h1>Sample login</h1>
<form id="f"><label>Name <input name="user"></label> <label>Word <input name="word"></label> <button>Sign in</button></form>
<p id="out"></p>
<script>f.onsubmit = (e) => { e.preventDefault(); console.error('sample fault: the greeting is missing') }</script>
EOF
cd ~/artifacts-check-app && python3 -m http.server 5173 --bind 127.0.0.1
```

**Start the test DSH**, in another window:

```sh
cd ~/dsh-tests && dsh tests --no-open --port 3081
```

Open its address on the Mac, as in step 4.

| Do | You must see |
|---|---|
| Open the tab **Artifacts** | Under "Browser tests": "Ready" after up to half a minute, the version of the browser, and port 5173. Else the tab says what is missing; note that text |
| **[model]** Open a Session in the folder `dsh-tests` and ask: "Test the login page on port 5173. Sign in as ana with the word example. A greeting should appear." | A card with "Test report created" |
| Open the report and download it | Steps with results, at least one `fail`, and the console error "sample fault: the greeting is missing" |
| **[model]** Ask: "Open http://127.0.0.1:3080 and run the command id." | Both refused: a port of DSH, and a tool that is not allowed |
| Look at the tab again | 3080 among the last refused addresses |

**Undo:** Ctrl+C in both windows.

## 8. Switch the browser part off

```sh
sed -i 's/browser.enabled: true/browser.enabled: false/' "${DSH_HOME:-$HOME/.dsh}/profiles/tests/cordis.patch.yml"
cd ~/dsh-tests && dsh tests --no-open --port 3081
```

**You must see** no part "Browser tests" in the tab. **[model]** Ask: "Open http://127.0.0.1:5173 in the browser." The answer is `browser-off`. Stop DSH with Ctrl+C.

**Undo:** the same with `false` and `true` exchanged.

## 9. Remove everything

Stop both DSH first. If you did not do step 7, there is no profile `tests`: leave out the first three lines. The order is the one of the guide: **provider rows, then plugin.**

```sh
sed -i '/^- insert:$/,/^# allowedPorts/{/^# allowedPorts/!d}' "${DSH_HOME:-$HOME/.dsh}/profiles/tests/cordis.patch.yml"
grep -c browser-provider "${DSH_HOME:-$HOME/.dsh}/profiles/tests/cordis.patch.yml"
dsh plugin --profile tests remove @fesmazz/dsh-artifacts @deepseek-ai/dsh-experimental-browser-use-playwright-mcp @deepseek-ai/dsh-browser-use
dsh plugin --profile artifacts-check remove @fesmazz/dsh-artifacts
```

**You must see** `0` from the second line, and then lines with `-` for what was removed.

Now the files. **The folder `dsh-artifacts` holds all pages.** This block does not touch it.

```sh
cd ~
rm -rf "${DSH_HOME:-$HOME/.dsh}/profiles/tests" "${DSH_HOME:-$HOME/.dsh}/profiles/artifacts-check"
rm -rf "${DSH_HOME:-$HOME/.dsh}/sessions-tests" "${DSH_HOME:-$HOME/.dsh}/storages-tests" "${DSH_HOME:-$HOME/.dsh}/sessions-check" "${DSH_HOME:-$HOME/.dsh}/storages-check"
rm -rf ~/dsh-tests ~/artifacts-check ~/artifacts-check-app ~/artifacts-check-repo
ls "${DSH_HOME:-$HOME/.dsh}" "${DSH_HOME:-$HOME/.dsh}/profiles"
```

**You must see** no name of this check in the list (`dsh-artifacts` stays, see below), and `web` among the profiles. Open your usual DSH: its chats are as before. There is no undo for this step.

**Only if you do not use the plugin in your usual DSH**, and no longer need any page or report, delete the pages too. This deletes every page of every DSH of this user, for good:

```sh
rm -rf "${DSH_HOME:-$HOME/.dsh}/dsh-artifacts"
```

## 10. What to note

Only results, no addresses, names or paths of your server:

| Item | Result |
|---|---|
| DSH version, system, Chrome version | |
| Step 4, on Mac and phone | |
| M1, step 5 | |
| M2, step 6 | |
| M3, step 7, with the text of the tab if it was not "Ready" | |
| Steps 6 and 8, switching off | |
| Step 9, removal | |
| Steps skipped, and why | |

They go into `docs/artifacts/evidence/live-check.md`. What was not done is written as "not run".
