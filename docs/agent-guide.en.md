# Development guide for coding agents

[简体中文](agent-guide.md) · [Documentation index](README.en.md)

This page is a map for coding agents changing code in this repository, and for contributors new to it: a line or two per topic, with links to the documents that hold the details. Contribution rules (no game assets, one change per pull request, a bug fix comes with a test) are in [CONTRIBUTING.md](../CONTRIBUTING.md).

## The project

Agentic Complex is a cross-platform 3D desktop character companion and modular personal agent framework: an Electron shell carries the web UI and supervises the Python backend `agentd`, the platform helper and the character renderer. Features are in the [product guide](product.en.md).

## Process map

The web UI (`web/`, React) runs in the windows of the Electron shell (`app/electron/`) and calls the main process's ops through `window.agenticComplex`, set up by the preload. The shell starts and supervises `agentd` (`agent/agentd/`, listening on 127.0.0.1 only), the platform helper (`app/helpers/mac`, `app/helpers/windows`, protocol C12) and the character renderer (protocol C3). A page reaches agentd only through `agentd.request`, as `protocol/ui-bridge/routes.json` allows. Every interface between processes is under `protocol/`, one numbered directory each, with its validator and examples.

- The whole picture and the top-level directories: [architecture/overview.en.md](architecture/overview.en.md)
- Shell and helper: [architecture/shell.en.md](architecture/shell.en.md)
- agentd: [architecture/agentd.en.md](architecture/agentd.en.md); tool authorization: [architecture/tool-gateway.en.md](architecture/tool-gateway.en.md)
- Web UI: [architecture/web-ui.en.md](architecture/web-ui.en.md)
- Character packages, motion and voice: [architecture/characters.en.md](architecture/characters.en.md), [architecture/voice.en.md](architecture/voice.en.md)

**The renderer is not in this repository.** The macOS Metal host and the Windows `efw.exe` are private components that are not in this repository and ship only in releases. A public checkout has no renderer and shows characters as text; do not write code or tests for it, and open an issue for rendering problems.

## Environment

Setting up Node, `agent/.venv` and the Pi runtime is in [Development and release · Environment](development.en.md#environment). Run the commands below from the repository root.

## Build and test

### Web (`web/`)

```sh
npm --prefix web ci --ignore-scripts
npm --prefix web run check            # tsc --noEmit
npm --prefix web test                 # vitest, every unit test
npm --prefix web run check:copy       # on-screen text rules
npm --prefix web run check:boundary   # demo boundary
npm --prefix web run check:routes     # route contract
npm --prefix web run build
cd web && npx vitest run tests/unit/error-notice.test.tsx   # one file
```

To work on the web UI without the shell: `npm --prefix web run dev`, which uses the built-in fake bridge and demo data. The checks' rules are in [Web UI](architecture/web-ui.en.md).

### Electron shell (`app/electron/`)

```sh
npm --prefix app/electron ci
npm --prefix app/electron run check   # tsc --noEmit
npm --prefix app/electron test        # node --test 'test/**/*.test.ts'
cd app/electron && node --test test/switch.test.ts   # one file
```

Dependencies installed with `npm ci --ignore-scripts` lack the Electron runtime; before a test that opens a window run `node app/electron/node_modules/electron/install.js`. The `app/electron` tests also run on Windows: a case that needs a Unix socket or `/bin/sh` must skip on win32.

### agentd (`agent/agentd/`)

agentd's tests need the Python of `agent/.venv` and `AGENTD_DEV_CATALOG` pointing at the test character library:

```sh
cd agent/agentd/tests
AGENTD_DEV_CATALOG="$PWD/fixtures/characters/current.json" ../../.venv/bin/python -I -m unittest discover -s . -p 'test_*.py'
AGENTD_DEV_CATALOG="$PWD/fixtures/characters/current.json" ../../.venv/bin/python -I -m unittest discover -s . -p 'test_error_record.py'
```

The first runs everything (thousands of cases, several minutes); the second one file.

### Protocol and generators (`protocol/`)

After a registry changes, the generators in `protocol/tools/` write the generated files; `--check` only compares:

```sh
python3 -I protocol/tools/gen_all.py --write    # routes, plug-ins, C12, event pools, error codes
python3 -I protocol/tools/gen_all.py --check
python3 -I protocol/tools/gen_errors.py --check # the error code table alone
agent/.venv/bin/python -I -m unittest discover -s protocol/tools/tests -p 'test_*.py'
cd protocol/C3-host-ipc && python3 -I validate.py   # C3 examples
```

### Gate

`python3 -I tools/qa/gate.py --profile public` runs every suite of the public repository and needs no private assets or GPU. After changing documents or moving directories, also run `python3 -I tools/qa/check_paths.py --links`. Profiles and caching are in [Development and release · Gate](development.en.md).

## Dev console

```sh
python3 -I tools/dev/dev_console.py
```

It starts vite with hot reload (`127.0.0.1:5190`) and the real Electron shell, which supervises agentd (port `48790`) and the helper; the console is at `http://127.0.0.1:48780/`, where you pick a worktree per component and read logs and agentd's traces. `--check` starts everything once, stops, and prints one pass or fail line. The dev build keeps its settings, data and logs in `.local/cache/dev-console/` and leaves the installed app's directories alone. All options: [Development and release](development.en.md).

## Hard rules

- **Absolute imports in agentd**: `from infra.store import ...`, `from observation.blacklist import ...`; when moving a module, change its callers and leave no forwarding module. See [agentd](architecture/agentd.en.md).
- **A new HTTP route**: add a `Route(...)` to `REGISTRY` in `agent/agentd/route_registry.py`, then run `python3 -I protocol/tools/gen_routes.py --write` (or `gen_all.py --write`), which rewrites `protocol/ui-bridge/routes.json` and the web's `agentd-routes.generated.ts`. A path outside the registry answers 404.
- **agentd store tables**: the derived observation stores (`observation/timeline.py`, `observation/attention.py`, opened through `open_derived` in `infra/store.py`) add 1 to their module's `SCHEMA_VERSION` with every change of a table or of the stored shape; a file at another version is emptied and rebuilt, with no migration. The user store `agentd.sqlite` has its tables in `SCHEMA` of `infra/store.py` and its version in `USER_VERSION`; once it is written at a higher version, an older agentd refuses to open it (`local_data_newer_version`).
- **Plug-in switches**: each plug-in's default, dependencies, routes and settings rows are registered in `protocol/plugins/plugins.json`; after a change run `python3 -I protocol/tools/gen_plugins.py --write`, whose output the shell, the web UI and agentd read.
- **Error codes**: a failure shown to the user passes only its code; reason, next step and fix actions live in `protocol/errors/errors.json`, and after a change you run `python3 -I protocol/tools/gen_errors.py --write`. Every code of the shell's `ERROR_CODES` (`app/electron/src/common/error-record.ts`) and of agentd's `CODES` (`agent/agentd/daemon/error_record.py`) needs a row; `protocol/tools/tests/test_errors.py` checks it.
- **Cross-platform**: `app/electron/src/common/` does not branch on the platform; platform differences go in `app/electron/src/main/platform/`, and `python3 -I tools/qa/xplat_guard.py "$PWD"` checks it. Windows differences are in [Electron shell](architecture/shell.en.md).
- **Assets and privacy**: no game assets, character packages, keys or personal information in the repository; tests use data you made yourself. Logs and error records hold no prompts, conversation text, tool input or secrets.

## Troubleshooting

Every error in the interface and the logs has a code. Look it up in the error code table at the end of [troubleshooting.en.md](troubleshooting.en.md) for its reason and fix, then use the same page to find the logs (`error.jsonl`, `agentd-error.jsonl`) and to read a turn's trace (`trace_events` in `agentd.sqlite`, opened read-only).

## Documentation conventions

`docs/` describes the current state only: no change history, no paths of one machine, no release procedure. Documents with an English version come in pairs (`X.md`, `X.en.md`); change both together.
