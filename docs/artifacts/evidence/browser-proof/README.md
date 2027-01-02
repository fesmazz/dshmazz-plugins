# Browser proof programs

Measuring programs for WP-03, run on GitHub's machines by `.github/workflows/browser-proof.yml`. They live only on the branch `proof/browser` and are not part of any plugin.

- `run.sh`: a throw-away DSH with the browser provider, a measuring plugin, the launcher under test and a minimal network filter.
- `sandbox.sh`: whether Chromium's own sandbox runs, and with which kernel settings. It changes kernel settings: only for a throw-away machine.
- `frames.sh`: the page test of WP-02 in one browser without a screen.

No model is called and no key is used. Packages are pinned by lock files and installed without their install scripts.
