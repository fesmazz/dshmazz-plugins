# Browser proof programs

Measuring programs for WP-03. They ran on GitHub's machines and stay here as evidence; no workflow starts them any more. What they measured is now checked by the [live suite](../../../../plugins/dsh-artifacts/live/README.md), which also uses the lock files of both DSH versions from here. They are not part of any plugin.

- `run.sh`: a throw-away DSH with the browser provider, a measuring plugin, the launcher under test and a minimal network filter.
- `sandbox.sh`: whether Chromium's own sandbox runs, and with which kernel settings. It changes kernel settings: only for a throw-away machine.
- `frames.sh`: the page test of WP-02 in one browser without a screen.

No model is called and no key is used. Packages are pinned by lock files and installed without their install scripts.

By hand, in this folder, on a throw-away Ubuntu machine with Node 24 and Google Chrome:

```sh
(cd dsh-0.4.0-rc.2 && npm ci --ignore-scripts)
PROOF_SUDO=1 ./run.sh dsh-0.4.0-rc.2 /tmp/proof /opt/google/chrome/chrome
./sandbox.sh /opt/google/chrome/chrome
./frames.sh chrome /opt/google/chrome/chrome
```

`PROOF_SUDO=1` records packets with `tcpdump` and writes a browser policy below `/etc`. `PROOF_NO_SANDBOX_BROWSER` names a Chromium that may not use user namespaces. The work folder must not exist.
