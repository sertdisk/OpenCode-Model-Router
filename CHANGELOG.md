# Changelog

All notable changes to OpenCode Model Router are documented here. This project follows [Semantic Versioning](https://semver.org/).

## [0.4.1] - 2026-12-23

### Fixed
- Web UI **Apply** (`Uygula`) button no longer stays permanently disabled after its first use: `setBusy()` now clears the `disabled` flag when the request finishes instead of preserving the busy-state value. Previously applying once locked the button until a page reload, so saved chain changes could not be applied from the UI.

## [0.4.0] - 2026-12-17

### Added
- **OpenCode 2.6.1 (V2 plugin API) compatibility:** reads agents through `ctx.agent.list()` and models through `ctx.model.list()` (`{ location, data }` envelopes), uses `ctx.provider.list()` / `ctx.plugin.list()` probes, and runs transform callbacks synchronously as required by the current API.
- **Universal agent assignment:** Apply and plugin startup apply each state chain's primary model through `ctx.agent.transform` to every agent OpenCode reports — including subagents, custom agents, and hidden maintenance agents (`compaction`, `summary`, `title`) that have no config block.
- **Built-in retry fallback:** for agents not managed by oh-my-opencode-slim (and plain OpenCode setups), a `ctx.session.hook("retry")` handler reads the state chain, calls `ctx.session.switchModel` for the next step, and re-queues the request (`primary → secondary → tertiary`).
- **JSONC oh-my-opencode-slim config support:** `oh-my-opencode-slim.jsonc` is parsed (comments/trailing commas) for fallback ownership and updated on Apply with a `.model-router.bak` backup.
- `tools/compat-test.mjs` — mocked OpenCode 2.6.1 compatibility and end-to-end functionality test suite.
- `tools/reload-test.mjs` — plugin reload regression test (web listener survives reload).

### Changed
- Apply now reports `runtimeApplied` and calls `ctx.agent.reload()` so runtime model assignments apply live.
- Host config updates support both OpenCode V2 `agents.<agent>.model` and legacy `agent.<agent>.model` blocks; the JSONC regex fallback updates both and preserves comments.
- Host config writes preserve/emit reasoning variants as `provider/model#variant`; the runtime transform keeps an existing variant when the chain step has none.
- The `/model-router` command lists active models from `ctx.model.list()` again, forwards `delivery`, and reflects the new fallback behavior.
- Web UI Apply toast counts the union of config-applied and runtime-applied agents.

### Fixed
- Fixed router fallback being skipped when oh-my-opencode-slim is active but its own fallback is disabled (`fallback.enabled: false`, `disabled_hooks: ["foreground-fallback"]`) or the agent is in `disabled_agents`.
- Prevented double model switching when the oh-my config is a commented `.jsonc` file.
- Updated the package peer dependency to `@opencode/plugin >=2.6.1`.
- Updated README (EN/TR), dev-server mocks, and docs for OpenCode 2.6.x behavior.

## [0.3.1]

- Previous release: per-agent primary/secondary/tertiary chains, local web UI, visibility-aware model picker, oh-my-opencode-slim integration.
