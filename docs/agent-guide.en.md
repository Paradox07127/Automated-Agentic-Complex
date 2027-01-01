# Development guide for coding agents

[简体中文](agent-guide.md) · [Documentation index](README.en.md)

Use this map to locate the relevant code and checks. See [CONTRIBUTING.md](../CONTRIBUTING.md) for contribution rules.

## The project

Agentic Complex is a cross-platform 3D desktop character companion and modular personal agent framework: an Electron shell carries the web UI and supervises the Python backend `agentd`, the platform helper and the character renderer. Features are in the [product guide](product.en.md).

## Process map

The web UI (`web/`, React) runs in the windows of the Electron shell (`app/electron/`) and calls the main process's ops through `window.agenticComplex`, set up by the preload. The shell starts and supervises `agentd` (`agent/agentd/`, listening on 127.0.0.1 only), the platform helper (`app/helpers/mac`, `app/helpers/windows`, protocol C12) and the character renderer (protocol C3). A page reaches agentd only through `agentd.request`, as `protocol/ui-bridge/routes.json` allows. Interfaces between processes are defined under `protocol/`: each numbered directory holds one interface's definitions, examples or validator, and the web bridge's ops and routes are in `protocol/ui-bridge/`.

- The whole picture and the top-level directories: [architecture/overview.en.md](architecture/overview.en.md)
- Shell and helper: [architecture/shell.en.md](architecture/shell.en.md)
- agentd: [architecture/agentd.en.md](architecture/agentd.en.md); tool authorization: [architecture/tool-gateway.en.md](architecture/tool-gateway.en.md)
- Web UI: [architecture/web-ui.en.md](architecture/web-ui.en.md)
- Character packages, motion and voice: [architecture/characters.en.md](architecture/characters.en.md), [architecture/voice.en.md](architecture/voice.en.md)

**The renderer is not in this repository.** The macOS Metal host and the Windows `efw.exe` are private components that are not in this repository and ship only in releases. A public checkout has no renderer and shows characters as text; do not write code or tests for it, and open an issue for rendering problems.

## Environment

Setting up Node, `agent/.venv` and the Pi runtime is in [Development · Environment](development.en.md#environment). Run the commands below from the repository root.

## Build and test

See [Development](development.en.md) for dependencies, builds and full test commands. Run a focused test from the repository root after setup.

```sh
(cd web && npx vitest run tests/unit/error-notice.test.tsx)
(cd app/electron && node --test test/switch.test.ts)
(cd agent/agentd/tests && AGENTD_DEV_CATALOG="$PWD/fixtures/characters/current.json" ../../.venv/bin/python -I -m unittest discover -s . -p 'test_error_record.py')
```

### Protocol and generators

Use `--write` after a registry changes. Use `--check` to compare the generated files.

```sh
python3 -I protocol/tools/gen_all.py --write    # plug-ins, settings, routes, C12, event pools, error codes, voice reasons, messages
python3 -I protocol/tools/gen_all.py --check
python3 -I protocol/tools/gen_errors.py --check # the error code table alone
agent/.venv/bin/python -I -m unittest discover -s protocol/tools/tests -p 'test_*.py'
cd protocol/C3-host-ipc && python3 -I validate.py   # C3 examples
```

### Gate

See [Development · Verification gates](development.en.md#verification-gates) for public CI, change selection and caching.

## Dev Console

```sh
python3 -I tools/dev/dev_console.py
```

It starts vite with hot reload (`127.0.0.1:5190`) and the real Electron shell, which supervises agentd (port `48790`) and the helper; the console is at `http://127.0.0.1:48780/`, where you pick a worktree per component and read logs and agentd's traces. `--check` starts everything once, stops, and prints one pass or fail line. The dev build keeps its settings, data and logs in `.local/cache/dev-console/` and leaves the installed app's directories alone. All options: [Development · Local development](development.en.md#local-development-dev-console).

## Hard rules

- **Absolute imports in agentd**: `from infra.store import ...`, `from observation.blacklist import ...`; when moving a module, change its callers and leave no forwarding module. See [agentd · Development conventions](architecture/agentd.en.md#development-conventions).
- **A new HTTP route**: add a `Route(...)` to `REGISTRY` in `agent/agentd/route_registry.py`, with the plug-ins it answers for in `plugins` (`()` for none), then run `python3 -I protocol/tools/gen_routes.py --write` (or `gen_all.py --write`), which rewrites `protocol/ui-bridge/routes.json` and the web's `agentd-routes.generated.ts`. A path outside the registry answers 404.
- **agentd store tables**: the stores of what agentd records by itself (`observation/timeline.py`, `observation/attention.py`, and `activity.sqlite` with the trace events and screen records, opened through `open_derived` in `infra/store.py`) add 1 to their `SCHEMA_VERSION` (`ACTIVITY_VERSION` in `infra/store.py`) with every change of a table or of the stored shape; a file at another version is emptied and rebuilt, with no migration. A table that is only added to `activity.sqlite` needs no new number: it is made when the file opens, and a new number would empty the user's coding records. A damaged file starts over empty too: after an unclean end it is checked when it opens, otherwise once agentd is ready, for the next start. The user store `agentd.sqlite` has its tables in `SCHEMA` of `infra/store.py` and its version in `USER_VERSION`; what a user must not lose goes there, a change of a table gets a step in `MIGRATIONS`; once it is written at a higher version, an older agentd refuses to open it (`local_data_newer_version`).
- **Plug-in switches**: each plug-in's default and settings rows are registered in `protocol/plugins/plugins.json`; after a change run `python3 -I protocol/tools/gen_plugins.py --write`, whose output the shell, the web UI and agentd read.
- Add user-facing failures to `protocol/errors/errors.json`, their words in three languages to `protocol/i18n/<language>/errors.json`, and regenerate with `python3 -I protocol/tools/gen_errors.py --write`. Verify that the affected screen explains the failure and offers a working action.
- **Cross-platform**: `app/electron/src/common/` does not branch on the platform; platform differences go in `app/electron/src/main/platform/`, and `python3 -I tools/qa/layer_guard.py "$PWD"` checks it. Windows differences are in [Electron shell · Windows differences](architecture/shell.en.md#windows-differences).
- **Assets and privacy**: no game assets, character packages, keys or personal information in the repository; tests use data you made yourself. Logs and error records hold no prompts, conversation text, tool input or secrets.

## Troubleshooting

Every error in the interface and the logs has a code. Look it up in the error code table at the end of [troubleshooting.en.md](troubleshooting.en.md) for its reason and fix, then use the same page to find the logs (`error.jsonl`, `agentd-error.jsonl`) and to read a turn's trace (`trace_events` in `activity.sqlite`, opened read-only).

## Documentation conventions

`docs/` describes the current state only: no change history, no paths of one machine, no release procedure. Documents with an English version come in pairs (`X.md`, `X.en.md`); change both together.
