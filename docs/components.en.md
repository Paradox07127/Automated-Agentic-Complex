# Components and installation

[简体中文](components.md)

Agentic Complex's installer holds six component types and no characters. Both macOS and Windows have releases: on macOS one `Agentic Complex.app`; on Windows `tools/release/package_windows.py` assembles the `Agentic Complex\` directory, released as a Velopack `Setup.exe` and a portable zip (layout in [Windows portable directory](../tools/release/README.en.md#windows-portable-directory)), and the C11 manifests and composition locks name the platform `windows-x64`. File locations below are the macOS ones. `voice.gsv`, `props.cardtable` and `service.mocap` are not in the installer and are downloaded when needed, see [Downloadable components](#5-downloadable-components).

## 1. Components

| ID | Contents | Dependencies | Location |
|---|---|---|---|
| `host` | The Electron shell `MacOS/AgenticComplex` with its `Resources/app/`, and the platform helper `MacOS/ac-helper`. Supervises subprocesses. | C6 and C9 interfaces provided by agentd | Fixed paths in the app |
| `renderer` | Metal renderer `MacOS/AgenticComplexMetalAvatar` (also serves the character page preview) | — | Fixed paths in the app |
| `web-ui` | Web UI in `ui/` and bridge routing table in `ui-bridge/` | — | `Contents/Resources/components/web-ui/` |
| `runtime.python` | CPython (stdlib in `python312.zip`) and agentd's Python dependencies, all with precompiled .pyc. Entrypoint `bin/agentic-complex-python`. | — | `Contents/Resources/components/<ID>/` |
| `agentd` | agentd code (with precompiled .pyc), `content/`, `agentd_launcher.py`, and tools such as `character_tool.py` | `runtime.python` | As above |
| `harness.pi` | Node and the Pi runtime | `agentd` | As above |

- Each component directory contains a `component.json` with its ID, version, file count and size, entrypoints, and dependencies. Host and renderer files stay at their designated paths within the app. Other components use `payload/`.
- The browser extension in `agent/browser` is installed separately from the release.

## 2. Install and run

The support directory is `~/Library/Application Support/<distribution-id>/` (`%APPDATA%\<distribution-id>\` on Windows). The ID comes from the `id` field in `Contents/Resources/distribution.json` (`resources\distribution.json` on Windows). The release ID is `local.agenticcomplex.companion`. Settings, the character library, and logs stay in this directory when the app is replaced.

Updates: an installed app checks for updates after launch and every 6 hours, tells you when a new version is out, and downloads it only after you confirm. Under Settings › About you can check now and pick the stable or development **Update Channel**. To update by hand, on macOS quit Agentic Complex, replace the old `Agentic Complex.app` with the new one, and launch it; on Windows run the new version's `Setup.exe`.

## 3. Missing components

The bundled `renderer`, `runtime.python`, `agentd` and `web-ui` have fixed places in the app (`app/electron/src/main/components.ts`). The host does not check them at launch and writes nothing about them to config.json. When one is gone, its subprocess fails to start and the rest goes on. `web-ui` is the exception: without it the launch preparation fails, the main window shows that the interface component can't be used and the next step (download the full installer again), and config.json is not written. A packaged app serves pages only from `web-ui` and never reads the repo's `web/dist`. Only the release tools use the composition lock.

The menu bar shows one row per subprocess. The renderer is labeled 「角色」, and agentd is labeled 「后台」.

| Missing component | Menu bar or window feedback | What still works |
|---|---|---|
| `renderer` | 「角色」 failed: the program was not found, with its path. | Background service and web panels |
| `agentd` | 「后台」 keeps crashing and is tried again about once a minute. | Character display |
| `runtime.python` | 「后台」 failed: the program was not found, with its path. | Character display |
| `web-ui` | The main window opens the fallback page Startup Preparation Failed: the interface component can't be used, download the full installer again; the menu bar shows Config error: with the same sentence. | Only the menu bar; neither the character nor the background service starts. |

The host restarts crashed subprocesses with backoff. After five crashes in 300 seconds it marks them as failed and starts them again every 60 seconds. Renderer exit code 78 (package and program version mismatch) or 69 (GPU unavailable) goes directly to the failed state.

## 4. Run components independently

The commands below can run without other release components installed. `<python>` means `bin/agentic-complex-python` from runtime.python, or `agent/.venv/bin/python -I -B` in the checkout. `<agentd>` means the agentd component's `payload/`. In the checkout, the launcher is `app/Resources/agentd_launcher.py` and the Python source directory is `agent/agentd`.

| Component | Run independently | When a peer is absent | Gate suite |
|---|---|---|---|
| `host` | Prepare [Electron](development.en.md) and run `npm --prefix app/electron run build`. In `app/electron`, run `AAC_ELECTRON_E2E=1 node test/count.mjs ELECTRON-E2E test/e2e-headless.test.ts`. The shell supervises this checkout’s agentd and a simulated renderer with no window. | Check process recovery, approval responses and shutdown order. | `electron-e2e` |
| `renderer` | `Agentic Complex.app/Contents/MacOS/AgenticComplexMetalAvatar --describe` prints supported interface versions. Omitting `--agentic-complex-host-socket` runs the renderer independently of Companion. | If agentd is unavailable it reports `configuration_unavailable`, retries periodically, and continues showing the character. | — |
| `web-ui` | Run `npm --prefix web run dev` and open `/main.html#/overview`. The fake bridge supplies host and agentd responses. | — | `web-unit`, `web-visual` |
| `runtime.python` | `<python> -c 'import sys; print(sys.version)'` | — | Release `artifact_smoke.py` |
| `agentd` | `<python> <agentd>/agentd_launcher.py --agentd-dir <agentd>/agentd -- --port 0 --state-dir <dir> --character-catalog <library>/current.json`. Port 0 asks the operating system to choose a port, written to `<dir>/ui-runtime.json`. Without `--character-catalog` (and without `AGENTD_DEV_CATALOG`) agentd has no library and starts without a character. Use `-- --describe` to print contract versions. | Runs without the host. | `agentd-unit` (including `test_c9_process.py`) |
| Browser extension (separate from the release) | `node --test agent/browser/extension/test_*.mjs` | The native host runs and reports that agentd is unavailable. | `browser-unit` |

Components exchange data through their interfaces. Check each entry point in the table, then verify that the app starts and loads the components it needs.

## 5. Downloadable components

agentd's component store installs components downloaded from the catalog under `components/` in the local support directory (`~/Library/Application Support/AgenticComplex/components/` on macOS, `%LOCALAPPDATA%\Agentic Complex\components\` on Windows; `--component-store` selects another). `<id>/<version>/` is a C11 component directory (`component.json` and `payload/`), and `installed.json` records the installed version of each id. agentd only installs and removes them and starts none, except `service.mocap`. The shell passes this directory to agentd as `--component-store` and reads `installed.json` each time it starts agentd: when `harness.pi`, `voice.gsv` or `voice.breeze` has a valid installed copy (newer than the one the app bundles, manifest id, version and platform match, entrypoints exist, the app meets its `requires`), that copy runs; otherwise `companion.log` gets one line with the reason. The app bundles a copy of `harness.pi` and `voice.breeze`, which runs then; `voice.gsv` is absent. After a component is installed or removed under Settings › About › 组件, the shell restarts agentd and the new composition takes effect from that start. Installation, removal and the routes are in [agentd · components](architecture/agentd.en.md#components).

The version of `harness.pi` is Pi's own followed by a number (such as `1.10.0.2874512345`). Packaging derives the number from Pi's `package-lock.json`, the Node lock and `pi_install_runtime.py`, which decides what of Pi the bundle keeps; it changes when one of them does, needs no edit by hand and has no order. The component names it in `requires` as `endfield-pi-runtime` and `agentd` provides it, so an app runs only the copy made for it; `OLDEST` refuses older copies without the number. The components page shows Pi's own version alone.

`props.cardtable` holds the card table's 3D props; its version is `PROPS_VERSION` in `tools/release/build_components.py`, raised only when the props change. `voice.gsv` holds the local gsv.cpp engine's `gsv_server` and text front end, which runs on the app's `runtime.python`; its version is the one in `voice/gsv/lock.json`, which must rise when what it is built from changes (the build fails while `inputs` in that file does not match) or when Python's minor version does (`publish_github.py` refuses the upload when only Python changed). `voice.breeze` holds the local Breeze engine's `breeze-server` (entrypoint `server`; on Windows with the VC++ runtime, and no model). The shell passes it to agentd as `--breeze-server`; without it Breeze is unavailable. Breeze's models are not in the component: the user downloads or imports them in **Features › Voice**, see [Speech synthesis service · The local Breeze engine](architecture/voice.en.md#the-local-breeze-engine).

`service.mocap` holds the video motion capture service's Python, packages, InstantHMR code and models (on Windows also the CUDA libraries onnxruntime needs). The user installs it from the motion capture service's card, where the connection is 应用内置, and agentd runs it. `python3 -I tools/release/build_mocap_component.py --version <version> --out <dir>`, run on the system it is for (an Apple Silicon Mac, or Windows with an NVIDIA GPU), writes the archive and its catalog entry and checks that the models run on the GPU; its locks are `mocap/requirements-instant-*.lock`, and it needs Python 3.12.

The catalog is `components-index.json` at `--component-index <url>`, downloaded over HTTPS; each component archive is checked against the catalog's `sha256`. Packaged apps of every version read the same one, on the repository's fixed release with the tag `downloads` (apps published before that read the one of their own release).

The catalog can hold several versions of a component; old ones are not deleted. Each entry says in `requires` what it needs: `voice.gsv` the minor version of `runtime.python` (such as `3.12`), `props.cardtable` the card table format `endfield-cardtable`. An app provides the `id`, `version` and `provides` in the `component.json` of each component it bundles; `renderer` provides the table format, which packaging reads from `kTableSchema` in the renderer's source. A requirement is met by the same version or by one it is the leading parts of (`3.12` by `3.12.9`). The app also uses no component older than `OLDEST` in `protocol/ui-bridge/components.mts` says. The app offers the newest version it meets. When it meets none, Settings › About › 组件 says that no download fits this version of the app; a withdrawn component gives the reason for that first. When an app update leaves an installed version unmet, its row says it needs an update, and 更新 replaces it with one that fits.

Packaging a release writes the first two to `components/` in the release directory: for each, `<id>-<version>-<platform>.tar.gz` and its catalog entry `<id>-<platform>.json`. `tools/release/publish_github.py` uploads them to the `downloads` release and adds the entries to the `components-index.json` there; `service.mocap` is added with `--component <entry>`. The steps are in [release tools](../tools/release/README.en.md#windows-portable-directory).
