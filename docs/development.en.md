# Development

[简体中文](development.md)

## Environment

- **macOS (Primary platform)**: Apple Silicon, macOS 15 or later, and the Xcode Swift toolchain.
- Install Node.js 24.22.1 or later, as specified by `engines.node` in `web/package.json` and `app/electron/package.json`.
- From the repository root, create a Python 3.12 environment for `agentd` and install `agent/agentd/requirements.txt` and the release's bundled numpy (`app/packaging/requirements-content.lock`; the shell runs the MMD motion import with this environment):

  ```sh
  uv venv --python 3.12 agent/.venv
  uv pip install --python agent/.venv/bin/python -r agent/agentd/requirements.txt
  uv pip install --python agent/.venv/bin/python --require-hashes --only-binary=:all: -r app/packaging/requirements-content.lock
  ```

- Install the Pi SDK runtime into `.local/pi-runtime`. This step is required: **Pi** is the default character AI Engine, and the agentd unit tests use it too (`--npm` must be an absolute path to `npm`; see [Pi runtime notes](../agent/agentd/character_agent/pi-runtime/RUNTIME.md)):

  ```sh
  python3 -I agent/agentd/character_agent/harness/pi_install_runtime.py \
    --destination .local/pi-runtime --npm "$(which npm)" --platform darwin-arm64
  ```

- Create `.local/venvs/pipeline` for the character package tools in `characters/`, install `characters/agentic_complex_build/requirements-mmd.txt` (NumPy, enough for VMD import; the universal-interaction tools also need SciPy), and run the tools with `.local/venvs/pipeline/bin/python3`:

  ```sh
  uv venv --python 3.12 .local/venvs/pipeline
  uv pip install --python .local/venvs/pipeline/bin/python3 -r characters/agentic_complex_build/requirements-mmd.txt
  ```

- Keep assets out of version control. External tools generate character packages.
- **Windows x64 (WIP)**: Requires Visual Studio 2022 (C++ x64 build tools), Node.js ≥ 24.22.1, and Python 3.12 to build `ac-helper.exe`, the Electron shell, and the portable directory package (`efw.exe` is a private component and not in the public repository). See the [Windows](#windows) section below.

## Local development (Dev Console)

For day-to-day development, the Dev Console starts the Vite hot-reload server (`127.0.0.1:5190`) and the real Electron shell with one command—supervising `agentd` (port `48790`) and `ac-helper`, with no `.app` build. The renderer is a private component: without the renderer source in the checkout, the console neither builds nor starts a renderer, and characters show as text only.

```sh
python3 -I tools/dev/dev_console.py
# With the private renderer sources, build the renderer in release mode:
python3 -I tools/dev/dev_console.py --release-renderer
```

Open `http://127.0.0.1:48780/` to pick worktrees per component (`web`, `shell`, `agentd`, `renderer`) and inspect logs. `web` and `shell` restart individually; choosing an `agentd` or `renderer` worktree rebuilds and restarts the shell. It defaults to `--no-push-to-talk --no-attention`; additional shell arguments can be supplied via the UI or command line. The page also shows agentd's `/health` (with its `degraded` items), whether the renderer is linked and with which character (from the last `HOSTLINK` line in `companion.log` since the shell's start), and a note when the worktree has new commits since the shell's build. Logs can be filtered by text or narrowed to errors and warnings. Log timestamps sit in their own column, with a date row where the day changes. Beside the logs, `trace` and `runs` read agentd's state databases without writing: `trace` is `agentd.sqlite`'s `trace_events` (each turn's input, context, model start / first token / finish with model, tokens and duration, speech and settlement; without the `behavior.ticked` that comes every few seconds), and `runs` is `character-agent/runs.sqlite`'s run events and items (backend, model, step timings, tool calls, reply text). Both show the latest 1000 rows; `turn=` and `run=` carry the same id, so filtering by it lines up one turn. `frames` is every frame between agentd and the AI Engine runners: the console starts the shell with `AGENTD_FRAME_LOG=.local/cache/dev-console/agentd-state/harness-frames.jsonl`, which records `init` (system prompt, tool definitions and config, credentials as `[redacted]`), `query` (prompt and history), tool requests and results, text deltas and the `result` with usage. What an AI Engine adds to the system prompt itself, and its raw HTTP requests to the model service, do not pass through here and are not in it. Past 64 MiB the file becomes `harness-frames.jsonl.1` (replacing the one before) and a new file starts; the page reads the current file only.

- The dev build keeps its settings, data and logs in `.local/cache/dev-console/` and does not use the installed app's port `48800` or `~/Library/Application Support/`. The AI Engines' workspace is `~/AgenticComplex` by default, as in the installed app (change it under Settings › AI Engine › 工作区 (AI Engine › Workspace)); local AI Engines such as Codex also write their own directories, for example `~/.codex`.
- The agentd port is fixed at `48790`; the Dev Console has no option to change it. In a public checkout the Dev Console uses an empty library by default and starts without a character; `--catalog <current.json>` picks another library.
- Connect a model: the first start of the dev build opens the 首次设置 (first-run setup) assistant; you can close it. Then do one of these: enter an API key or sign in under Settings › AI Engine › 账号 (AI Engine › Account); or run `codex login` in a terminal first and then choose Codex under Settings › AI Engine. Without a model, a chat replies `pi_connection_missing`.

The console does this for each component:

- **web**: starts vite in the chosen worktree's `web` (`127.0.0.1:5190`, `EF_DEV_HMR_PORT=5190`), so page edits hot-reload. A worktree without `node_modules` first gets `npm ci` in its `web`.
- **shell**: in the chosen worktree's `app/electron` it runs `npm ci` and `node node_modules/electron/install.js` when needed, then `npm run build`; it builds the same worktree's `app/helpers/mac` with `swift build -c release`, and, when the renderer source exists, the renderer with `swift build` (`-c release` with `--release-renderer`); it writes config.json; once vite is up it starts `electron app/electron --config <config.json> --dev-web-server http://127.0.0.1:5190 --no-push-to-talk --no-attention [shell arguments…]`. The main window's and desktop panels' pages all come from vite with the real bridge (see [Electron shell · development mode](architecture/shell.en.md#development-mode)).
- **agentd**, **renderer**: run inside the shell. The console only picks their worktrees (written to `agentd_dir` and `avatar_executable` in config.json), and 应用 (Apply) rebuilds and restarts the shell. To restart agentd and the renderer without a rebuild, use the shell tray's 重启后台服务与角色 (Restart Background Service and Operator), which rereads config.json.

Ctrl-C stops the shell first (the shell stops the renderer, agentd and the helper in order), then vite.

config.json is in the main checkout's `.local/cache/dev-console/support/` (the shell's support directory, kept across runs). Each start recomputes `agentd_dir`, `python` (the main checkout's `agent/.venv`), `agentd_port` (`48790`), `support_dir`, `agentd_state_dir` (`.local/cache/dev-console/agentd-state`), `character_catalog` (the console's own copy of the library, below), `avatar_app` and `avatar_executable`, and keeps the other settings. Sensing and sharing switches it lacks are added as off, and, when `services` is absent, the three external services as off, like a packaged app's defaults. Before each start of the shell the console stages the built-in voice engine (`gsv_server` and its text front end) in `.local/cache/dev-console/voice-engine/` with `tools/dev/voice_engine.py` and writes it to config.json's `gsv_server` and `gsv_sidecar_script`: characters with a voice speak through it once the voice base model is downloaded in 首次设置 (first-run setup) or Settings. The same step stages the local Breeze engine's `breeze-server` in `voice-engine/breeze/` and writes it to config.json's `breeze_server` (the packaged app's `voice.breeze` component): `voice/breeze/build_mac.sh` on macOS and `voice/breeze/build_windows.py` on Windows build it from the sources and patches `voice/breeze/lock.json` pins, the result is cached in `.local/cache/breeze-server/<platform>-<key>/`, the key taken from `lock.json`, the build script and the patches so that nothing is rebuilt while they stay as they are, and the sources in `.local/cache/breeze-build/`; Breeze's models do not come with it, and are downloaded or imported in **Features › Voice**. The text front end runs on config.json's `python`, so `agent/.venv` needs the packages the release installs for it (`app/packaging/requirements-voice-frontend.lock`; its jieba and pyopenjtalk wheels are built by `tools/release/build_voice_wheels.py` into `.local/cache/voice-frontend-wheels/<platform>`): from the main checkout's root run `uv pip install --python agent/.venv/bin/python --require-hashes --only-binary=:all: --no-deps --find-links .local/cache/voice-frontend-wheels/darwin-arm64 -r app/packaging/requirements-voice-frontend.lock`. Without them characters give text only, and the voice's reason (`/diag`, `agentd.log`) is `engine_failed:sidecar_not_ready: ModuleNotFoundError: …`. When the engine cannot be built these two keys are left out and characters give text only; when `breeze-server` cannot be built `breeze_server` is left out and Breeze is unavailable; to use an external service, choose its connection under Features and enter the address, which is then kept. The console refuses to run when the port is the installed app's `48800`, when a directory falls inside the installed app's data directories, or when the shell arguments name `--config`.

Logs are in the main checkout's `.local/cache/dev-console/`: `web.log`, `shell.log` (build steps and Electron's output), and under the shell's support directory `support/logs/companion.log` (page sources logged as `DEV_WEB …`), `agentd.log`, `avatar.log` (the renderer) and `helper.log`. The console shows them all.

The console's own arguments (not passed to the shell): `--help`; `--release-renderer`; `--attention`, which leaves `--no-attention` out of the default arguments, so the shell reads the user's windows and input as the app does (her giving way, window scene and press reports need it); `--python <path>`, the Python agentd runs with; `--catalog <current.json>`, the character library (default: a copy of the release profile's library in the main checkout's `.local/dev-library/`, or an empty library there when the public profile names none: characters, motions and outfits imported in the console go there only); `--check`, below. When the shell or agentd does not start, the console prints one `dev console: …` line with the reason in the terminal and exits with 1.

```sh
python3 -I tools/dev/dev_console.py --check [--catalog <current.json>] [shell arguments…]
```

`--check` starts no console. With a temporary support directory (logs included) it starts web and the shell, waits in turn for vite to listen, the shell to build and start, agentd's `/health` to answer `ok` and the renderer's hello (`HOSTLINK hello character=` in `companion.log`), then stops everything and prints one line, `DEV-CONSOLE-CHECK pass: …` or `DEV-CONSOLE-CHECK fail at <step> (…); passed …; logs in <temporary dir>`, with exit code 0 or 1. A pass deletes the temporary directory; a failure keeps it. It opens the shell's and renderer's windows, so run it in a session with a desktop.

To debug only Web UI layout and styling with the built-in fake bridge and mock fixtures:

```sh
npm --prefix web ci --ignore-scripts
npm --prefix web run dev
```

## Build and test

agentd unit tests (install the Pi runtime first):

```sh
cd agent/agentd/tests
AGENTD_DEV_CATALOG="$PWD/fixtures/characters/current.json" ../../.venv/bin/python -I -m unittest discover -s . -p 'test_*.py'
```

The optional editor extension has its own checks. From the repository root, run `npm --prefix agent/editor ci --ignore-scripts` and `npm --prefix agent/editor test` to exercise local requests, setting previews and cancellation before saving. The development gate still checks repository boundaries for extension-only edits.

### Electron shell

```sh
npm --prefix app/electron ci
npm --prefix app/electron run build   # tsc --noEmit, then node build.mjs
npm --prefix app/electron test        # node --test
AAC_ELECTRON_E2E=1 npm --prefix app/electron test   # also runs the headless end-to-end tests
```

`npm ci` runs electron's postinstall, which downloads the Electron runtime; after an install with `--ignore-scripts`, run `node app/electron/node_modules/electron/install.js`. See [Electron shell · build output](architecture/shell.en.md#build-output) for the bundles and the preview addon.

### Running the shell alone

Without the Dev Console:

```sh
npm --prefix web run build && npm --prefix app/electron run build && npm --prefix app/electron start -- --config <config.json>
```

Pages are read from `web/dist`. Without `--config` the shell uses the installed app's data directory, so tests always use a config.json in a temporary directory.

### Platform helper (macOS)

```sh
swift build -c release --package-path app/helpers/mac      # app/helpers/mac/.build/release/ac-helper
app/helpers/mac/.build/release/ac-helper
{"v":1,"id":1,"op":"hello","params":{"protocol":1,"client":"manual"}}
bash app/helpers/mac/Tests/gate.sh                          # build, unit tests and the C12 replay
```

`Tests/gate.sh` builds the helper and runs the package's unit tests and `Tests/replay.py`. The replay sends every C12 `examples/ok-*.ndjson` to the helper and checks the whole session with `validate.py`. It opens only its own test panel `ac-helper-testwindow`, shows no permission prompt and activates no other app; it reads a private pasteboard (`AC_HELPER_PASTEBOARD`), replaces the microphone with a 440 Hz synthetic tone (`AC_HELPER_MIC_SYNTHETIC`), and records click and scroll events without posting them, so it needs no system grant.


### Web

Run every command from the repository root, or from `web/` without `--prefix`.

```sh
npm --prefix web ci --ignore-scripts   # install dependencies (pinned in package-lock.json)
npm --prefix web run dev               # dev server; open /main.html#/overview
npm --prefix web run gen:tokens        # tokens.json -> tokens.css
npm --prefix web run check             # i18n + tsc --noEmit + check:parts, check:unused, check:dup, check:budget below (the gate's web-types)
npm --prefix web run i18n:types        # writes protocol/i18n/resources.d.ts
npm --prefix web run build             # writes dist/main.html, dist/stack.html and the component catalog tests/fixtures/catalog/index.html (no catalog with -- --mode app)
npm --prefix web test                  # vitest unit tests
npm --prefix web run check:boundary    # demo boundary check (the gate runs it in web-unit, through tests/unit/check-boundary.test.ts)
npm --prefix web run check:routes      # route contract check
npm --prefix web run check:parts       # lists page stylesheets that draw shared parts (without --strict it always exits 0)
npm --prefix web run e2e:smoke         # Playwright (Chromium); EF_SHOTS=1 writes screenshots to .shots/
npm --prefix web run e2e               # all e2e tests
```

The e2e port defaults to `4317`; parallel worktrees each set their own `EF_WEB_PORT`. Before the first e2e run, install the browser (into Playwright's default cache, outside the repository): `(cd web && npx playwright install chromium)`. The rules behind each check are in [web UI](architecture/web-ui.en.md).

#### Checks that stop clutter coming back

What was cleared out should not grow back. Each of these five stops one kind; when one is red, do what it prints:

- `check:boundary`: production code importing demo code (mock data, the fake bridge, demo presets). When red: move what is needed out of the demo directories, or stop going through demo code; an import read only outside the app build goes into `EXCEPTIONS` in `scripts/check-boundary.mjs` with its reason.
- `check:parts`: a page stylesheet drawing a shared part itself (key, row, dialog, tabs, title, tag, card). When red: use the `src/ui` part it names; only a rule no part can draw without changing its colour or shape goes into `scripts/check-shared-parts.exceptions.json` with its reason.
- `check:unused`: a new file or export nothing uses (knip; entries configured in `scripts/knip.jsonc`). `scripts/unused-baseline.json` freezes the ones there when the check came in and only shrinks. When red: delete it, or use it; do not add it to the baseline. A baseline entry that no longer exists is a note; `npm run check:unused -- --prune` drops it.
- `check:dup`: new copied code in `src/` (jscpd over ts, tsx and css, from 70 tokens over 6 lines, comments not counted; in ts and tsx a copy whose names are renamed one to one still counts; tests, generated files, demo and mock data and locale tables are left out). `scripts/dup-baseline.json` freezes today's clones by their two files and a hash of the fragment without comments and blanks, so moving a fragment within its file keeps it known. A new clone with the hash of a gone baseline clone (a renamed file) or with its two files (an edit to that clone) counts as that clone moved, not as new; the check stays green and prints a note. When red: keep one copy and move it to the nearest shared module. `--prune` drops clones that are gone and writes the new key of a moved one.
- `check:budget`: lines per area (product code under `src/` by top folder, styles, tests, demos and fakes, texts under `protocol/i18n`, scripts and config; generated files not counted) over its budget in `scripts/line-budget.json` (the count when set plus 2 %). When red: raise the budget in `line-budget.json` and add one line to `reasons` saying what was added and why it could not replace existing code. An area more than 5 % under its budget prints a note to lower it.

## Windows

You need Visual Studio 2022 or its Build Tools with "Desktop development with C++" (the x64 C++ tools and the Windows SDK's `fxc`), with `vswhere.exe` in its default place; Node 24 (`node`, `npm.cmd` and `npx.cmd` on PATH) and Git; a CPython 3.12 with agentd's dependencies (the main checkout's `agent\.venv\Scripts\python.exe`, or one named with `--python` or `AGENTD_PYTHON`); a graphics driver with Vulkan (`vulkan-1.dll`); and a character library with `vulkan_frame` (the Windows renderer draws only such characters).

Platform helper:

```
app\helpers\windows\build.bat --test
.local\build\helper-windows\ac-helper.exe
{"v":1,"id":1,"op":"hello","params":{"protocol":1,"client":"manual"}}
python -I app\helpers\windows\tests\replay.py
```

With `--test`, the script also builds and runs the checks for private browsing windows.

`build.bat` finds Visual Studio with `vswhere`, loads `vcvars64.bat` and compiles `src\*.cpp` against the static CRT, so the exe needs no runtime installed; the output is `<repo>\.local\build\helper-windows\ac-helper.exe`, where the shell looks for it. `tests\replay.py` (standard library only) replays every C12 `ok-*.ndjson` and checks it with `validate.py`, checks the error and exit codes of the `bad-*` cases the helper can trigger, and checks that the helper's op table agrees with `ops.json`. Requests that would read or act on another window are aimed at a window the script opens itself; it never sends a microphone `permissions.request`, because that opens the microphone.

Dev Console: run the same command in a session with a desktop (`py -3 -I tools\dev\dev_console.py …` or `python -I …`, optionally with `--catalog <current.json>`). Differences from macOS:

- The helper is built with `app\helpers\windows\build.bat`; the renderer `efw.exe` is a private component, and the `avatar_executable` in config.json points to it.
- The shell runs `app\electron\node_modules\electron\dist\electron.exe` directly.
- Components are stopped with `taskkill /T /F /PID`, which ends the whole process tree, so the shell has no time to stop the renderer, agentd and the helper in order. Child processes are in their own process groups and the console's Ctrl-C reaches only the console, which stops the shell and vite in order.
- The installed-app data check looks at `%APPDATA%\local.agenticcomplex.companion`, `%APPDATA%\Agentic Complex` and `%LOCALAPPDATA%\Agentic Complex`.

To run the shell by hand, config.json must have `agentd_dir`, `python`, `agentd_port` and `avatar_executable`; without `support_dir` and `agentd_state_dir` the defaults apply. See [Electron shell · Windows differences](architecture/shell.en.md#windows-differences) for the shell's other differences from macOS.

## Verification gates

Run `python3 -I tools/qa/gate.py --profile public` for the public CI checks. They need no private assets or GPU. Run the relevant agentd, Electron and browser tests above when changing those features.

For a development worktree, run `python3 -I tools/qa/gate.py --profile dev --checkout "$PWD" --changed main`. The gate selects affected suites and prerequisites from `tools/qa/suites.json` and any local suite list. Test-only edits can run individual Python modules, Web unit tests, browser specs or Electron unit tests. Python includes tests that depend on the edited modules. Shared inputs and deletions can require a whole suite. Changes to the runner or unrecognized inputs can trigger the whole profile.

`--only a,b` runs named suites with their prerequisites. The JSON receipt identifies partial runs and reused results. Use `--no-cache` for a fresh run. For moved files and links, run `python3 -I tools/qa/check_paths.py --links`.

When the main runner has full receipts, `python3 -I tools/qa/gate_daemon.py status` compares the current green commit with the preceding and oldest other green commits among the last 20 commit receipts. It compares suites reporting case counts in both runs, lists changes in counting scope separately and excludes native assertion totals. The three slowest uncached steps can include builds. See `test_review` in `status --json` for all per-suite deltas. Time spent waiting for shared builds is listed separately in `build_wait_s`. These figures are advisory. If counts keep rising, consolidate scenarios that start the app repeatedly and retire obsolete expectations.

## Development deployment

To test web or `agentd` changes on an installed release build of `Agentic Complex.app` without rebuilding the full bundle (macOS only; relies on APFS clones and symlinks), use development deployment. The installed app still supplies signing, permissions, the native shell, and Metal, while the web files, `routes.json`, and `agentd` code come from the development directory, generated byte-for-byte by `stage_ui` and `stage_agentd` in `tools/release/build_components.py`.

To enable it, add this field to `~/Library/Application Support/local.agenticcomplex.companion/config.json` and restart the app once:

```json
"dev_resources": "<absolute-checkout-path>/.local/dev-runtime/current"
```

Run these commands from the main checkout (use `all` for the first deployment):

```sh
python3 -I tools/release/dev_deploy.py web      # Build and deploy the UI, art, and routes.json, then reload web panels
python3 -I tools/release/dev_deploy.py agentd   # Deploy agentd and restart the background service
python3 -I tools/release/dev_deploy.py all      # Deploy both
```

- Each deployment writes a directory named `.local/dev-runtime/<UTC-timestamp>-<commit>[-dirty]/`. APFS clones the unchanged half from the previous deployment (`cp -c`). `dev-receipt.json` records the commit, dirty status, deployed `part`, and UI/`agentd` hashes. An atomic rename updates the `current` symlink so a running `agentd` cannot read a mix of revisions. The tool keeps the five newest deployments.
- When the app is running, `app/electron/src/main/dev-reload.ts` watches the parent directory of `dev_resources`. As soon as `current` switches to a new receipt, it reloads web panels for `web`, restarts `agentd` for `agentd`, and does both for `all`, logging `dev reload <part> commit=...` in `companion.log`. When the app is not running, the script simply stages the deployment files and prints the commit and both hashes.
- The runtime source label in Diagnostics shows `开发目录 │ <commit>` (with `含未提交改动` if dirty) in a warning color, whereas an ordinary packaged build shows `正式打包`. At startup, `companion.log` records `dev_resources <path> commit=<commit>`.
- The app falls back to its bundled Resources for files missing from the development directory. `agentd` loads development code using the app's bundled Python runtime.

To disable development deployment, remove `dev_resources` from `config.json` and restart the app once. The app resumes using its bundled web UI and `agentd`.

Changes to the Electron shell, the helper, Metal renderer, `Info.plist`, or `agentd`'s Python dependencies require a new `.app` build. Development deployment switches code only and continues using the app's bundled Python environment.
