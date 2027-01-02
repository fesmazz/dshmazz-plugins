# Browser proof (WP-03)

**State on 2027-01-02: measured with Chrome on GitHub's Ubuntu 24.04 machines, both DSH versions. Not measured on the owner's server.** See [the run with Chrome](#the-run-with-chrome). The table below is the earlier run, where a **recorder** stood in for Chromium: a script set as `executablePath` that notes how it was started and then fails.

Setup: throw-away DSH 0.2.2-rc.5 and 0.4.0-rc.2 on Linux, Node 24, `@deepseek-ai/dsh-browser-use` and `@deepseek-ai/dsh-experimental-browser-use-playwright-mcp` of the same version as DSH, `@playwright/mcp` 0.0.80, and a small probe plugin with a guard. No model was called; the probe created Sessions and made the tool calls itself.

| Question | Answer | Basis |
|---|---|---|
| (a) Does the provider install and start? | **Yes, both versions.** 24 browser tools appear in a new Session, created in about 0.65 s. Chromium itself starts only at the first tool call that needs it, so a missing Chromium does not stop the Session; a provider that fails to start does | measured |
| (b) Do launcher and filter hold Chromium? | **Not measured** | needs Chromium |
| (c) Does Chromium's sandbox run? | **Not measured.** The provider does pass `--no-sandbox`; the launcher must remove it | flag measured, sandbox not |
| (d) Simplest route | **Launcher as `executablePath`.** DSH runs the script and hands it every flag, so it can remove and add flags. The browser talks over inherited pipes (`--remote-debugging-pipe`), so the launcher must end in `exec` and keep them open. Fallbacks not needed so far | measured |
| (e) Does the guard see provider tools? | **Yes.** Direct calls on both versions; calls from a program (`run_code`) on 0.2.2-rc.5, with `parent` set. Denied calls never reached the provider. Program calls on 0.4.0-rc.2: not run, the executor was not in the probe's install | measured |
| (f) Files and downloads | **Denied `filename` calls wrote nothing; that says little, because no browser ran.** As read in the source, the server writes by itself into `.playwright-mcp` in the workspace: console logs, every screenshot even without `filename`, and page downloads, with no switch in DSH's options. Its path check compares text only, and a repository can ship that folder as a link that leads out. The plugin's own folder is out of its reach, so every `filename` and every non-empty `paths` is denied. Pictures: take the image from the tool result | denial measured, rest read in `playwright-core` 1.63.0-alpha-2026-08-31 `lib/coreBundle.js` |
| (g) Session without shell and write tools | **Yes, both versions.** `tools.restrict` in the Session's setup removed the global tools; browser tools stayed. A Session made this way has no `bash`. Whether the user can pick such a setup in the Web page is open: a preset is the likely way (WP-42) | measured, preset not |
| (h) Is `file://` blocked? | The server refuses `file:` addresses given to its navigation tools. The refusal comes after the browser starts, so it was not seen here. It does not cover what a page does by itself | read in the same file |

Also seen:

- The browser process does not get variables that look secret: a made-up `DEEPSEEK_API_KEY` and `PROBE_PASSWORD` were missing, an ordinary variable was passed. The launcher should still start from an empty environment.
- `browser_evaluate` also runs code, inside the page. The guard leaves it on, because tests need it; what it can reach is what the page can reach.
- `tools.schemas(scope)` exists in 0.2.2-rc.5 and not in 0.4.0-rc.2, which has `tools.getAll(scope)`. Code of this plugin that lists tools needs both.
- No option of DSH and no tool switches page downloads off. How to stop or remove them stays open (V15).

## The run with Chrome

[Last run](https://github.com/fesmazz/dshmazz-plugins/actions/runs/53228526786), programs in [browser-proof/](browser-proof/). Google Chrome 158.0.8127.88, DSH 0.2.2-rc.5 and 0.4.0-rc.2 with their own provider; the same results in both. A way out counts as closed only if the same page reached the listener without the limits. No model was called.

| Question | Answer |
|---|---|
| (b) Do launcher and filter hold the browser? | **Yes, in all 34 ways with a working control**: requests, frames, forms, workers, WebSocket, navigation, new windows, redirects, other spellings of the local address, the machine's own address, WebRTC by UDP and TCP (servers and peers), WebTransport, own name lookups, addresses outside. **No proof** for four, because the unprotected copy did not arrive either: `preconnect`, `dns-prefetch`, prefetch by speculation rules, service worker |
| (c) Does the sandbox run? | **For page processes, yes** (seccomp filter and own process namespace) once the launcher removes `--no-sandbox`. The GPU process and one utility process run without it. It needs user namespaces: the installed Google Chrome is allowed them by Ubuntu, the plain Chromium on the same machine is not and refuses to start. With user namespaces off, neither starts |
| (c) Without a usable sandbox | Through DSH the tool call fails with "No usable sandbox" and no browser process is left |
| (f) Downloads | **Not stopped.** Two files went into `.playwright-mcp` in the workspace without a question. Neither a download preference nor a managed policy changed that; whether Chrome loaded them was not checked |
| (f) Output folder as a link | **Followed.** Log, snapshot and picture were written outside the workspace. The check of BT-6 is needed |
| (h) `file://` from a page | Six ways (navigation, link, window, frame, redirect, fetch) did not show the file, with and without our launcher: the browser's own rule. The same browser shows it when opened directly. The navigation tool refuses `file:` |
| Pictures | The tool result carries no picture for a model that takes none; the file stays in `.playwright-mcp` |
| Memory | About 400 MiB for one page (11 processes, shared pages counted once) |

Chrome also calls Google by itself (`www.google.com`, `accounts.google.com` and others). The filter refused these calls.

## What this changes for W4

- BT-4 also drops `--no-proxy-server`, `--disable-gpu-sandbox`, `--no-zygote` and `--single-process`. The flags of BT-10 hold as written.
- BT-5 can rely on the browser's own refusal. The guide names Google Chrome, or a Chromium that the system allows user namespaces.
- V15 stays open: there is no switch for downloads. Test Sessions need a folder of their own, and the guide says that files land there.
- W4 can be built and tested on GitHub's machines.

## Not measured

The owner's server. Listed hosts and the address check of BT-14; DSH's own port with the real filter; `Link` headers and the Reporting API; hostile file names and disk filling by downloads; the run file (BT-1, BT-3, BT-7). The filter here is a minimal one that allows one port. These belong to the tests of WP-41 and WP-42.
