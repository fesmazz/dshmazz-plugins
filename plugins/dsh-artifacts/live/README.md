# Live suite

Checks browser testing on a real DSH with a real browser, as section 12 of the [specification](../../../docs/artifacts/specs/browser-testing.md) asks. It is not part of the package. No model is called and no key is used: a small probe plugin makes Sessions and calls the tools.

```sh
live/run.sh <dsh version folder> <work folder> [--dry]
```

- **Version folder**: a folder whose `node_modules` holds DSH, `@deepseek-ai/dsh-browser-use` and the Playwright provider, all of one version. The lock files of both versions are in [the browser proof](../../../docs/artifacts/evidence/browser-proof/); install with `npm ci --ignore-scripts`.
- **Work folder**: a new folder. It becomes the home folder and the data folder of the DSH processes.
- `--dry` puts `stand-in.sh` in place of the browser. All that needs a real page then says `not run`.
- `LIVE_BROWSER` names another browser than Google Chrome. `LIVE_SUDO=1` records name lookups and packets with `tcpdump`; without it those ways say `no proof`. It also writes one name into `/etc/hosts`: only for a throw-away machine.
- It needs Linux, a user that is not root, and the free ports 5173 and 3080.

Every case is one line: `CASE | file | name | result | detail`.

| Result | Meaning |
|---|---|
| `pass` | The rule held, and the control shows that the test can see a break |
| `FAIL` | The rule did not hold, or something that must work did not. The exit code is then not 0 |
| `no proof` | The control did not arrive, so the case says nothing. The exit code is not 0, except for the four ways that section 14 of the specification accepts, and with `--dry` |
| `not run` | Left out by `--dry` |

**The control** is a second DSH on the same data folder, in a profile without this plugin, with all tools of DSH and with a browser that gets no filter. It is no protected place: run this only on a machine without secrets.

The profiles are made by DSH itself (`--from-default-profile web`). The test profile gets the shipped `setup/tests-profile.patch.yml` unchanged. Only the step `dsh plugin add` is replaced by links, so that nothing is downloaded. Two later starts change its last row: ports of DSH and hosts that are listed, and a browser that has no sandbox.
