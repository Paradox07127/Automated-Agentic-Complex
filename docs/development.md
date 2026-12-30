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

- 为角色包工具（`characters/`）创建 `.local/venvs/pipeline`，安装 `characters/agentic_complex_build/requirements-mmd.txt`（NumPy；通用交互动作的工具另外需要 SciPy）；运行工具时使用 `.local/venvs/pipeline/bin/python3`：

  ```sh
  uv venv --python 3.12 .local/venvs/pipeline
  uv pip install --python .local/venvs/pipeline/bin/python3 -r characters/agentic_complex_build/requirements-mmd.txt
  ```

- 不要把素材放进仓库。角色包由外部工具生成。
- **Windows x64**：需要 Visual Studio 2022（C++ x64 构建工具）、Node.js ≥ 24.22.1 与 Python 3.12，用于构建 `ac-helper.exe`、Electron 外壳与便携目录（`efw.exe` 是私有组件，不在公开仓库）。具体见下面的 [Windows](#windows) 一节。

## 开发运行（Dev Console）

日常开发推荐使用本地开发控制台，一条命令启动 Vite 热更新服务（`127.0.0.1:5190`）和真 Electron 外壳，外壳按配置监督 `agentd`（端口 `48790`）和 `ac-helper`，不打包 `.app`。渲染器是私有组件：检出里没有渲染器源码时，开发控制台不编也不起渲染器，角色只显示文字。

```sh
python3 -I tools/dev/dev_console.py
# 有私有渲染器源码时，以 release 优化构建它：
python3 -I tools/dev/dev_console.py --release-renderer
```

启动后访问 `http://127.0.0.1:48780/`，可为 `web`、`shell`、`agentd`、`renderer` 分别切换工作树并查看日志；`web` 和 `shell` 可以单独重启，给 `agentd` 或 `renderer` 换工作树会重建并重启外壳。默认传 `--no-push-to-talk --no-attention`，以及「界面圈改」要用的本机调试端口 `9333` 和两个让被挡住的窗口照常绘制的参数；可在开发控制台或命令行末尾追加外壳参数。「圈改界面」打开 `http://127.0.0.1:48781`（`tools/dev/ui_review.mjs`）：在应用画面上圈出一处、写下要怎么改，存进主检出的 `notes/ui-feedback/`，还没处理的条数显示在这一行；它随开发控制台一起停。开发控制台还显示 agentd 的 `/health`（含 `degraded` 项）、渲染器是否连上和它的角色（取本次外壳启动后 `companion.log` 里最后一行 `HOSTLINK`），以及外壳构建后工作树又有新提交时的提示；日志可按文字过滤，或只看错误和警告。日志的时间戳单列一栏，跨天时插一行日期。日志旁的 `trace` 和 `runs` 只读 agentd 状态目录里的数据库：`trace` 是 `activity.sqlite` 的 `trace_events`（每回合的输入、上下文、模型开始 / 首字 / 结束及模型名、token、耗时，语音和收尾；不含每几秒一次的 `behavior.ticked`），`runs` 是 `character-agent/runs.sqlite` 的角色内核运行事件和条目（后端、模型、各段耗时、工具调用、回复文字）。两者都取最近 1000 条；`turn=` 和 `run=` 是同一个 id，用它过滤可以对上一回合。`frames` 是 agentd 和 AI 引擎之间收发的每条消息，用各引擎自己的协议：开发控制台启动外壳时设 `AGENTD_FRAME_LOG=.local/cache/dev-console/agentd-state/harness-frames.jsonl`，记下系统提示词、工具定义、提示词和历史、工具请求和结果、增量文字和用量（凭据和 Codex 的用户配置已换成 `[redacted]`）。内核自己再加的系统提示词和它发给模型服务的原始 HTTP 请求不经过这里，所以不在其中。文件超过 64 MiB 时改名成 `harness-frames.jsonl.1`（替换上一份），再从新文件记起；开发控制台只读当前文件。

- 开发版的设置、数据和日志放在 `.local/cache/dev-console/`，不用正式安装版的 `48800` 端口和 `~/Library/Application Support/` 数据目录。内核的工作区和正式版一样，默认是 `~/AgenticComplex`（在「设置 › AI 引擎 › 工作区」改）；Codex 等本机内核还会写它们自己的目录，例如 `~/.codex`。
- agentd 端口固定是 `48790`，开发控制台没有改端口的参数。公开检出里开发控制台默认用一个空角色库，启动时没有角色；`--catalog <current.json>` 换成别的角色库。
- 接模型：开发版第一次启动会打开「首次设置」向导，可以先关掉。然后二选一：在「设置 › AI 引擎 › 账号」填 API Key 或登录；或者先在终端运行 `codex login`，再在「设置 › AI 引擎」改选 Codex。没接模型时，对话会回 `pi_connection_missing`。

开发控制台给每个组件做这些事：

- **web**：在所选工作树的 `web` 起 vite（`127.0.0.1:5190`，`EF_DEV_HMR_PORT=5190`），改网页即热更新。先运行 `tools/platform/npm_ci.py`：依赖没装过或锁文件变了才重装。
- **shell**：在所选工作树的 `app/electron` 里运行 `tools/platform/npm_ci.py` 和 `node node_modules/electron/install.js`（都只在缺了或变了时安装），再 `npm run build`；用 `swift build -c release` 建同一工作树的 `app/helpers/mac`；有渲染器源码时用 `swift build`（带 `--release-renderer` 时是 `-c release`）建渲染器；写 config.json；等 vite 起来后启动 `electron app/electron --config <config.json> --dev-web-server http://127.0.0.1:5190 --no-push-to-talk --no-attention [外壳参数…]`。主窗口和桌面浮层的页面都取自 vite，真桥不变（见 [Electron 外壳 · 开发模式](architecture/shell.md#开发模式)）。
- **agentd**、**renderer**：在外壳里运行。开发控制台只选它们的工作树（写进 config.json 的 `agentd_dir`、`avatar_executable`），「应用并重启外壳」会重建并重启外壳。不重建、只重启 agentd 和渲染器时用外壳托盘的「重启后台服务与角色」，它会重读 config.json。

Ctrl-C 先停外壳（外壳按顺序停渲染器、agentd 和 helper），再停 vite。

config.json 在主检出的 `.local/cache/dev-console/support/`（外壳的支持目录，跨次保留）。每次启动重算 `agentd_dir`、`python`（主检出的 `agent/.venv`）、`agentd_port`（`48790`）、`support_dir`、`agentd_state_dir`（`.local/cache/dev-console/agentd-state`）、`character_catalog`（开发控制台自己的角色库副本，见下）、`avatar_app` 和 `avatar_executable`，别的设置保留。没写的设置由外壳取默认值，和打包 app 一样。每次启动外壳前，开发控制台用 `tools/dev/voice_engine.py` 把内置语音引擎（`gsv_server` 和它的文本前端）放到 `.local/cache/dev-console/voice-engine/`，并写进 config.json 的 `gsv_server` 和 `gsv_sidecar_script`：带声线的角色用它出声，语音底模在「首次设置」或「功能 › 语音」里下载。同一步把本机 Breeze 引擎的 `breeze-server` 放到 `voice-engine/breeze/`，写进 config.json 的 `breeze_server`（对应打包版的 `voice.breeze` 组件）：由 `voice/breeze/build.py` 按 `voice/breeze/lock.json` 钉住的源码和补丁编出，结果缓存在 `.local/cache/breeze-server/<平台>-<键>/`，键取自 `lock.json`、构建脚本和补丁，都不变就不重编，源码缓存在 `.local/cache/breeze-build/`；Breeze 的模型不随它来，在「功能 › 语音」下载或导入。文本前端用 config.json 的 `python` 运行，所以 `agent/.venv` 里要有发布版给它装的那份包（`app/packaging/requirements-voice-frontend.lock`；其中 jieba 和 pyopenjtalk 的 wheel 由 `tools/release/build_voice_wheels.py` 编进 `.local/cache/voice-frontend-wheels/<平台>`），在主检出根目录执行 `uv pip install --python agent/.venv/bin/python --require-hashes --only-binary=:all: --no-deps --find-links .local/cache/voice-frontend-wheels/darwin-arm64 -r app/packaging/requirements-voice-frontend.lock`；缺包时角色只出文字，语音的原因（`/diag`、`agentd.log`）是 `engine_failed:sidecar_not_ready: ModuleNotFoundError: …`。引擎编不出来时这两项不写，角色只出文字；`breeze-server` 编不出来时不写 `breeze_server`，Breeze 用不了；要用外置服务，在「功能」里选对应服务的接法并填地址，之后保留。目录落在已装 app 的数据目录里，或外壳参数里有 `--config` 时，开发控制台报错退出。

日志在主检出的 `.local/cache/dev-console/`：`web.log`、`shell.log`（构建步骤和 Electron 的输出），以及外壳支持目录下的 `support/logs/companion.log`（页面来源记作 `DEV_WEB …`）、`agentd.log`、`avatar.log`（渲染器）和 `helper.log`。开发控制台里都能看。

开发控制台自己的参数（不传给外壳）：`--help`；`--release-renderer`；`--attention`，默认参数里不带 `--no-attention`，外壳像 app 一样读用户的窗口和输入（让路、窗口场景和按下回报要它）；`--python <路径>`，agentd 用的 Python；`--catalog <current.json>`，角色库（默认是发行配置所指角色库在主检出 `.local/dev-library/` 里的副本，公开配置不指角色库时是那里的一个空角色库：开发控制台里导入的角色、动作和服装只写进这里）；`--check`，见下。外壳或 agentd 起不来时，开发控制台在终端打一行 `dev console: …` 说明原因，然后以 1 退出。

```sh
python3 -I tools/dev/dev_console.py --check [--catalog <current.json>] [外壳参数…]
```

运行 `--check` 需要桌面会话。它在临时目录暂存语音引擎、配置、服务数据和日志，打开开发版外壳，依次检查 Vite、外壳构建与启动、agentd 的 `/health` 和渲染器握手。没有渲染器源码时跳过握手。角色库为空或当前角色只支持文字时，外壳说明无需启动渲染器，检查据此结束。需要绘制角色时，仍须在 `companion.log` 中收到 `HOSTLINK hello character=`。检查结束后停止各进程。通过时打印 `DEV-CONSOLE-CHECK pass`，删除临时目录，以 0 退出。失败时打印失败步骤、已通过的步骤和日志目录，保留临时目录，以 1 退出。

若只需脱离外壳调试网页 UI 与样式，可直接在 `web/` 启动开发服务器（使用内置 Fake Bridge 与 Mock 数据）：

```sh
npm --prefix web ci --ignore-scripts
npm --prefix web run dev
```

## 示例：用 Pi 查阅外部资料

[reference_notes.py](examples/reference_notes.py) 通过 MCP 标准输入输出提供两条虚构的棋盘游戏规则。使用 Pi 并开启原生工具时，把下面这一项加入用户 Pi 配置 `mcp.json` 的 `mcpServers`，将占位符换成本仓库开发环境的绝对路径。删除该项即可断开。

```json
{"reference":{"command":"<agent 环境的 Python>","args":["-I","<reference_notes.py 的路径>"]}}
```

先用 `{"query":"tiles"}` 调用 `lookup`。默认没有写入工具。要收集建议，在 `args` 末尾追加 `"--inbox"` 和一个已存在的独立审核目录的绝对路径。这时可以用 `suggest` 提交新条目的文字；如果是纠错，还需附上查询返回的 ID 和版本。每次提交只留一份 JSON 草稿，由人在来源端复核内容和版本后决定是否采纳。示例没有应用草稿的工具。

要改用只读导出文件，在 `args` 末尾追加 `"--snapshot"` 和它的绝对路径。格式为 `{"tiles":{"revision":2,"text":"Use square tiles."}}`。ID 唯一，长 1–64 个字符；版本为正整数，每次修改都要递增；正文长 1–500 个字符。文件上限 256 KiB，每次查询最多返回 5 条。

只导出用户愿意交给当前模型的资料。原生工具不是沙箱，来源端的写权限应独立保管。示例不修改角色记忆，也不需要打开「外部智能体接入」。

## 构建与测试

agentd 单测（需要先装好 Pi 运行时）：

```sh
cd agent/agentd/tests
AGENTD_DEV_CATALOG="$PWD/fixtures/characters/current.json" ../../.venv/bin/python -I -m unittest discover -s . -p 'test_*.py'
```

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
bash app/helpers/mac/third_party.sh app/helpers/mac/.build/release   # macOS 15 到 25 的语音识别要的动态库
app/helpers/mac/.build/release/ac-helper
{"v":1,"id":1,"op":"hello","params":{"protocol":1,"client":"manual"}}
bash app/helpers/mac/Tests/gate.sh                          # 构建、单测和 C12 回放
```

`Tests/gate.sh` 构建 helper、跑包的单测和 `Tests/replay.py`。回放把 C12 的每个 `examples/ok-*.ndjson` 发给 helper，用 `validate.py` 检查整段会话。回放只开自己的测试面板 `ac-helper-testwindow`，不弹权限框、不激活别的 app；读私有剪贴板（`AC_HELPER_PASTEBOARD`），麦克风换成 440 Hz 的合成音（`AC_HELPER_MIC_SYNTHETIC`）或一个 WAV（`AC_HELPER_MIC_WAV`），点击和滚动事件只记录不发出，所以没有系统授权也能跑；要「辅助功能」或「屏幕录制」授权的检查在没有授权时打印一行说明并跳过。

`AC_HELPER_SPEECH=sensevoice` 让 macOS 26 或更新也用 SenseVoice。它的检查要 `third_party.sh` 取来的动态库，以及 `.local/cache/helper-models`（或 `AC_HELPER_MODELS_DIR`）里的模型，缺一样就跳过。


### 网页

所有命令在仓库根目录运行，或先进 `web/` 去掉 `--prefix`。

```sh
npm --prefix web ci --ignore-scripts   # 装依赖（版本锁在 package-lock.json）
npm --prefix web run dev               # 开发服务器，打开 /main.html#/overview
npm --prefix web run gen:tokens        # tokens.json -> tokens.css
npm --prefix web run check             # i18n + tsc --noEmit + 下面的 check:unused、check:dup（门禁的 web-types）
npm --prefix web run i18n:types        # 生成 protocol/i18n/resources.d.ts
npm --prefix web run build             # 产出 dist/main.html 和 dist/stack.html
npm --prefix web test                  # vitest 单测
npm --prefix web run check:routes      # 路由契约检查
npm --prefix web run e2e:smoke         # Playwright（Chromium）
npm --prefix web run e2e               # 全部 e2e
```

e2e 的端口默认是 `4317`，并行的工作树各设一个 `EF_WEB_PORT`。第一次跑 e2e 前装浏览器（下到 Playwright 的默认缓存，不进仓库）：`(cd web && npx playwright install chromium)`。各项检查的规则见[网页 UI](architecture/web-ui.md)。

页面共用的部件在 `web/src/ui/`（游戏样式的在 `web/src/ui/game/`），画新东西前先在那里找。

#### 防止杂物回来的检查

清掉的东西不该再长回来。下面几项各管一类，红了时按它打印的提示改：

- 演示代码（mock 数据、假桥、演示预设）进了 app 的包：`npm --prefix web run build -- --mode app` 失败并打印那个文件。红了：把要用的东西挪出演示目录，或改成不经演示代码。
- `check:unused`：没人用的文件或导出（knip，入口配置在 `scripts/knip.jsonc`）。红了：删掉它，或用上它。
- `check:dup`：`src/` 里的复制代码（jscpd，配置在 `scripts/jscpd.json`；ts、tsx 里名字一一改过的副本也算；测试、生成文件、演示和 mock 数据、语言表不查）。红了：只留一份，挪到最近的共用模块；碰巧相同的两段用 `jscpd:ignore-start` 和 `jscpd:ignore-end` 围住并注明理由。

## Windows

需要 Visual Studio 2022 或它的 Build Tools，带「使用 C++ 的桌面开发」（x64 C++ 工具和 Windows SDK 的 `fxc`），`vswhere.exe` 在默认位置；Node 24（`node`、`npm.cmd`、`npx.cmd` 在 PATH 上）和 Git；装了 agentd 依赖的 CPython 3.12（主检出的 `agent\.venv\Scripts\python.exe`，或用 `--python`、`AGENTD_PYTHON` 指定）；装了 Vulkan 的显卡驱动（`vulkan-1.dll`）；带 `vulkan_frame` 的角色库（Windows 渲染器只画这种角色）。

平台 helper：

```
app\helpers\windows\build.bat --test
.local\build\helper-windows\ac-helper.exe
{"v":1,"id":1,"op":"hello","params":{"protocol":1,"client":"manual"}}
python -I app\helpers\windows\tests\replay.py
```

`--test` 还会编译并运行三个单元测试：浏览器隐私窗口识别、进程的父子关系、密码框名称识别。

`build.bat` 用 `vswhere` 找到 Visual Studio，载入 `vcvars64.bat`，用静态 CRT 编 `src\*.cpp`，exe 不需要另装运行库；产物在 `<仓库>\.local\build\helper-windows\ac-helper.exe`，外壳在那里找它。`tests\replay.py`（只用标准库）回放 C12 的每个 `ok-*.ndjson` 并用 `validate.py` 检查，核对 helper 能触发的 `bad-*` 情形的错误码和退出码，并核对 helper 的 op 表和 `ops.json` 一致。会读或操作别的窗口的请求都对准脚本自己开的窗口；不发麦克风的 `permissions.request`，因为它会打开麦克风。

开发控制台：在有桌面的会话里跑同一条命令（`py -3 -I tools\dev\dev_console.py …` 或 `python -I …`，可带 `--catalog <current.json>`）。和 macOS 不同的地方：

- helper 用 `app\helpers\windows\build.bat` 建；渲染器 `efw.exe` 是私有组件，config.json 的 `avatar_executable` 指向它。
- 外壳直接起 `app\electron\node_modules\electron\dist\electron.exe`。
- 停组件用 `taskkill /T /F /PID`，整棵进程树一起结束，外壳来不及按顺序停渲染器、agentd 和 helper。子进程在各自的进程组里，终端的 Ctrl-C 只到开发控制台，由开发控制台按顺序停外壳和 vite。
- 「已装 app 的数据目录」检查看 `%APPDATA%\local.agenticcomplex.companion`、`%APPDATA%\Agentic Complex` 和 `%LOCALAPPDATA%\Agentic Complex`。

手动运行外壳时，config.json 必须有 `agentd_dir`、`python` 和 `agentd_port`；要显示角色画面，还要写 `avatar_app`（渲染器所在目录）和 `avatar_executable`（`efw.exe`）；不写 `support_dir`、`agentd_state_dir` 时用 config.json 所在的目录和其中的 `agentd/`；要接着用已装 app 的数据，把这两个字段写成它的目录。Windows 外壳和 macOS 的其他差异见 [Electron 外壳 · Windows 差异](architecture/shell.md#windows-差异)。

## 示例：接收设备通知

在桌面端用 Python 3.12 运行 [device_events.py](examples/device_events.py)，默认只预览。标准输入每行一个 JSON 对象，例如：

```json
{"id":1,"event":"attention"}
```

要实际通知，打开[外部智能体接入](manual/tasks/external-agents.md)，用 `--launcher` 指定它提供的本机命令的绝对路径。只有 `attention`、`done`、`failed` 对应的三条固定消息会交给 `character-notify`。每条输入流只接一个可信来源，传输和身份验证由来源端处理，不要共享应用凭据。

每个事件使用不同的正整数 ID（小于 2³¹）。进程退出前，对最近 128 次预览、已接收和结果不明的事件去重。同一 ID 换了事件类型会报冲突。`disabled` 和 `unavailable` 可以重试，`unknown` 要先核实再重发。`accepted` 只说明应用选了卡片或语音，不足以确认已显示、已播放、用户已读或任务成功。其他渠道照常投递。

## 门禁

用 `python3 -I tools/qa/gate.py --profile public` 运行公开 CI 的检查，无需私有素材和 GPU。改动 agentd、Electron 或网页交互时，再按上文验证相应功能。

合入前在开发工作树里运行 `python3 -I tools/qa/gate.py --profile fast --checkout "$PWD" --changed main`：它只跑开发档里不需要屏幕、显卡和完整应用的套件，通过的结果合入时直接复用。整个开发档由 `land.py` 跑。门禁按 `tools/qa/suites.json` 和本地套件清单选择受影响的套件及前置步骤。`tests/`、`Tests/` 目录里的文件只影响 `paths` 指到那个目录里的套件。同时跑 6 个套件，上次用时长的先开始。只改测试时可以单独运行受影响的 Python 模块、Web 单测、浏览器用例或 Electron 单测。Python 会同时运行引用这些模块的测试。改动共用输入或删除文件可能触发整套，改门禁执行器或出现未知路径会跑整个开发档。

`--only a,b` 运行指定套件及前置步骤。JSON 回执标明本次是否局部运行及复用了哪些结果。用 `--no-cache` 强制实跑。移动目录或修改链接后运行 `python3 -I tools/qa/check_paths.py`。`python3 -I tools/qa/line_budget.py` 列出各部分的行数和比上个版本的增减，不影响通过条件。

只改文字（`suites.json` 的 `text` 列出的路径、README，以及键没有增减的 `protocol/i18n/` 文案）时，只跑 `repo-scan` 和 `text` 两个小套件，以及 `text` 的前置步骤 `web-ci`。文案增删了键，按普通改动选套件。

改动用 `python3 -I tools/qa/land.py` 合入 `main`：它把候选叠在 `main` 上跑开发档，失败的套件重跑一次（已通过的测试模块不再跑），通过就快进。冲突只在生成的文件里时，它重跑生成器后继续。同一条测试一天内在别的分支上也红过，就先单独在 `main` 上跑它；`main` 也红就停下并发通知。合入检查的 PASS 就是结论，不再验第二遍，`refs/endfield/green` 随 `main` 前移。

主线执行器（`python3 -I tools/qa/gate_daemon.py ensure` 启动，`status` 查看）每晚做一次完整检查：不用缓存跑整个开发档，失败就重跑一次。还是红就发通知，`refs/endfield/green` 撤下，直到下一次合入或通过。每个红的检查（Windows 的也是），`status` 和下一次合入的输出都列出套件、日志和上次通过之后的提交。之后在电脑空闲时跑需要屏幕和显卡的 Mac 档，有鼠标键盘操作就停下，空闲了再接着跑。这些套件只判断画面的内容、数量和先后，耗时打印出来，不影响结果。Windows 主机的显卡空闲时，另一个进程在上面跑 Windows 档。`gate_daemon.py night` 立刻对 `main` 做这三项检查，公开发行打包时会先跑它。
