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

- Create `.local/venvs/pipeline` for the character package tools in `characters/`, install `characters/agentic_complex_build/requirements-mmd.txt` (NumPy; the universal-interaction tools also need SciPy), and run the tools with `.local/venvs/pipeline/bin/python3`:

  ```sh
  uv venv --python 3.12 .local/venvs/pipeline
  uv pip install --python .local/venvs/pipeline/bin/python3 -r characters/agentic_complex_build/requirements-mmd.txt
  ```

- Keep assets out of version control. External tools generate character packages.
- **Windows x64**: Requires Visual Studio 2022 (C++ x64 build tools), Node.js ≥ 24.22.1, and Python 3.12 to build `ac-helper.exe`, the Electron shell, and the portable directory package (`efw.exe` is a private component and not in the public repository). See the [Windows](#windows) section below.

## Local development (Dev Console)

For day-to-day development, the Dev Console starts the Vite hot-reload server (`127.0.0.1:5190`) and the real Electron shell with one command—supervising `agentd` (port `48790`) and `ac-helper`, with no `.app` build. The renderer is a private component: without the renderer source in the checkout, the console neither builds nor starts a renderer, and characters show as text only.

```sh
python3 -I tools/dev/dev_console.py
# With the private renderer sources, build the renderer in release mode:
python3 -I tools/dev/dev_console.py --release-renderer
```

Open `http://127.0.0.1:48780/` to pick worktrees per component (`web`, `shell`, `agentd`, `renderer`) and inspect logs. `web` and `shell` restart individually; choosing an `agentd` or `renderer` worktree rebuilds and restarts the shell. It defaults to `--no-push-to-talk --no-attention`, plus the local debugging port `9333` and two switches that keep a covered window drawing, all for the mark-up page; additional shell arguments can be supplied via the UI or command line. 「圈改界面」 opens `http://127.0.0.1:48781` (`tools/dev/ui_review.mjs`): circle a place on the app’s picture and write what to change, saved to `notes/ui-feedback/` in the main checkout, and the row shows how many are still open; it stops with the console. The page also shows agentd's `/health` (with its `degraded` items), whether the renderer is linked and with which character (from the last `HOSTLINK` line in `companion.log` since the shell's start), and a note when the worktree has new commits since the shell's build. Logs can be filtered by text or narrowed to errors and warnings. Log timestamps sit in their own column, with a date row where the day changes. Beside the logs, `trace` and `runs` read agentd's state databases without writing: `trace` is `activity.sqlite`'s `trace_events` (each turn's input, context, model start / first token / finish with model, tokens and duration, speech and settlement; without the `behavior.ticked` that comes every few seconds), and `runs` is `character-agent/runs.sqlite`'s run events and items (backend, model, step timings, tool calls, reply text). Both show the latest 1000 rows; `turn=` and `run=` carry the same id, so filtering by it lines up one turn. `frames` is every message agentd and an AI Engine exchange, each in its own protocol: the console starts the shell with `AGENTD_FRAME_LOG=.local/cache/dev-console/agentd-state/harness-frames.jsonl`, which records the system prompt, tool definitions, prompt and history, tool requests and results, text deltas and usage (credentials and the user's Codex config as `[redacted]`). What an AI Engine adds to the system prompt itself, and its raw HTTP requests to the model service, do not pass through here and are not in it. Past 64 MiB the file becomes `harness-frames.jsonl.1` (replacing the one before) and a new file starts; the page reads the current file only.

- The dev build keeps its settings, data and logs in `.local/cache/dev-console/` and does not use the installed app's port `48800` or `~/Library/Application Support/`. The AI Engines' workspace is `~/AgenticComplex` by default, as in the installed app (change it under Settings › AI Engine › Workspace); local AI Engines such as Codex also write their own directories, for example `~/.codex`.
- The agentd port is fixed at `48790`; the Dev Console has no option to change it. In a public checkout the Dev Console uses an empty library by default and starts without a character; `--catalog <current.json>` picks another library.
- Connect a model: the first start of the dev build opens First-Time Setup; you can close it. Then do one of these: enter an API Key or sign in under Settings › AI Engine › Account; or run `codex login` in a terminal first and then choose Codex under Settings › AI Engine. Without a model, a chat replies `pi_connection_missing`.

The console does this for each component:

- **web**: starts vite in the chosen worktree's `web` (`127.0.0.1:5190`, `EF_DEV_HMR_PORT=5190`), so page edits hot-reload. It first runs `tools/platform/npm_ci.py`, which installs the packages when there are none or the lock file changed.
- **shell**: in the chosen worktree's `app/electron` it runs `tools/platform/npm_ci.py` and `node node_modules/electron/install.js`, which install only what is missing or changed, then `npm run build`; it builds the same worktree's `app/helpers/mac` with `swift build -c release`, and, when the renderer source exists, the renderer with `swift build` (`-c release` with `--release-renderer`); it writes config.json; once vite is up it starts `electron app/electron --config <config.json> --dev-web-server http://127.0.0.1:5190 --no-push-to-talk --no-attention [shell arguments…]`. The main window's and desktop panels' pages all come from vite with the real bridge (see [Electron shell · development mode](architecture/shell.en.md#development-mode)).
- **agentd**, **renderer**: run inside the shell. The console only picks their worktrees (written to `agentd_dir` and `avatar_executable` in config.json), and 应用并重启外壳 (apply and restart the shell) rebuilds and restarts the shell. To restart agentd and the renderer without a rebuild, use **Restart Background Service and Operator** in the shell's tray menu, which rereads config.json.

Ctrl-C stops the shell first (the shell stops the renderer, agentd and the helper in order), then vite.

config.json is in the main checkout's `.local/cache/dev-console/support/` (the shell's support directory, kept across runs). Each start recomputes `agentd_dir`, `python` (the main checkout's `agent/.venv`), `agentd_port` (`48790`), `support_dir`, `agentd_state_dir` (`.local/cache/dev-console/agentd-state`), `character_catalog` (the console's own copy of the library, below), `avatar_app` and `avatar_executable`, and keeps the other settings. The shell uses its defaults for settings the file lacks, like the packaged app. Before each start of the shell the console stages the built-in voice engine (`gsv_server` and its text front end) in `.local/cache/dev-console/voice-engine/` with `tools/dev/voice_engine.py` and writes it to config.json's `gsv_server` and `gsv_sidecar_script`: characters with a voice speak through it once the voice base model is downloaded in First-Time Setup or Features › Voice. The same step stages the local Breeze engine's `breeze-server` in `voice-engine/breeze/` and writes it to config.json's `breeze_server` (the packaged app's `voice.breeze` component): `voice/breeze/build.py` builds it from the sources and patches `voice/breeze/lock.json` pins, the result is cached in `.local/cache/breeze-server/<platform>-<key>/`, the key taken from `lock.json`, the build script and the patches so that nothing is rebuilt while they stay as they are, and the sources in `.local/cache/breeze-build/`; Breeze's models do not come with it, and are downloaded or imported in **Features › Voice**. The text front end runs on config.json's `python`, so `agent/.venv` needs the packages the release installs for it (`app/packaging/requirements-voice-frontend.lock`; its jieba and pyopenjtalk wheels are built by `tools/release/build_voice_wheels.py` into `.local/cache/voice-frontend-wheels/<platform>`): from the main checkout's root run `uv pip install --python agent/.venv/bin/python --require-hashes --only-binary=:all: --no-deps --find-links .local/cache/voice-frontend-wheels/darwin-arm64 -r app/packaging/requirements-voice-frontend.lock`. Without them characters give text only, and the voice's reason (`/diag`, `agentd.log`) is `engine_failed:sidecar_not_ready: ModuleNotFoundError: …`. When the engine cannot be built these two keys are left out and characters give text only; when `breeze-server` cannot be built `breeze_server` is left out and Breeze is unavailable; to use an external service, choose its connection under Features and enter the address, which is then kept. The console refuses to run when a directory falls inside the installed app's data directories or the shell arguments name `--config`.

Logs are in the main checkout's `.local/cache/dev-console/`: `web.log`, `shell.log` (build steps and Electron's output), and under the shell's support directory `support/logs/companion.log` (page sources logged as `DEV_WEB …`), `agentd.log`, `avatar.log` (the renderer) and `helper.log`. The console shows them all.

The console's own arguments (not passed to the shell): `--help`; `--release-renderer`; `--attention`, which leaves `--no-attention` out of the default arguments, so the shell reads the user's windows and input as the app does (the Operator making way, window scene and press reports need it); `--python <path>`, the Python agentd runs with; `--catalog <current.json>`, the character library (default: a copy of the release profile's library in the main checkout's `.local/dev-library/`, or an empty library there when the public profile names none: characters, motions and outfits imported in the console go there only); `--check`, below. When the shell or agentd does not start, the console prints one `dev console: …` line with the reason in the terminal and exits with 1.

```sh
python3 -I tools/dev/dev_console.py --check [--catalog <current.json>] [shell arguments…]
```

Run `--check` in a desktop session. It stages the voice engines, configuration, service data and logs in a temporary directory and opens the development shell. It checks Vite, the shell build and launch, agentd’s `/health` and the renderer’s handshake in order. Without renderer sources it skips the last check. For an empty library or a text-only character, the shell reports that no renderer is needed. When the character is drawn, the check still waits for `HOSTLINK hello character=` in `companion.log`. It stops the processes when done. A pass prints `DEV-CONSOLE-CHECK pass`, removes the temporary directory and exits 0. A failure prints the failed step, completed steps and log directory, keeps the directory and exits 1.

To debug only Web UI layout and styling with the built-in fake bridge and mock fixtures:

```sh
npm --prefix web ci --ignore-scripts
npm --prefix web run dev
```

## Example: look up external notes with Pi

[reference_notes.py](examples/reference_notes.py) serves two invented board game notes over MCP stdio. With Pi's native tools enabled, add this entry under `mcpServers` in the user's Pi `mcp.json`. Replace the placeholders with absolute paths in this checkout. Remove the entry to disconnect it.

```json
{"reference":{"command":"<agent environment Python>","args":["-I","<path to reference_notes.py>"]}}
```

Try `lookup` with `{"query":"tiles"}`. By default there is no write tool. To collect drafts, append `"--inbox"` and the absolute path of a separate, existing review folder to `args`. Then `suggest` accepts text alone for a new note, or text plus the ID and revision from a lookup for a correction. It leaves one JSON draft per call. A person reviews the draft and checks the revision again in the source collection; the example cannot apply it.

To use a read-only export, append `"--snapshot"` and its absolute path to `args`. Format: `{"tiles":{"revision":2,"text":"Use square tiles."}}`. Use unique IDs of 1–64 characters, a positive integer revision that increases with each edit, and 1–500 characters of text. The file is limited to 256 KiB. A lookup returns up to five matches.

Export only records the user chose to share with the current model. Native tools are not a sandbox. Keep control of the source collection outside the agent's reach. This example does not change the character's memory or require External Agent Access.

## Build and test

agentd unit tests (install the Pi runtime first):

```sh
cd agent/agentd/tests
AGENTD_DEV_CATALOG="$PWD/fixtures/characters/current.json" ../../.venv/bin/python -I -m unittest discover -s . -p 'test_*.py'
```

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
bash app/helpers/mac/third_party.sh app/helpers/mac/.build/release   # the libraries speech recognition on macOS 15 to 25 needs
app/helpers/mac/.build/release/ac-helper
{"v":1,"id":1,"op":"hello","params":{"protocol":1,"client":"manual"}}
bash app/helpers/mac/Tests/gate.sh                          # build, unit tests and the C12 replay
```

`Tests/gate.sh` builds the helper and runs the package's unit tests and `Tests/replay.py`. The replay sends every C12 `examples/ok-*.ndjson` to the helper and checks the whole session with `validate.py`. It opens only its own test panel `ac-helper-testwindow`, shows no permission prompt and activates no other app; it reads a private pasteboard (`AC_HELPER_PASTEBOARD`), replaces the microphone with a 440 Hz synthetic tone (`AC_HELPER_MIC_SYNTHETIC`) or a WAV (`AC_HELPER_MIC_WAV`), and records click and scroll events without posting them, so it runs without any system grant; the checks that need the Accessibility or Screen Recording grant print a note and are skipped without it.

`AC_HELPER_SPEECH=sensevoice` uses SenseVoice on macOS 26 or later too. Its checks need the libraries `third_party.sh` fetches and the model in `.local/cache/helper-models` (or `AC_HELPER_MODELS_DIR`), and are skipped without either.


### Web

Run every command from the repository root, or from `web/` without `--prefix`.

```sh
npm --prefix web ci --ignore-scripts   # install dependencies (pinned in package-lock.json)
npm --prefix web run dev               # dev server; open /main.html#/overview
npm --prefix web run gen:tokens        # tokens.json -> tokens.css
npm --prefix web run check             # i18n + tsc --noEmit + check:unused, check:dup below (the gate's web-types)
npm --prefix web run i18n:types        # writes protocol/i18n/resources.d.ts
npm --prefix web run build             # writes dist/main.html and dist/stack.html
npm --prefix web test                  # vitest unit tests
npm --prefix web run check:routes      # route contract check
npm --prefix web run e2e:smoke         # Playwright (Chromium)
npm --prefix web run e2e               # all e2e tests
```

The e2e port defaults to `4317`; parallel worktrees each set their own `EF_WEB_PORT`. Before the first e2e run, install the browser (into Playwright's default cache, outside the repository): `(cd web && npx playwright install chromium)`. The rules behind each check are in [web UI](architecture/web-ui.en.md).

The parts the pages share are in `web/src/ui/` (the game-styled ones in `web/src/ui/game/`); look there before drawing anything new.

#### Checks that stop clutter coming back

What was cleared out should not grow back. Each of these stops one kind; when one is red, do what it prints:

- Demo code (mock data, the fake bridge, demo presets) in the app's bundle: `npm --prefix web run build -- --mode app` fails and prints the file. When red: move what is needed out of the demo directories, or stop going through demo code.
- `check:unused`: a file or export nothing uses (knip; entries configured in `scripts/knip.jsonc`). When red: delete it, or use it.
- `check:dup`: copied code in `src/` (jscpd, configured in `scripts/jscpd.json`; in ts and tsx a copy whose names are renamed one to one still counts; tests, generated files, demo and mock data and locale tables are left out). When red: keep one copy and move it to the nearest shared module; put two pieces that only happen to match between `jscpd:ignore-start` and `jscpd:ignore-end` with the reason.

## Windows

You need Visual Studio 2022 or its Build Tools with "Desktop development with C++" (the x64 C++ tools and the Windows SDK's `fxc`), with `vswhere.exe` in its default place; Node 24 (`node`, `npm.cmd` and `npx.cmd` on PATH) and Git; a CPython 3.12 with agentd's dependencies (the main checkout's `agent\.venv\Scripts\python.exe`, or one named with `--python` or `AGENTD_PYTHON`); a graphics driver with Vulkan (`vulkan-1.dll`); and a character library with `vulkan_frame` (the Windows renderer draws only such characters).

Platform helper:

```
app\helpers\windows\build.bat --test
.local\build\helper-windows\ac-helper.exe
{"v":1,"id":1,"op":"hello","params":{"protocol":1,"client":"manual"}}
python -I app\helpers\windows\tests\replay.py
```

With `--test`, the script also builds and runs three unit tests: recognizing private browsing windows, process ancestry, and password field names.

`build.bat` finds Visual Studio with `vswhere`, loads `vcvars64.bat` and compiles `src\*.cpp` against the static CRT, so the exe needs no runtime installed; the output is `<repo>\.local\build\helper-windows\ac-helper.exe`, where the shell looks for it. `tests\replay.py` (standard library only) replays every C12 `ok-*.ndjson` and checks it with `validate.py`, checks the error and exit codes of the `bad-*` cases the helper can trigger, and checks that the helper's op table agrees with `ops.json`. Requests that would read or act on another window are aimed at a window the script opens itself; it never sends a microphone `permissions.request`, because that opens the microphone.

Dev Console: run the same command in a session with a desktop (`py -3 -I tools\dev\dev_console.py …` or `python -I …`, optionally with `--catalog <current.json>`). Differences from macOS:

- The helper is built with `app\helpers\windows\build.bat`; the renderer `efw.exe` is a private component, and the `avatar_executable` in config.json points to it.
- The shell runs `app\electron\node_modules\electron\dist\electron.exe` directly.
- Components are stopped with `taskkill /T /F /PID`, which ends the whole process tree, so the shell has no time to stop the renderer, agentd and the helper in order. Child processes are in their own process groups and the console's Ctrl-C reaches only the console, which stops the shell and vite in order.
- The installed-app data check looks at `%APPDATA%\local.agenticcomplex.companion`, `%APPDATA%\Agentic Complex` and `%LOCALAPPDATA%\Agentic Complex`.

To run the shell by hand, config.json must have `agentd_dir`, `python` and `agentd_port`; to draw characters it also needs `avatar_app` (the renderer's directory) and `avatar_executable` (`efw.exe`); without `support_dir` and `agentd_state_dir` it uses the folder config.json is in and `agentd/` inside it; to go on with the installed app’s data, name its folders in the two fields. See [Electron shell · Windows differences](architecture/shell.en.md#windows-differences) for the shell's other differences from macOS.

## Example: notices from a device

Run [device_events.py](examples/device_events.py) on the desktop with Python 3.12. It previews one JSON line at a time on standard input, for example:

```json
{"id":1,"event":"attention"}
```

To send notices, enable [External Agent Access](manual/tasks/external-agents.en.md) and pass the absolute path of its local command as `--launcher`. Only the three fixed messages for `attention`, `done` and `failed` reach `character-notify`. Use one trusted producer per stream. Keep transport and authentication outside the example; do not share the app's credentials.

Give each event a new positive 31-bit integer ID. The last 128 previews, accepted notices and uncertain attempts are deduplicated until exit. A reused ID with a different event is a conflict. `disabled` and `unavailable` allow retry; check `unknown` before resending. `accepted` names the route the app chose, not proof of display, playback, a read receipt or job success. Keep other delivery channels independent.

## Verification gates

Run `python3 -I tools/qa/gate.py --profile public` for the public CI checks. They need no private assets or GPU. Run the relevant agentd, Electron and browser tests above when changing those features.

Before landing, run `python3 -I tools/qa/gate.py --profile fast --checkout "$PWD" --changed main` in the development worktree. It runs the suites of the development profile that need no screen, GPU or whole app, and landing reuses the results that passed. `land.py` runs the whole development profile. The gate selects affected suites and prerequisites from `tools/qa/suites.json` and any local suite list. A file in a `tests/` or `Tests/` directory affects only the suites with a path in that directory. Six suites run at once, those with the longest last run first. Test-only edits can run individual Python modules, Web unit tests, browser specs or Electron unit tests. Python includes tests that depend on the edited modules. Shared inputs and deletions can require a whole suite. Changes to the runner or unrecognized inputs run the whole development profile.

`--only a,b` runs named suites with their prerequisites. The JSON receipt identifies partial runs and reused results. Use `--no-cache` for a fresh run. For moved files and links, run `python3 -I tools/qa/check_paths.py`. `python3 -I tools/qa/line_budget.py` prints the lines of each part and their change since the last release; nothing fails on them.

A change of text only (the paths under `text` in `suites.json`, READMEs, and `protocol/i18n/` texts whose keys stay the same) runs the two small suites `repo-scan` and `text`, plus `web-ci`, which `text` requires. A text table that gains or loses a key selects suites as any other change does.

`python3 -I tools/qa/land.py` lands a change on `main`: it stacks the candidate on `main`, runs the development profile, reruns a failed suite once, without the test modules that passed, and fast-forwards on a pass. When only generated files conflict, it runs their generators again and goes on. A test that was also red on another branch in the last day first runs alone on `main`; when `main` is red too, landing stops and sends a notification. That PASS is the verdict. Nothing checks the commit a second time, and `refs/endfield/green` moves with `main`.

The main runner (started by `python3 -I tools/qa/gate_daemon.py ensure`, shown by `status`) makes one full check a night: the whole development profile without the cache, rerun once when it fails. When it is still red, the runner sends a notification and `refs/endfield/green` is removed until the next landing or pass. For each red check, the Windows one too, `status` and the output of the next landing list the suites, their logs and the commits since the last pass. After that, while the Mac is idle, it runs the Mac profile, whose suites need the screen and the GPU; mouse or keyboard input stops it, and it goes on when the Mac is idle again. These suites judge what is drawn, how many frames and in which order. They print measured times, which never fail them. While the GPU of the Windows host is free, a process of its own runs the Windows profile there. `gate_daemon.py night` makes the three checks on `main` at once; a pack for publishing runs it first.
