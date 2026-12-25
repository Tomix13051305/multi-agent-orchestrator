# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [1.0.0] - 2026-12-25

First public version.

### Added

- Agents `codex`, `gpt`, `gemini` and `local` behind one interface with common statuses
- Independent review, on by default, with strict JSON verdicts and up to three cycles
- SQLite storage for tasks, attempts, limits and plans; hash-chained audit log
- Secret scanner for answers, errors and changed files; prompt-injection filter for inputs
- Project copies, reduced environment, optional Docker mode (not yet run against a real Docker installation), and `mao apply` with conflict checks
- Routing by pass rate with retries, limits per provider and the local model as last reserve
- Plans with dependencies, parallel steps and resume
- MCP server, local web dashboard, benchmark with 24 checkable tasks
- CI on Linux and Windows with a gitleaks scan of the whole history
