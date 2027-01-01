# Browser proof (WP-03)

**State on 2027-01-01: the parts that need no browser are measured; the network limit is not.** The environment does not allow a browser to be installed, so a **recorder** stood in for Chromium: a script set as `executablePath` that notes how it was started and then fails. WP-03 gates only W4 and stays open.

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

## Left for a run with Chromium, before W4 opens

(b) loopback, WebSocket, UDP, redirects and name changes; (c) the sandbox on the server's type of system; (f) downloads; (h) `file://` by address, redirect, link and frame.
