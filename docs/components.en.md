# Components and installation

[简体中文](components.md)

Agentic Complex's installer holds seven component types, with a separate `characters.<id>` component for each character. Both macOS and Windows have releases: on macOS one `Agentic Complex.app`; on Windows `tools/release/package_windows.py` assembles the `Agentic Complex\` directory, released as a Velopack `Setup.exe` and a portable zip (layout in [Windows portable directory](../tools/release/README.en.md#windows-portable-directory)), and the C11 manifests and composition locks name the platform `windows-x64`. File locations below are the macOS ones. `voice.gsv`, `props.cardtable` and `service.mocap` are not in the installer and are downloaded when needed, see [Downloadable components](#5-downloadable-components).

## 1. Components

| ID | Contents | Dependencies | Location |
|---|---|---|---|
| `host` | The Electron shell `MacOS/AgenticComplex` with its `Resources/app/`, and the platform helper `MacOS/ac-helper`. Resolves components and supervises subprocesses. | C6 and C9 interfaces provided by agentd | Fixed paths in the app |
| `renderer` | Metal renderer `MacOS/AgenticComplexMetalAvatar` (also serves the character page preview) | — | Fixed paths in the app |
| `web-ui` | Web UI in `ui/` and bridge routing table in `ui-bridge/` | — | `Contents/Resources/components/web-ui/` |
| `runtime.python` | CPython (stdlib in `python312.zip`) and agentd's Python dependencies, all with precompiled .pyc. Entrypoint `bin/agentic-complex-python`. | — | `Contents/Resources/components/<ID>/` |
| `agentd` | agentd code (with precompiled .pyc), `content/`, `agentd_launcher.py`, and tools such as `character_tool.py` | `runtime.python` | As above |
| `harness.pi` | Node and the Pi runtime | — | As above |
| `characters.<id>` | One character package | — | As above |

- Each component directory contains a `component.json` with its ID, version, file count and size, entrypoints, and dependencies. Host and renderer files stay at their designated paths within the app. Other components use `payload/`.
- The browser extension in `agent/browser` is installed separately from the release.

## 2. Install and run

The support directory is `~/Library/Application Support/<distribution-id>/` (`%APPDATA%\<distribution-id>\` on Windows). The ID comes from the `id` field in `Contents/Resources/distribution.json` (`resources\distribution.json` on Windows). The release ID is `local.agenticcomplex.companion`. Settings, the character library, and logs stay in this directory when the app is replaced.

Updates: an installed app checks for updates after launch and every 6 hours, tells you when a new version is out, and downloads it only after you confirm. Under Settings › About you can check now and pick the stable or development **Update Channel**. To update by hand, on macOS quit Agentic Complex, replace the old `Agentic Complex.app` with the new one, and launch it; on Windows run the new version's `Setup.exe`.

## 3. Missing components

On launch, the host reads the composition lock and checks every component's manifest, entrypoints, and dependencies. It records failed components in the `missing_components` map (ID to reason) in `<support-dir>/config.json`. Their subprocesses stay stopped. `web-ui` is the exception: when it fails, the launch preparation fails, the main window shows that the interface component can't be used, the reason, and the next step (download the full installer again), and config.json is not written. A packaged app serves pages only from `web-ui` and never reads the repo's `web/dist`.

Reasons include `componentMissing`, `manifestInvalid`, `manifestMismatch`, `entrypointMissing`, and `requirementUnmet`. An unmet dependency also marks a component as missing. For example, missing `runtime.python` marks `agentd` with `requirementUnmet`.

The menu bar shows one row per subprocess. The renderer is labeled 「角色」, and agentd is labeled 「后台」.

| Missing component | Menu bar or window feedback | What still works |
|---|---|---|
| `renderer` | 「角色」 reports a missing renderer component. | Background service and web panels |
| `agentd` | 「后台」 reports a missing agentd component. Character and animation imports report the same missing component. | Character display |
| `runtime.python` | 「后台」 reports missing agentd. | Character display |
| A `characters.<id>` component, with an existing character library | — | The host continues with the existing library and logs `seed migration deferred`. |
| `agentd`, `runtime.python`, or a `characters.<id>` component on first launch without a character library | 「角色」 and 「后台」 report that the missing `<ID>` component prevents character library setup. | Menu bar. Supply the component and relaunch to build the library. |
| `web-ui` | The main window opens the fallback page Startup Preparation Failed: the interface component can't be used (`web-ui <reason>`), download the full installer again; the menu bar shows Config error: with the same sentence. | Only the menu bar; neither the character nor the background service starts. |

The host restarts crashed subprocesses with backoff and marks them as failed after five crashes in 300 seconds. Renderer exit code 78 (package and program version mismatch) or 69 (GPU unavailable) goes directly to the failed state.

## 4. Run components independently

The commands below can run without other release components installed. `<python>` means `bin/agentic-complex-python` from runtime.python, or `agent/.venv/bin/python -I -B` in the checkout. `<agentd>` means the agentd component's `payload/`. In the checkout, the launcher is `app/Resources/agentd_launcher.py` and the Python source directory is `agent/agentd`.

| Component | Run independently | When a peer is absent | Gate suite |
|---|---|---|---|
| `host` | Prepare [Electron](development.en.md) and run `npm --prefix app/electron run build`. In `app/electron`, run `AAC_ELECTRON_E2E=1 node test/count.mjs ELECTRON-E2E test/e2e-headless.test.ts`. The shell supervises this checkout’s agentd and a simulated renderer with no window. | Check process recovery, approval responses and shutdown order. | `electron-e2e` |
| `renderer` | `Agentic Complex.app/Contents/MacOS/AgenticComplexMetalAvatar --describe` prints supported interface versions. Omitting `--agentic-complex-host-socket` runs the renderer independently of Companion. | If agentd is unavailable it reports `configuration_unavailable`, retries periodically, and continues showing the character. | — |
| `web-ui` | Run `npm --prefix web run dev` and open `/main.html#/overview`. The fake bridge supplies host and agentd responses. | — | `web-unit`, `web-visual` |
| `runtime.python` | `<python> -c 'import sys; print(sys.version)'` | — | Release `artifact_smoke.py` |
| `agentd` | `<python> <agentd>/agentd_launcher.py --agentd-dir <agentd>/agentd -- --port 0 --state-dir <dir> --character-catalog <library>/current.json`. Port 0 asks the operating system to choose a port, written to `<dir>/ui-runtime.json`. Without `--character-catalog` (and without `AGENTD_DEV_CATALOG`) agentd has no library and starts without a character. Use `-- --describe` to print contract versions. | Runs without the host. | `agentd-unit` (including `test_c9_process.py`) |
| `characters.<id>` | `<python> <agentd>/agentd/character_tool.py validate <character-package-dir>` | — | `agentd-unit` (`test_character_library.py`) |
| Browser extension (separate from the release) | `node --test agent/browser/extension/test_*.mjs` | The native host runs and reports that agentd is unavailable. | `browser-unit` |

Components exchange data through their interfaces. Check each entry point in the table, then verify that the app starts and loads the components it needs.

## 5. Downloadable components

agentd's component store installs components downloaded from the catalog under `components/` in the local support directory (`~/Library/Application Support/AgenticComplex/components/` on macOS, `%LOCALAPPDATA%\Agentic Complex\components\` on Windows; `--component-store` selects another). `<id>/<version>/` is a C11 component directory (`component.json` and `payload/`), and `installed.json` records the installed version of each id. agentd only installs and removes them and starts none, except `service.mocap`. The shell passes this directory to agentd as `--component-store` and reads `installed.json` each time it starts agentd: when `harness.pi`, `voice.gsv` or `voice.breeze` has a valid installed copy (manifest id, version and platform match, entrypoints exist, requirements are met), that copy runs; otherwise `companion.log` gets one line with the reason. The app bundles a copy of `harness.pi` and `voice.breeze`, which runs then; `voice.gsv` is absent. After a component is installed or removed under Settings › About › 组件, the shell restarts agentd and the new composition takes effect from that start. Installation, removal and the routes are in [agentd · components](architecture/agentd.en.md#components).

`props.cardtable` holds the card table's 3D props; its version is `PROPS_VERSION` in `tools/release/build_components.py`, raised only when the props change. `voice.gsv` holds the local gsv.cpp engine's `gsv_server` and text front end, which runs on the app's `runtime.python`: its `requires` names that version, and its own version is the one in `voice/gsv/lock.json`. `voice.breeze` holds the local Breeze engine's `breeze-server` (entrypoint `server`; on Windows with the VC++ runtime, and no model). The shell writes it to config.json's `breeze_server` and passes it to agentd as `--breeze-server`; without it Breeze is unavailable. Breeze's models are not in the component: the user downloads or imports them in **Features › Voice**, see [Speech synthesis service · The local Breeze engine](architecture/voice.en.md#the-local-breeze-engine).

`service.mocap` holds the video motion capture service's Python, packages, InstantHMR code and models (on Windows also the CUDA libraries onnxruntime needs). The user installs it from the motion capture service's card, where the connection is 应用内置, and agentd runs it. `python3 -I tools/release/build_mocap_component.py --version <version> --out <dir>`, run on the system it is for (an Apple Silicon Mac, or Windows with an NVIDIA GPU), writes the archive and its catalog entry and checks that the models run on the GPU; its locks are `mocap/requirements-instant-*.lock`, and it needs Python 3.12.

The catalog is `components-index.json` at `--component-index <url>`, downloaded over HTTPS; a packaged app uses the one of its own release; each component archive is checked against the catalog's `sha256`.

Packaging a release writes the first two to `components/` in the release directory: for each, `<id>-<version>-<platform>.tar.gz` and its catalog entry `<id>-<platform>.json`. `tools/release/publish_github.py` uploads them and adds the entries to that release's `components-index.json`; `service.mocap` is added with `--component <entry>`.
