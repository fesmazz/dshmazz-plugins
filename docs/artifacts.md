# Artifacts

`@fesmazz/dsh-artifacts` lets the agent in DeepSeek Harness (DSH) make HTML pages and keep
them with all their versions. A second part, off by default, lets the agent test a web
app with a browser and write a report.

**Status: in development, not released. Pages are hidden for now.** You can have pages
made, and see, compare, restore and download their code. The page itself stays hidden in
every browser until a safety test has passed for that browser.

| Part | Today |
|---|---|
| Artifacts: pages with versions | Works. On by default. Pages are hidden, as said above |
| Browser tests | Works on Linux. Off by default. Tested on GitHub's machines with Google Chrome, without a real model |
| Computer: operating a desktop | Not there. The switch `computer.enabled` has no effect |

The plugin runs as the user that runs DSH, and it is no sandbox: an agent that has a shell can
do whatever that user can do, with or without this plugin.

## Install

You need:

- DSH 0.2.2-rc.5 or a later 0.2 version, or 0.4.0-rc.2 or a later 0.4 version. Not 0.3.
  `dsh --version` shows yours;
- `pnpm`, which `dsh plugin` uses;
- a copy of this repository on the computer that runs DSH. DSH links to it, so leave it
  where it is.

```sh
dsh plugin --profile web add /absolute/path/to/dshmazz-plugins/plugins/dsh-artifacts
```

Then restart `dsh web` and reload the page in your browser.

**Check.** Open the right Sidebar and choose **Artifacts**. You see "Nothing here yet" and
"Pages are hidden in this browser for now". If you see another text, it says what to do;
the codes are [below](#error-codes).

Use only one plugin with a tool named `artifact`. `dsh-artifact`, for example, has one too.

**Update.** Update your copy of the repository, restart DSH and reload the page. If you use
[browser tests](#browser-tests): after an update of DSH, run step 2 of their set-up again, because
the browser provider must have DSH's exact version. After an update of the plugin, compare your
copy of step 3 with the new file; it does not change by itself.

## Your first page

1. Open a Session in a folder and ask: "Make a page that compares these three plans."
   The agent uses the tool `artifact`, and a card appears in the chat.
2. Press **Open** on the card, or open the tab **Artifacts**. The list shows the pages of
   this folder. **All** shows those of every folder.
3. Ask for a change. Each change makes a new version, and the old ones stay.
4. In the tab you can choose a version, read the **Code**, **Compare** two versions,
   **Restore** an old one as a new version, **Download** or **Delete**. Restore and Delete
   need a second press. Delete cannot be undone.

The agent sees only the pages of its own folder, and it cannot delete or restore. You see
all of them.

**When pages are shown**, they have no network, no storage and no login of DSH, and links
in them do nothing. A page can still look like anything, even like a login. **Never type a
password or a key into a page.**

### Images

The agent can put up to 20 PNG, JPEG, WebP or GIF files of the folder into a page, each at
most 5 MiB. Page and images together must fit into one version. The files are copied, so a
later change of a file does not change the page. An update can replace an image but not
remove it.

### Charts

The agent can use Chart.js 4.6.4, which comes with the plugin. Ask for the numbers as a
table too: not everybody can read a chart.

### Errors of a page

This needs a page that is shown, so it is hidden for now as well. The tab counts the errors
of the open page. **Review errors** shows the exact text. **Add to message** puts it into
your message box. Nothing is sent before you send it. The text comes from the page and can
be forged, so read it first.

### Compare

The comparison goes by lines of code. Images and libraries are not compared. Very long
versions, above 20,000 lines or 2 MiB together, are shown one after the other without marks.

## Browser tests

The agent opens an app in a browser without a window, follows steps, reads the console and
writes a report. This runs in a **second DSH, in a profile of its own** without shell, file
and web tools. So a page that gives orders to the agent finds nothing there to run.

### What you need

- Linux, and DSH running as a normal user. **Not as root**: the browser then has no sandbox,
  and the plugin refuses.
- Google Chrome from its own package, or a Chromium at `/usr/lib/chromium/chromium` that may
  use its sandbox. Only Google Chrome was tested. On Ubuntu, a Chromium that you downloaded
  cannot use its sandbox.
- About 400 MiB of free memory for one open page.

### Set it up

1. Make the profile, once. **The command replaces a profile of the name `tests`**, with its
   plugins and settings:

   ```sh
   dsh tests --from-default-profile web --dump-config > /dev/null
   ```

2. Add the plugin and the browser provider. The provider must have the exact version of
   your DSH, and these commands take it from there:

   ```sh
   V=$(dsh --version)
   dsh plugin --profile tests add /absolute/path/to/dshmazz-plugins/plugins/dsh-artifacts "@deepseek-ai/dsh-browser-use@$V" "@deepseek-ai/dsh-experimental-browser-use-playwright-mcp@$V"
   ```

   Warnings about missing peers and "declares no dsh.bundle" are expected.

3. Copy the settings of the profile:

   ```sh
   cp "${DSH_HOME:-$HOME/.dsh}/profiles/tests/node_modules/@fesmazz/dsh-artifacts/setup/tests-profile.patch.yml" "${DSH_HOME:-$HOME/.dsh}/profiles/tests/cordis.patch.yml"
   ```

4. Change the last line of the copy to what you want to test:

   ```yaml
   - id: artifacts
     config: { browser.enabled: true, browser.allowedPorts: [5173], browser.allowedHosts: [] }
   ```

   List only the port under test, and as few hosts as you can. **Never list the port of a
   DSH.** The plugin refuses its own port and 3080, but it cannot recognize another one.

5. Make the test folder and start the profile there, beside your usual DSH:

   ```sh
   mkdir -m 700 ~/dsh-tests
   cd ~/dsh-tests && dsh tests --no-open --port 3081
   ```

Open the address that DSH prints. It holds a login, so do not share it. In the tab
**Artifacts**, under "Browser tests", you see "Ready" after up to half a minute, or what is
missing and the next step.

Do not add plugins with a shell, file or web tool to this profile. Your sign-in to the model
provider is shared with your usual DSH. Other settings of your `web` profile are not copied.

### Test an app

1. Start your app on the listed port.
2. In the second DSH, open a Session in the test folder and ask: "Test the login page of
   the app on port 5173." The agent can also test a page that it made in this folder.
3. Read the report in the tab. It is an artifact too, so you see its code for now, or
   download it. It shows the steps, the evidence, console errors and pictures.

**A report is the word of the agent and no proof.** Use test versions of apps, with made-up
data. Reports of the second DSH also show in your usual DSH, under **All**.

### What a tested page can still do

- **Mislead the agent** inside what the test allows: the listed apps and hosts, the pages of
  the test folder, and the report, which can then be wrong.
- **Send data to the listed ports and hosts.** An app server that gives out source files gives
  them to the page too. On a listed host with HTTPS the filter cannot tell one site of a
  shared server from another.
- **Put files into the folder `.playwright-mcp`** of the test folder, by downloads. Nothing
  switches that off. Above 1,000 files or 200 MiB the next step is refused, but one
  step can write more than that. Empty the folder now and then, and never run a file from it.
- **Leave instructions for another agent there.** A download can be named `AGENTS.md` or `CLAUDE.md`,
  and DSH reads such a file when an agent works in that folder or reads a file beside it. So never
  open a Session of your usual DSH, which has a shell, in the test folder or below it, and do not
  let a Session above it read files there.
- **Perhaps look up or open an address** in four ways that the tests could not prove closed:
  `preconnect`, `dns-prefetch`, speculation rules and service workers. 34 other ways were
  measured closed, with Chrome 158.

The filter limits pages in the test browser. It does not limit an agent with a shell.

## Ways out of a page that stay open

A page could try to send out what it contains, or what you type into it. The page cannot
reach the login or the page of DSH. This is what was measured on 2027-01-02, with a test page
that has the same rules and frames as the plugin:

| Where the page is open | Closed | Open, or counted as open |
|---|---|---|
| Chrome 158 on Linux, in DSH | requests, images, scripts, frames, forms, links, navigation, new windows, `prefetch`, `preconnect`, `dns-prefetch`, WebRTC | none found |
| Firefox 161 on Linux, in DSH | requests, images, scripts, frames, forms, links, navigation, new windows, `prefetch` | `preconnect`, `dns-prefetch`, WebRTC |
| Safari, and every browser on an iPhone or iPad | not measured | all of them |
| **A downloaded file, in any browser** | nothing is proven | WebRTC, `preconnect`, `dns-prefetch`; count all others as open too |

This is why pages are hidden until the test has passed in your kind of browser. Open a
downloaded page only if you trust it. You can always copy text out of a page yourself.

**Other apps on the same address.** An app under the same host name as your DSH, on another
port, gets the login cookie of DSH from your browser. Give other apps another domain.

## Settings

Put a block into the `cordis.patch.yml` of the profile. For `dsh web` with the default data
folder that is `~/.dsh/profiles/web/cordis.patch.yml`. A new file ends with `[]`: put the
block in its place, or DSH does not start.

```yaml
- id: artifacts
  config:
    artifacts.maxVersionMiB: 10
    artifacts.maxVersions: 100
```

Write the keys with dots, as shown. Restart DSH after a change. A wrong value is replaced by
its default, a wrong entry of a list is left out, and the tab says so.

| Key | Default | Allowed | What it is for |
|---|---|---|---|
| `artifacts.enabled` | `true` | `true`, `false` | The pages. Off: no tool and no list; the files stay |
| `artifacts.maxVersionMiB` | `5` | 1 to 20 | Largest version, page and images together |
| `artifacts.maxVersions` | `50` | 5 to 200 | Versions of one artifact |
| `artifacts.maxStoreMiB` | `500` | 50 to 5000 | All artifacts together. There are at most 1,000 |
| `browser.enabled` | `false` | `true`, `false` | Browser tests. Works only in a profile of its own, not in `web` |
| `browser.allowedPorts` | empty | at most 20 ports, 1 to 65535 | Ports of this computer that a test may open |
| `browser.allowedHosts` | empty | at most 20 of `name` or `name:port` | Other hosts that a test may open, such as `example.com`. Without a port it is 443 |
| `browser.testFolder` | empty | a full path | Another test folder than `~/dsh-tests` |
| `browser.executable` | empty | a full path | Another browser. It must belong to root or to you, and nobody else may change it |
| `computer.enabled` | `false` | `true`, `false` | No effect yet |

A full store refuses new pages and deletes nothing. Only you delete, in the tab.

## Error codes

The agent sees these codes at the start of an answer. The tab shows a text in their place.

| Code | What to do |
|---|---|
| `bad-input` | The agent gave a wrong value; the message names it. Let it try again |
| `no-workspace` | Open a Session in a folder |
| `not-found` | The page or version is gone, or belongs to another folder. Look under **All** |
| `version-conflict` | The page changed meanwhile. Look at the newest version and try again |
| `text-not-found`, `text-not-unique`, `text-overlap` | The agent did not hit the exact text. Ask it to read the page first |
| `too-large` | Ask for a smaller page or smaller images, or raise `artifacts.maxVersionMiB` |
| `too-many-versions` | Ask for a new artifact, or raise `artifacts.maxVersions` |
| `store-full` | Delete pages that you no longer need, or raise `artifacts.maxStoreMiB` |
| `store-busy` | Another change is being saved. Try again |
| `store-place-unsafe` | The folder `dsh-artifacts` in the data folder of DSH must belong to you and be closed to others: `chmod 700 ~/.dsh/dsh-artifacts` |
| `damaged` | Choose another version, or delete the page |
| `newer-format` | A newer version of the plugin made this page. Update the plugin. The files are untouched |
| `write-failed` | Look for free disk space. What was there before is still there |
| `cancelled` | The call was stopped and nothing was written. Ask again |
| `name-taken` | Another plugin has a tool named `artifact`. Remove one of the two and restart DSH |
| `part-off` | Set `artifacts.enabled` to `true` and restart DSH. Browser tests need it too |
| `asset-refused` | The image is not in the folder, is a link, is too large or has another type. The message says which |
| `library-unknown` | The library is not in the plugin, or its file was changed. Then install the plugin again |
| `browser-off` | Browser tests are off in this DSH. Use the test profile |
| `browser-not-ready` | The browser is still being checked. Wait half a minute |
| `browser-profile` | Take `browser.enabled` out of this profile and put it into the test profile |
| `browser-system` | Browser tests need Linux |
| `browser-busy` | Another DSH runs the browser tests already. Stop that one |
| `browser-test-folder` | Make the folder with `mkdir -m 700 ~/dsh-tests`, or open the Session in it |
| `browser-not-found` | Install Google Chrome, or set `browser.executable` |
| `browser-sandbox-missing` | Do not run DSH as root. On Ubuntu, install Google Chrome from its own package |
| `browser-start-failed` | The note in the tab says why. Correct that and restart DSH |
| `browser-dsh-port-unknown` | DSH was not ready yet. Try again in a few seconds |
| `browser-output-folder` | Empty or remove the folder `.playwright-mcp` in the folder of the Session |
| `browser-tool-denied` | The agent asked for a tool that a test must not use. Nothing to do |
| `browser-argument-denied` | The agent gave a file name or an address that is not allowed. Nothing to do |
| `net-denied` | The address is not in your lists. Add the port or host if the test needs it, then restart DSH |
| `net-own-port` | Ports of DSH are never allowed. Run your app on another port |
| `net-private-address` | The host leads to a private address. Only public ones are allowed. For this computer use `browser.allowedPorts` |
| `net-limit` | Too many connections, or one that took too long. Try again |
| `net-failed` | The host was not found or did not answer. Is your app running? |

## Undo and remove

**Switch off.** For the pages, set `artifacts.enabled` to `false` and restart DSH. For browser
tests, stop the second DSH with Ctrl+C; your usual DSH does not need it.

**Remove the browser tests.** The order matters: **the provider rows first, then the plugin.**
Without the plugin nothing guards the browser tools.

1. Stop the test profile.
2. Take the provider rows out. They are the block that starts with `- insert:`:

   ```sh
   sed -i '/^- insert:$/,/^# allowedPorts/{/^# allowedPorts/!d}' "${DSH_HOME:-$HOME/.dsh}/profiles/tests/cordis.patch.yml"
   ```

3. Remove the plugin and the provider:

   ```sh
   dsh plugin --profile tests remove @fesmazz/dsh-artifacts @deepseek-ai/dsh-experimental-browser-use-playwright-mcp @deepseek-ai/dsh-browser-use
   ```

4. If you do not need the profile any more, delete the folder `~/.dsh/profiles/tests`. Deleting
   it while it is stopped also does steps 2 and 3 at once.

**Remove the plugin from your usual DSH**, and delete your `artifacts` block from
`cordis.patch.yml`:

```sh
dsh plugin --profile web remove @fesmazz/dsh-artifacts
```

Then restart DSH.

**What stays on disk** until you delete it. The names are below the data folder of DSH,
`~/.dsh` unless you changed it:

- `dsh-artifacts`: all pages, versions and reports. Download first what you want to keep;
- `sessions-tests` and `storages-tests`: the chats and settings of the test profile;
- `~/dsh-tests`, in your home folder: pictures, logs and downloads of the tests.

Google Chrome stays as well. Remove it the way you installed it.

## More

- [Claude Sessions](claude-sessions.md) names this plugin when an imported session had used
  artifacts or a browser. Neither needs the other.
- [Delegation Models](delegation-models.md#example-a-visual-check-by-a-model-that-sees-pictures)
  shows how a model that takes pictures can check the look of a screen.
- For developers: [plan and specifications](artifacts/README.md),
  [acceptance](artifacts/acceptance.md) and the [live check](artifacts/live-check.md).
