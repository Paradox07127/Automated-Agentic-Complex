# 组件与安装

[English](components.en.md)

Agentic Complex 的安装包由 7 种组件组成（`characters.<id>` 每个角色一个）。macOS 和 Windows 都有发行版：macOS 是一个 `Agentic Complex.app`；Windows 是 `tools/release/package_windows.py` 装出的 `Agentic Complex\` 目录，以 Velopack 的 `Setup.exe` 和便携 zip 发行（目录结构见 [Windows 便携版](../tools/release/README.md#windows-便携版)），C11 清单与组合锁的平台是 `windows-x64`。下文的文件位置按 macOS 写。`voice.gsv`、`props.cardtable` 和 `service.mocap` 不在安装包里，用到时下载，见[可下载组件](#5-可下载组件)。

## 1. 组件

| ID | 内容 | 依赖 | 位置 |
|---|---|---|---|
| `host` | Electron 外壳 `MacOS/AgenticComplex` 和它的 `Resources/app/`、平台 helper `MacOS/ac-helper`；解析组件，监督子进程 | 接口 C6、C9（由 agentd 提供） | app 内固定位置 |
| `renderer` | Metal 渲染器 `MacOS/AgenticComplexMetalAvatar`（也提供角色页预览） | — | app 内固定位置 |
| `web-ui` | 网页 UI `ui/` 和桥路由表 `ui-bridge/` | — | `Contents/Resources/components/web-ui/` |
| `runtime.python` | CPython（标准库在 `python312.zip`）和 agentd 用的 Python 依赖，都带预编译 .pyc；入口 `bin/agentic-complex-python` | — | `Contents/Resources/components/<ID>/` |
| `agentd` | agentd 代码（带预编译 .pyc）、`content/`、`agentd_launcher.py`、`character_tool.py` 等工具 | `runtime.python` | 同上 |
| `harness.pi` | Node 和 Pi 运行时 | — | 同上 |
| `characters.<id>` | 一个角色包 | — | 同上 |

- 每个组件目录里有 `component.json`（ID、版本、文件数和大小、入口、依赖）。host 和 renderer 的文件在 app 内原位，其余组件的文件在 `payload/` 下。
- 浏览器扩展（`agent/browser`）不进发行产物。

## 2. 安装和运行

支持目录是 `~/Library/Application Support/<发行 ID>/`（Windows 是 `%APPDATA%\<发行 ID>\`），发行 ID 写在 app 的 `Contents/Resources/distribution.json`（Windows 是 `resources\distribution.json`）的 `id` 里，正式版是 `local.agenticcomplex.companion`。设置、角色库和日志都在这里，换 app 不影响它们。

升级：正式安装的 app 启动后每 6 小时检查一次更新，发现新版本时先提示，确认后再下载；在「设置 › 关于」可立即检查，并在「更新渠道」选稳定版或开发版。也可以手动升级：macOS 退出 Agentic Complex，用新的 `Agentic Complex.app` 替换旧的，再启动；Windows 运行新版的 `Setup.exe`。

## 3. 缺组件时

宿主每次启动都读组合锁，逐个核对组件清单、入口和依赖。没通过的组件写进 `<支持目录>/config.json` 的 `missing_components`（ID → 原因），它的子进程不启动，也不进重启循环。`web-ui` 例外：它没通过时启动准备直接失败，主窗口显示「界面组件无法加载」、原因和下一步（重新下载完整安装包），不写 config.json。打包版的页面只来自 `web-ui`，不读仓库的 `web/dist`。

原因的取值：`componentMissing`、`manifestInvalid`、`manifestMismatch`、`entrypointMissing`、`requirementUnmet`。依赖没满足的组件也记为缺：缺 `runtime.python` 时，`agentd` 记为 `requirementUnmet`。

状态栏菜单里每个子进程一行：「角色」是 renderer，「后台」是 agentd。

| 缺的组件 | 状态栏菜单 | 照常工作的 |
|---|---|---|
| `renderer` | 「角色」：失败：缺少 renderer 组件 | 后台、网页面板 |
| `agentd` | 「后台」：失败：缺少 agentd 组件。导入角色包、导入动作时提示「缺少 agentd 组件」 | 角色照常显示 |
| `runtime.python` | 「后台」：失败：缺少 agentd 组件 | 角色照常显示 |
| 某个 `characters.<id>`，已有角色库 | 无 | 全部。宿主继续用已有的角色库，日志记 `seed migration deferred` |
| `agentd`、`runtime.python` 或某个 `characters.<id>`，首次启动、还没有角色库 | 「角色」「后台」：失败：未找到角色库：缺少 `<ID>` 组件 | 状态栏菜单。补上组件后，下次启动自动建角色库 |
| `web-ui` | 主窗口打开后备页「启动准备失败」：界面组件无法加载（`web-ui <原因>`），请重新下载完整安装包；状态栏菜单：配置错误：同一句 | 只有状态栏菜单；角色和后台都不启动 |

子进程崩溃时按退避重启：300 秒内崩 5 次就停在「失败」。渲染器以退出码 78（角色包和程序版本不符）或 69（无法使用 GPU）退出时直接进「失败」，不重启。

## 4. 每个组件单独运行

下表的命令不需要别的组件在场。`<python>` 是 runtime.python 的 `bin/agentic-complex-python`，在仓库里是 `agent/.venv/bin/python -I -B`；`<agentd>` 是 agentd 组件的 `payload/`，在仓库里 launcher 是 `app/Resources/agentd_launcher.py`，agentd 目录是 `agent/agentd`。

| 组件 | 单独运行 | 对端不在时 | 门禁套件 |
|---|---|---|---|
| `host` | 按[开发说明](development.md)准备 Electron，运行 `npm --prefix app/electron run build`。在 `app/electron` 里执行 `AAC_ELECTRON_E2E=1 node test/count.mjs ELECTRON-E2E test/e2e-headless.test.ts`。外壳在无窗口模式下管理本检出的 agentd 和模拟渲染器。 | 验证进程退出后能恢复、审批能收到答复、退出时按顺序停止子进程。 | `electron-e2e` |
| `renderer` | `Agentic Complex.app/Contents/MacOS/AgenticComplexMetalAvatar --describe` 打印它实现的接口版本。不带 `--agentic-complex-host-socket` 时独立运行，不连 Companion | 连不上 agentd 时报 `configuration_unavailable`，定时重连，角色照常显示 | — |
| `web-ui` | `npm --prefix web run dev`，打开 `/main.html#/overview`。假桥代替宿主和 agentd | — | `web-unit`、`web-visual` |
| `runtime.python` | `<python> -c 'import sys; print(sys.version)'` | — | 发行时的 `artifact_smoke.py` |
| `agentd` | `<python> <agentd>/agentd_launcher.py --agentd-dir <agentd>/agentd -- --port 0 --state-dir <目录> --character-catalog <角色库>/current.json`。端口为 0 时由系统挑，实际端口写在 `<目录>/ui-runtime.json`。不带 `--character-catalog`（也没设 `AGENTD_DEV_CATALOG`）时 agentd 没有角色库，启动后没有角色。参数换成 `-- --describe` 时只打印契约版本 | 不需要宿主 | `agentd-unit`（`test_c9_process.py` 等） |
| `characters.<id>` | `<python> <agentd>/agentd/character_tool.py validate <角色包目录>` | — | `agentd-unit`（`test_character_library.py`） |
| 浏览器扩展（不是发行组件） | `node --test agent/browser/extension/test_*.mjs` | native host 在 agentd 不在时照常运行，报 agentd 不在 | `browser-unit` |

组件通过各自的接口交换数据。对照上表单独验证每个入口，再检查应用能否启动并加载所需组件。

## 5. 可下载组件

agentd 的组件商店把从目录下载的组件装在本地支持目录的 `components/` 下（macOS 是 `~/Library/Application Support/AgenticComplex/components/`，Windows 是 `%LOCALAPPDATA%\Agentic Complex\components\`，`--component-store` 可另指）。`<id>/<版本>/` 是一个 C11 组件目录（`component.json` 和 `payload/`），`installed.json` 记着每个已装 id 的版本。agentd 只装和删，不启动它们，`service.mocap` 除外。外壳把这个目录用 `--component-store` 传给 agentd，并在每次启动 agentd 时读 `installed.json`：`harness.pi`、`voice.gsv` 和 `voice.breeze` 的已装版本合格（清单的 id、版本、平台对得上，入口在，依赖满足）时就用它，否则在 `companion.log` 记一行原因；`harness.pi` 和 `voice.breeze` 随 app 带一份，这时用随包的，`voice.gsv` 就没有。在「设置 › 关于 › 组件」里装好或删除一个组件后，外壳重启 agentd，新组合从这次启动生效。安装、删除和接口见 [agentd · 组件](architecture/agentd.md#组件)。

`props.cardtable` 是牌桌的 3D 道具，版本是 `tools/release/build_components.py` 的 `PROPS_VERSION`，素材变了才加。`voice.gsv` 是本机 gsv.cpp 引擎的 `gsv_server` 和文本前端，用 app 的 `runtime.python` 运行，所以它的 `requires` 写着 `runtime.python` 的版本，版本是 `voice/gsv/lock.json` 的；`voice.breeze` 是本机 Breeze 引擎的 `breeze-server`（入口 `server`，Windows 上带 VC++ 运行库，不带模型），外壳用它填 config.json 的 `breeze_server`，并以 `--breeze-server` 传给 agentd，没有它时 Breeze 不可用。Breeze 的模型不在组件里，用户在「功能 › 语音」下载或导入，见[语音合成服务 · 本机 Breeze 引擎](architecture/voice.md#本机-breeze-引擎)。

`service.mocap` 是视频动捕服务的 Python、依赖包、InstantHMR 代码和模型（Windows 上还有 onnxruntime 要的 CUDA 库），用户在「动捕服务」里选「应用内置」后安装，由 agentd 运行。`python3 -I tools/release/build_mocap_component.py --version <版本> --out <目录>` 在对应的系统上（Apple 芯片的 Mac，或带 NVIDIA 显卡的 Windows）打出压缩包和它的目录条目，并确认模型跑在显卡上；依赖锁是 `mocap/requirements-instant-*.lock`，要用 Python 3.12 运行。

目录是 `--component-index <url>` 处的 `components-index.json`，经 HTTPS 下载；打包的 app 用它自己那次发布里的那一份；每个组件压缩包靠目录里的 `sha256` 校验。

发行打包时把前两个写进发行目录的 `components/`：每个一份 `<id>-<版本>-<平台>.tar.gz` 和一份目录条目 `<id>-<平台>.json`。`tools/release/publish_github.py` 上传它们，并把条目并进这个 release 的 `components-index.json`；`service.mocap` 用 `--component <条目>` 另加。
