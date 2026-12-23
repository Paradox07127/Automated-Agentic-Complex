# 开发

[English](development.en.md)

## 环境

- **macOS（主平台）**：macOS 15 以上，Xcode 自带 Swift 工具链，Apple Silicon。
- 安装 Node.js ≥ 24.22.1（`web/package.json` 与 `app/electron/package.json` 的 `engines.node`）。
- 在仓库根目录创建 agentd 的 Python 3.12 环境，安装 `agent/agentd/requirements.txt` 和发布版内置的 numpy（`app/packaging/requirements-content.lock`，外壳用这个环境跑 MMD 动作导入）：

  ```sh
  uv venv --python 3.12 agent/.venv
  uv pip install --python agent/.venv/bin/python -r agent/agentd/requirements.txt
  uv pip install --python agent/.venv/bin/python --require-hashes --only-binary=:all: -r app/packaging/requirements-content.lock
  ```

- 安装 Pi SDK 运行时到 `.local/pi-runtime`。这一步必装：**Pi** 是默认角色内核，agentd 单测也要用它（`--npm` 须传 `npm` 的绝对路径，详情见 [Pi 运行时说明](../agent/agentd/character_agent/pi-runtime/RUNTIME.md)）：

  ```sh
  python3 -I agent/agentd/character_agent/harness/pi_install_runtime.py \
    --destination .local/pi-runtime --npm "$(which npm)" --platform darwin-arm64
  ```

- 为角色包工具（`characters/`）创建 `.local/venvs/pipeline`，安装 `characters/agentic_complex_build/requirements-mmd.txt`（NumPy，够 VMD 导入用；通用交互动作的工具另外需要 SciPy）；运行工具时使用 `.local/venvs/pipeline/bin/python3`：

  ```sh
  uv venv --python 3.12 .local/venvs/pipeline
  uv pip install --python .local/venvs/pipeline/bin/python3 -r characters/agentic_complex_build/requirements-mmd.txt
  ```

- 不要把素材放进仓库。角色包由外部工具生成。
- **Windows x64（开发中）**：需要 Visual Studio 2022（C++ x64 构建工具）、Node.js ≥ 24.22.1 与 Python 3.12，用于构建 `ac-helper.exe`、Electron 外壳与便携目录（`efw.exe` 是私有组件，不在公开仓库）。具体见下面的 [Windows](#windows) 一节。

## 开发运行（Dev Console）

日常开发推荐使用本地开发控制台，一条命令启动 Vite 热更新服务（`127.0.0.1:5190`）和真 Electron 外壳，外壳按配置监督 `agentd`（端口 `48790`）和 `ac-helper`，不打包 `.app`。渲染器是私有组件：检出里没有渲染器源码时，开发控制台不编也不起渲染器，角色只显示文字。

```sh
python3 -I tools/dev/dev_console.py
# 有私有渲染器源码时，以 release 优化构建它：
python3 -I tools/dev/dev_console.py --release-renderer
```

启动后访问 `http://127.0.0.1:48780/`，可为 `web`、`shell`、`agentd`、`renderer` 分别切换工作树并查看日志；`web` 和 `shell` 可以单独重启，给 `agentd` 或 `renderer` 换工作树会重建并重启外壳。默认传 `--no-push-to-talk --no-attention`，可在开发控制台或命令行末尾追加外壳参数。开发控制台还显示 agentd 的 `/health`（含 `degraded` 项）、渲染器是否连上和它的角色（取本次外壳启动后 `companion.log` 里最后一行 `HOSTLINK`），以及外壳构建后工作树又有新提交时的提示；日志可按文字过滤，或只看错误和警告。日志的时间戳单列一栏，跨天时插一行日期。日志旁的 `trace` 和 `runs` 只读 agentd 状态目录里的数据库：`trace` 是 `agentd.sqlite` 的 `trace_events`（每回合的输入、上下文、模型开始 / 首字 / 结束及模型名、token、耗时，语音和收尾；不含每几秒一次的 `behavior.ticked`），`runs` 是 `character-agent/runs.sqlite` 的角色内核运行事件和条目（后端、模型、各段耗时、工具调用、回复文字）。两者都取最近 1000 条；`turn=` 和 `run=` 是同一个 id，用它过滤可以对上一回合。`frames` 是 agentd 和内核 runner 之间的每一帧：开发控制台启动外壳时设 `AGENTD_FRAME_LOG=.local/cache/dev-console/agentd-state/harness-frames.jsonl`，记下 `init`（系统提示词、工具定义、配置，凭据已换成 `[redacted]`）、`query`（提示词和历史）、工具请求和结果、增量文字和带用量的 `result`。内核自己再加的系统提示词和它发给模型服务的原始 HTTP 请求不经过这里，所以不在其中。文件超过 64 MiB 时改名成 `harness-frames.jsonl.1`（替换上一份），再从新文件记起；开发控制台只读当前文件。

- 开发版的设置、数据和日志放在 `.local/cache/dev-console/`，不用正式安装版的 `48800` 端口和 `~/Library/Application Support/` 数据目录。内核的工作区和正式版一样，默认是 `~/AgenticComplex`（在「设置 › AI 引擎 › 工作区」改）；Codex 等本机内核还会写它们自己的目录，例如 `~/.codex`。
- agentd 端口固定是 `48790`，开发控制台没有改端口的参数。公开检出里开发控制台默认用一个空角色库，启动时没有角色；`--catalog <current.json>` 换成别的角色库。
- 接模型：开发版第一次启动会打开「首次设置」向导，可以先关掉。然后二选一：在「设置 › AI 引擎 › 账号」填 API Key 或登录；或者先在终端运行 `codex login`，再在「设置 › AI 引擎」改选 Codex。没接模型时，对话会回 `pi_connection_missing`。

开发控制台给每个组件做这些事：

- **web**：在所选工作树的 `web` 起 vite（`127.0.0.1:5190`，`EF_DEV_HMR_PORT=5190`），改网页即热更新。工作树没有 `node_modules` 时先在它的 `web` 里运行 `npm ci`。
- **shell**：在所选工作树的 `app/electron` 里按需运行 `npm ci` 和 `node node_modules/electron/install.js`，再 `npm run build`；用 `swift build -c release` 建同一工作树的 `app/helpers/mac`；有渲染器源码时用 `swift build`（带 `--release-renderer` 时是 `-c release`）建渲染器；写 config.json；等 vite 起来后启动 `electron app/electron --config <config.json> --dev-web-server http://127.0.0.1:5190 --no-push-to-talk --no-attention [外壳参数…]`。主窗口和桌面浮层的页面都取自 vite，真桥不变（见 [Electron 外壳 · 开发模式](architecture/shell.md#开发模式)）。
- **agentd**、**renderer**：在外壳里运行。开发控制台只选它们的工作树（写进 config.json 的 `agentd_dir`、`avatar_executable`），「应用」会重建并重启外壳。不重建、只重启 agentd 和渲染器时用外壳托盘的「重启后台服务与角色」，它会重读 config.json。

Ctrl-C 先停外壳（外壳按顺序停渲染器、agentd 和 helper），再停 vite。

config.json 在主检出的 `.local/cache/dev-console/support/`（外壳的支持目录，跨次保留）。每次启动重算 `agentd_dir`、`python`（主检出的 `agent/.venv`）、`agentd_port`（`48790`）、`support_dir`、`agentd_state_dir`（`.local/cache/dev-console/agentd-state`）、`character_catalog`（开发控制台自己的角色库副本，见下）、`avatar_app` 和 `avatar_executable`，别的设置保留。没写的感知和分享类开关按关补上，没写 `services` 时三个外置服务都是关闭，和打包 app 的默认值一样。每次启动外壳前，开发控制台用 `tools/dev/voice_engine.py` 把内置语音引擎（`gsv_server` 和它的文本前端）放到 `.local/cache/dev-console/voice-engine/`，并写进 config.json 的 `gsv_server` 和 `gsv_sidecar_script`：带声线的角色用它出声，语音底模在「首次设置」或「设置」里下载。同一步把本机 Breeze 引擎的 `breeze-server` 放到 `voice-engine/breeze/`，写进 config.json 的 `breeze_server`（对应打包版的 `voice.breeze` 组件）：macOS 由 `voice/breeze/build_mac.sh`、Windows 由 `voice/breeze/build_windows.py` 按 `voice/breeze/lock.json` 钉住的源码和补丁编出，结果缓存在 `.local/cache/breeze-server/<平台>-<键>/`，键取自 `lock.json`、构建脚本和补丁，都不变就不重编，源码缓存在 `.local/cache/breeze-build/`；Breeze 的模型不随它来，在「功能 › 语音」下载或导入。文本前端用 config.json 的 `python` 运行，所以 `agent/.venv` 里要有发布版给它装的那份包（`app/packaging/requirements-voice-frontend.lock`；其中 jieba 和 pyopenjtalk 的 wheel 由 `tools/release/build_voice_wheels.py` 编进 `.local/cache/voice-frontend-wheels/<平台>`），在主检出根目录执行 `uv pip install --python agent/.venv/bin/python --require-hashes --only-binary=:all: --no-deps --find-links .local/cache/voice-frontend-wheels/darwin-arm64 -r app/packaging/requirements-voice-frontend.lock`；缺包时角色只出文字，语音的原因（`/diag`、`agentd.log`）是 `engine_failed:sidecar_not_ready: ModuleNotFoundError: …`。引擎编不出来时这两项不写，角色只出文字；`breeze-server` 编不出来时不写 `breeze_server`，Breeze 用不了；要用外置服务，在「功能」里选对应服务的接法并填地址，之后保留。端口是已装 app 的 `48800`、目录落在已装 app 的数据目录里，或外壳参数里有 `--config` 时，开发控制台报错退出。

日志在主检出的 `.local/cache/dev-console/`：`web.log`、`shell.log`（构建步骤和 Electron 的输出），以及外壳支持目录下的 `support/logs/companion.log`（页面来源记作 `DEV_WEB …`）、`agentd.log`、`avatar.log`（渲染器）和 `helper.log`。开发控制台里都能看。

开发控制台自己的参数（不传给外壳）：`--help`；`--release-renderer`；`--attention`，默认参数里不带 `--no-attention`，外壳像 app 一样读用户的窗口和输入（让路、窗口场景和按下回报要它）；`--python <路径>`，agentd 用的 Python；`--catalog <current.json>`，角色库（默认是发行配置所指角色库在主检出 `.local/dev-library/` 里的副本，公开配置不指角色库时是那里的一个空角色库：开发控制台里导入的角色、动作和服装只写进这里）；`--check`，见下。外壳或 agentd 起不来时，开发控制台在终端打一行 `dev console: …` 说明原因，然后以 1 退出。

```sh
python3 -I tools/dev/dev_console.py --check [--catalog <current.json>] [外壳参数…]
```

`--check` 不起开发控制台，用一个临时支持目录（日志也在里面）起 web 和外壳，依次等 vite 监听、外壳构建完并起来、agentd 的 `/health` 回 `ok`、渲染器的 hello（`companion.log` 里的 `HOSTLINK hello character=`），然后全部停下，打印一行 `DEV-CONSOLE-CHECK pass: …` 或 `DEV-CONSOLE-CHECK fail at <步骤> (…); passed …; logs in <临时目录>`，退出码 0 或 1。通过时删掉临时目录，失败时留着。它会开外壳和渲染器的窗口，要在有桌面的会话里跑。

若只需脱离外壳调试网页 UI 与样式，可直接在 `web/` 启动开发服务器（使用内置 Fake Bridge 与 Mock 数据）：

```sh
npm --prefix web ci --ignore-scripts
npm --prefix web run dev
```

## 构建与测试

agentd 单测（需要先装好 Pi 运行时）：

```sh
cd agent/agentd/tests
AGENTD_DEV_CATALOG="$PWD/fixtures/characters/current.json" ../../.venv/bin/python -I -m unittest discover -s . -p 'test_*.py'
```

可选的编辑器扩展单独测试。在仓库根目录执行 `npm --prefix agent/editor ci --ignore-scripts` 和 `npm --prefix agent/editor test`，检查本机请求、设置预览和取消后的写入保护。只改该扩展时，开发档仍检查仓库边界。

### Electron 外壳

```sh
npm --prefix app/electron ci
npm --prefix app/electron run build   # tsc --noEmit，再 node build.mjs
npm --prefix app/electron test        # node --test
AAC_ELECTRON_E2E=1 npm --prefix app/electron test   # 另跑无头端到端测试
```

`npm ci` 会跑 electron 的 postinstall 下载 Electron 运行时；用 `--ignore-scripts` 装的要另跑 `node app/electron/node_modules/electron/install.js`。构建产物和预览插件见 [Electron 外壳 · 构建产物](architecture/shell.md#构建产物)。

### 单独运行外壳

不经开发控制台时：

```sh
npm --prefix web run build && npm --prefix app/electron run build && npm --prefix app/electron start -- --config <config.json>
```

页面读 `web/dist`。不带 `--config` 时外壳用已装 app 的数据目录，所以测试一律用临时目录里的 config.json。

### 平台 helper（macOS）

```sh
swift build -c release --package-path app/helpers/mac      # app/helpers/mac/.build/release/ac-helper
app/helpers/mac/.build/release/ac-helper
{"v":1,"id":1,"op":"hello","params":{"protocol":1,"client":"manual"}}
bash app/helpers/mac/Tests/gate.sh                          # 构建、单测和 C12 回放
```

`Tests/gate.sh` 构建 helper、跑包的单测和 `Tests/replay.py`。回放把 C12 的每个 `examples/ok-*.ndjson` 发给 helper，用 `validate.py` 检查整段会话。回放只开自己的测试面板 `ac-helper-testwindow`，不弹权限框、不激活别的 app；读私有剪贴板（`AC_HELPER_PASTEBOARD`），麦克风换成 440 Hz 的合成音（`AC_HELPER_MIC_SYNTHETIC`），点击和滚动事件只记录不发出，所以不需要任何系统授权。


### 网页

所有命令在仓库根目录运行，或先进 `web/` 去掉 `--prefix`。

```sh
npm --prefix web ci --ignore-scripts   # 装依赖（版本锁在 package-lock.json）
npm --prefix web run dev               # 开发服务器，打开 /main.html#/overview
npm --prefix web run gen:tokens        # tokens.json -> tokens.css
npm --prefix web run check             # i18n + tsc --noEmit + 下面的 check:parts、check:unused、check:dup、check:budget（门禁的 web-types）
npm --prefix web run i18n:types        # 生成 protocol/i18n/resources.d.ts
npm --prefix web run build             # 产出 dist/main.html、dist/stack.html 和组件目录 tests/fixtures/catalog/index.html（加 -- --mode app 时没有组件目录）
npm --prefix web test                  # vitest 单测
npm --prefix web run check:boundary    # 演示边界检查（门禁里由 web-unit 的 tests/unit/check-boundary.test.ts 跑）
npm --prefix web run check:routes      # 路由契约检查
npm --prefix web run check:parts       # 列出自己画共享件的页面样式（不加 --strict，总以 0 退出）
npm --prefix web run e2e:smoke         # Playwright（Chromium）；设 EF_SHOTS=1 才截图到 .shots/
npm --prefix web run e2e               # 全部 e2e
```

e2e 的端口默认是 `4317`，并行的工作树各设一个 `EF_WEB_PORT`。第一次跑 e2e 前装浏览器（下到 Playwright 的默认缓存，不进仓库）：`(cd web && npx playwright install chromium)`。各项检查的规则见[网页 UI](architecture/web-ui.md)。

#### 防止杂物回来的检查

清掉的东西不该再长回来。下面五项各管一类，红了时按它打印的提示改：

- `check:boundary`：生产代码 import 演示代码（mock 数据、假桥、演示预设）。红了：把要用的东西挪出演示目录，或改成不经演示代码；确实只在非 app 构建里读的，写进 `scripts/check-boundary.mjs` 的 `EXCEPTIONS` 并注明理由。
- `check:parts`：页面样式自己画共用部件（按键、行、对话框、页签、标题、标签、卡片）。红了：改用打印出的 `src/ui` 部件；没有部件能画而不改颜色或形状的，才写进 `scripts/check-shared-parts.exceptions.json` 并注明理由。
- `check:unused`：新出现没人用的文件或导出（knip，入口配置在 `scripts/knip.jsonc`）。`scripts/unused-baseline.json` 冻结了引入时已有的，只减不增。红了：删掉它，或用上它；不要加进基线。基线里已不存在的条目只提示，`npm run check:unused -- --prune` 把它们删掉。
- `check:dup`：`src/` 里新的复制代码（jscpd，ts、tsx、css，至少 70 个记号、6 行，不算注释；ts、tsx 里名字一一改过的副本也算；测试、生成文件、演示和 mock 数据、语言表不查）。`scripts/dup-baseline.json` 按两个文件和去掉注释、空白后的片段哈希冻结已有的克隆，片段在文件里挪位置不算新。新克隆和某个已消失的基线克隆哈希相同（文件改了名）或两个文件相同（改了那段克隆），算作那个克隆挪了位置，不算新，检查保持绿并打印提示。红了：只留一份，挪到最近的共用模块。`--prune` 删掉已消失的克隆，并把挪过位置的克隆换成新键。
- `check:budget`：各区域的行数（`src/` 下按顶层目录分的产品代码、样式、测试、演示和假数据、`protocol/i18n` 的文本、脚本和配置；生成文件不算）超过 `scripts/line-budget.json` 的预算（建立时的行数加 2%）。红了：在 `line-budget.json` 里调高预算，并在 `reasons` 加一行，说明加了什么、为什么不能替换已有代码。比预算低 5% 以上时提示调低预算。

## Windows

需要 Visual Studio 2022 或它的 Build Tools，带「使用 C++ 的桌面开发」（x64 C++ 工具和 Windows SDK 的 `fxc`），`vswhere.exe` 在默认位置；Node 24（`node`、`npm.cmd`、`npx.cmd` 在 PATH 上）和 Git；装了 agentd 依赖的 CPython 3.12（主检出的 `agent\.venv\Scripts\python.exe`，或用 `--python`、`AGENTD_PYTHON` 指定）；装了 Vulkan 的显卡驱动（`vulkan-1.dll`）；带 `vulkan_frame` 的角色库（Windows 渲染器只画这种角色）。

平台 helper：

```
app\helpers\windows\build.bat --test
.local\build\helper-windows\ac-helper.exe
{"v":1,"id":1,"op":"hello","params":{"protocol":1,"client":"manual"}}
python -I app\helpers\windows\tests\replay.py
```

`--test` 还会编译并运行浏览器隐私窗口识别测试。

`build.bat` 用 `vswhere` 找到 Visual Studio，载入 `vcvars64.bat`，用静态 CRT 编 `src\*.cpp`，exe 不需要另装运行库；产物在 `<仓库>\.local\build\helper-windows\ac-helper.exe`，外壳在那里找它。`tests\replay.py`（只用标准库）回放 C12 的每个 `ok-*.ndjson` 并用 `validate.py` 检查，核对 helper 能触发的 `bad-*` 情形的错误码和退出码，并核对 helper 的 op 表和 `ops.json` 一致。会读或操作别的窗口的请求都对准脚本自己开的窗口；不发麦克风的 `permissions.request`，因为它会打开麦克风。

开发控制台：在有桌面的会话里跑同一条命令（`py -3 -I tools\dev\dev_console.py …` 或 `python -I …`，可带 `--catalog <current.json>`）。和 macOS 不同的地方：

- helper 用 `app\helpers\windows\build.bat` 建；渲染器 `efw.exe` 是私有组件，config.json 的 `avatar_executable` 指向它。
- 外壳直接起 `app\electron\node_modules\electron\dist\electron.exe`。
- 停组件用 `taskkill /T /F /PID`，整棵进程树一起结束，外壳来不及按顺序停渲染器、agentd 和 helper。子进程在各自的进程组里，终端的 Ctrl-C 只到开发控制台，由开发控制台按顺序停外壳和 vite。
- 「已装 app 的数据目录」检查看 `%APPDATA%\local.agenticcomplex.companion`、`%APPDATA%\Agentic Complex` 和 `%LOCALAPPDATA%\Agentic Complex`。

手动运行外壳时，config.json 必须有 `agentd_dir`、`python`、`agentd_port` 和 `avatar_executable`；不写 `support_dir`、`agentd_state_dir` 时取默认目录。Windows 外壳和 macOS 的其他差异见 [Electron 外壳 · Windows 差异](architecture/shell.md#windows-差异)。

## 门禁

用 `python3 -I tools/qa/gate.py --profile public` 运行公开 CI 的检查，无需私有素材和 GPU。改动 agentd、Electron 或网页交互时，再按上文验证相应功能。

在开发工作树里运行 `python3 -I tools/qa/gate.py --profile dev --checkout "$PWD" --changed main`。门禁按 `tools/qa/suites.json` 和本地套件清单选择受影响的套件及前置步骤。只改测试时，开发档可以单独运行受影响的 Python 模块、Web 单测、浏览器用例或 Electron 单测。Python 会同时运行引用这些模块的测试。改动共用输入或删除文件可能触发整套，改门禁执行器或出现未知路径可能触发全档。

`--only a,b` 运行指定套件及前置步骤。JSON 回执标明本次是否局部运行及复用了哪些结果。用 `--no-cache` 强制实跑。移动目录或修改链接后运行 `python3 -I tools/qa/check_paths.py --links`。

主线执行器有完整回执时，`python3 -I tools/qa/gate_daemon.py status` 从最近 20 份提交档回执中找出当前通过的版本、上一个和最早的其他通过版本。只比较两边都有用例数的套件，单列统计范围变化，排除原生断言数。耗时列出当前实跑最慢的三项，可能包括构建。用 `status --json` 的 `test_review` 查看各套件的净增减。等待共享构建目录的时间单列为 `build_wait_s`。提示不影响通过条件。遇到持续增长，优先合并重复启动应用的场景，删除已失效的预期。

## 开发部署

测试阶段改了网页或 agentd，不重新打包就能在已安装的正式 `Agentic Complex.app` 上试（仅限 macOS，依赖 APFS 克隆与软链接）。签名、权限、原生外壳和 Metal 都还是那个 app 的，只有网页文件、`routes.json` 和 agentd 代码改从开发目录读。开发目录由打包流程里同一段代码（`tools/release/build_components.py` 的 `stage_ui`、`stage_agentd`）生成，逐字节等于打包结果。

开启：在 `~/Library/Application Support/local.agenticcomplex.companion/config.json` 加一行，然后重启 App 一次。

```json
"dev_resources": "<仓库绝对路径>/.local/dev-runtime/current"
```

部署（在主检出里跑；第一次先跑 `all`）：

```sh
python3 -I tools/release/dev_deploy.py web      # 构建 web，连同 UI 素材和 routes.json 部署，网页面板重新载入
python3 -I tools/release/dev_deploy.py agentd   # 部署 agent/agentd，只重启后台服务
python3 -I tools/release/dev_deploy.py all      # 两样都做
```

- 每次部署写一个新目录 `.local/dev-runtime/<UTC 时间>-<提交>[-dirty]/`，没部署的那一半从上一份 APFS 克隆，`dev-receipt.json` 记提交、有没有未提交改动、部署部分（`part`）以及 ui 和 agentd 的哈希；随后通过一次原子 rename 把 `current` 软链指过去，正在跑的 agentd 不会读到半新半旧的文件。只留最近 5 份。
- 运行中的 Electron 外壳通过 `app/electron/src/main/dev-reload.ts` 监听 `dev_resources` 所在父目录的变更；当 `current` 切到新部署并读到新的 `dev-receipt.json` 时，按 `part` 自动处理：`web` 重载网页面板，`agentd` 重启 `agentd`，`all` 两者都做，并在 `companion.log` 记一行 `dev reload <part> commit=...`。App 没在跑时只写好部署文件。脚本最后打印提交号和两个哈希。
- 「诊断」页健康行右侧的「运行来源」会显示「开发目录 │ 提交号」（有未提交改动时注明「含未提交改动」），并用警示色提示；正式打包时显示「正式打包」。App 启动时会在 `companion.log` 记一行 `dev_resources <路径> commit=<提交>`。
- 开发目录里缺的文件仍从 App 自己的 Resources 读；agentd 用开发目录的代码，Python 仍是 App 自带的。

关闭：从 `config.json` 删掉 `dev_resources`，重启 App 一次，就回到 App 自带的网页和 agentd。

这些改动仍要重新打包：Electron 外壳、helper、Metal 渲染、`Info.plist`，以及 agentd 新增的 Python 依赖（开发部署只换代码，不换 App 自带的 Python 环境）。
