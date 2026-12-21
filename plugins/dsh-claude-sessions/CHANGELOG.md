# Changelog

All notable changes to `@fesmazz/dsh-claude-sessions`.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Wave W1 scaffold: an installable bundle that resolves and activates without registering anything, plus the docs-lint, hygiene and static scanners and their negative controls.
- Configuration normalization (`config.js`): `normalizeConfig` and `CONFIG_KEYS` for the union table of `ui.md` section 5, with defaults, validation, removed-key and ledger-path confinement warnings, and the `check-config-table.js` gate that keeps code, fixture and table in step.
