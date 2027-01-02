# 组件与安装

[English](components.en.md)

Agentic Complex 的安装包由 7 种组件组成，不带角色。macOS 和 Windows 都有发行版：macOS 是一个 `Agentic Complex.app`；Windows 是 `tools/release/package_windows.py` 装出的 `Agentic Complex\` 目录，以 Velopack 的 `Setup.exe` 和便携 zip 发行（目录结构见 [Windows 便携版](../tools/release/README.md#windows-便携版)），清单的平台是 `windows-x64`。下文的文件位置按 macOS 写。`voice.gsv`、`props.cardtable`、`service.motion` 和 `service.mocap` 不在安装包里，用到时下载，见[可下载组件](#5-可下载组件)。

## 1. 组件

| ID | 内容 | 依赖 | 位置 |
|---|---|---|---|
| `host` | Electron 外壳 `MacOS/AgenticComplex` 和它的 `Resources/app/`、平台 helper `MacOS/ac-helper`；监督子进程 | 接口 C6、C9（由 agentd 提供） | app 内固定位置 |
| `renderer` | Metal 渲染器 `MacOS/AgenticComplexMetalAvatar`（也提供角色页预览） | — | app 内固定位置 |
| `web-ui` | 网页 UI `ui/` 和桥路由表 `ui-bridge/` | — | `Contents/Resources/components/web-ui/` |
| `runtime.python` | CPython（标准库在 `python312.zip`）和 agentd 用的 Python 依赖，都带预编译 .pyc；入口 `bin/agentic-complex-python` | — | `Contents/Resources/components/<ID>/` |
| `agentd` | agentd 代码（带预编译 .pyc）、`content/`、`character_tool.py` 等工具 | `runtime.python` | 同上 |
| `harness.pi` | Node、Pi 运行时，和 Pi 搜索文件用的 `rg`、`fd` | `agentd` | 同上 |
| `voice.breeze` | 本机 Breeze 语音引擎 `breeze-server`（不带模型） | — | 同上 |

- 每个组件目录里有 `component.json`（ID、版本、平台、文件数和大小、入口、依赖）。其余组件的文件在 `payload/` 下；host 和 renderer 的文件在 app 内原位，它们的 `component.json` 只写 ID、版本、平台和提供的接口。

## 2. 安装和运行

支持目录是 `~/Library/Application Support/<发行 ID>/`（Windows 是 `%APPDATA%\<发行 ID>\`），发行 ID 写在 app 的 `Contents/Resources/distribution.json`（Windows 是 `resources\distribution.json`）的 `id` 里，正式版是 `local.agenticcomplex.companion`。设置、角色库和日志都在这里，换 app 不影响它们。

升级：「自动检查更新」开着时（默认开），正式安装的 app 在启动后和之后每 6 小时检查一次更新，发现新版本时先提示，确认后再下载；在「设置 › 关于」可立即检查，并在「更新渠道」选稳定版或开发版。也可以手动升级：macOS 退出 Agentic Complex，用新的 `Agentic Complex.app` 替换旧的，再启动；Windows 运行新版的 `Setup.exe`。

## 3. 缺组件时

随 app 带的 `renderer`、`runtime.python`、`agentd` 和 `web-ui` 在 app 内的位置固定（`app/electron/src/main/components.ts`），宿主启动时不核对它们，也不写进 config.json。少了哪个，它的子进程启动失败，其余照常。`web-ui` 例外：少了它启动准备直接失败，主窗口显示「界面组件无法加载」和下一步（重新下载完整安装包），不写 config.json。打包版的页面只来自 `web-ui`，不读仓库的 `web/dist`。

点菜单栏图标打开的控制台里每个子进程一格：「角色」是 renderer，「后台服务」是 agentd；主页上方也有这两格，agentd 那格写作「后台」。任何一个启动失败时，菜单栏图标变为出错状态。

| 缺的组件 | 界面上的表现 | 照常工作的 |
|---|---|---|
| `renderer` | 「角色」：启动失败；「诊断」页写出原因「未找到可执行程序：<路径>」 | 后台、网页面板 |
| `agentd` | 「后台服务」：等待重启，反复崩溃后为启动失败，约一分钟再试一次；「诊断」页只写「无响应」 | 角色照常显示 |
| `runtime.python` | 「后台服务」：启动失败；「诊断」页只写「无响应」，原因在 `companion.log` 的 `STATUS agentd=failed(…)` 行 | 角色照常显示 |
| `web-ui` | 主窗口打开后备页「启动准备失败」：界面组件无法加载，请重新下载完整安装包；托盘菜单：配置错误：配置文件存在错误，请前往「设置」或「诊断」排查 | 只有托盘菜单；角色和后台都不启动 |

子进程崩溃时按退避重启：300 秒内崩 5 次进入「启动失败」，之后每 60 秒再启动一次。agentd 就绪后外壳仍每 10 秒问一次 `/health`，它连续 60 秒没有回答（睡眠不算）时外壳结束它，再同样按退避重启。渲染器以退出码 78（角色包和程序版本不符）、69 或 71（无法使用 GPU；71 是 Vulkan 无法运行）退出时直接进「启动失败」，不重启。

## 4. 每个组件单独运行

下表的命令不需要别的组件在场。`<python>` 是 runtime.python 的 `bin/agentic-complex-python`，在仓库里是 `agent/.venv/bin/python -I -B`；`<agentd>` 是 agentd 组件的 `payload/`，在仓库里 `<agentd>/agentd` 是 `agent/agentd`。

| 组件 | 单独运行 | 对端不在时 | 门禁套件 |
|---|---|---|---|
| `host` | 按[开发说明](development.md)准备 Electron，运行 `npm --prefix app/electron run build`。在 `app/electron` 里执行 `AAC_ELECTRON_E2E=1 node test/count.mjs ELECTRON-E2E test/e2e-headless.test.ts`。外壳在无窗口模式下管理本检出的 agentd 和模拟渲染器。 | 验证进程退出后能恢复、审批能收到答复、退出时按顺序停止子进程。 | `electron-e2e` |
| `renderer` | `Agentic Complex.app/Contents/MacOS/AgenticComplexMetalAvatar --character-catalog <角色库>/current.json` 画出默认角色，120 帧后退出；加 `--resident` 一直运行。不带 `--agentic-complex-host-socket` 时独立运行，不连外壳 | 连不上 agentd 时定时重连，角色照常显示 | — |
| `web-ui` | `npm --prefix web run dev`，打开 `/main.html#/overview`。假桥代替宿主和 agentd | — | `web-unit`、`web-visual` |
| `runtime.python` | `<python> -c 'import sys; print(sys.version)'` | — | 发行时的 `artifact_smoke.py` |
| `agentd` | `<python> <agentd>/agentd/server.py --port 0 --state-dir <目录> --character-catalog <角色库>/current.json`。端口为 0 时由系统挑，实际端口写在 `<目录>/ui-runtime.json`。不带 `--character-catalog`（也没设 `AGENTD_DEV_CATALOG`）时 agentd 没有角色库，启动后没有角色。参数换成 `--describe` 时只打印契约版本 | 不需要宿主 | `agentd-unit`（`test_c9_process.py` 等） |

组件通过各自的接口交换数据。对照上表单独验证每个入口，再检查应用能否启动并加载所需组件。

## 5. 可下载组件

agentd 的组件商店把从目录下载的组件装在本地支持目录的 `components/` 下（macOS 是 `~/Library/Application Support/AgenticComplex/components/`，Windows 是 `%LOCALAPPDATA%\Agentic Complex\components\`，`--component-store` 可另指）。`<id>/<版本>/` 是一个组件目录（`component.json` 和 `payload/`），`installed.json` 记着每个已装 id 的版本。agentd 只装和删，不启动它们，`service.motion` 和 `service.mocap` 除外。外壳把这个目录用 `--component-store` 传给 agentd，并在每次启动 agentd 时、以及装好或删除 `props.cardtable` 后读 `installed.json`：`harness.pi`、`voice.gsv`、`voice.breeze` 和 `props.cardtable` 的已装版本合格（比随 app 带的新，清单的 id、版本、平台对得上，入口在，它的 `requires` 这个 app 都满足）时就用它，否则在 `companion.log` 记一行原因；`harness.pi` 和 `voice.breeze` 随 app 带一份，这时用随包的，`voice.gsv` 和 `props.cardtable` 就没有。agentd 启动清理商店时，如果某个已装副本不再比随 app 带的新，也会直接删掉该副本，并保留不像是组件目录的其他文件夹。在「设置 › 关于 › 组件」里装好或删除一个组件（`service.motion` 和 `service.mocap` 除外）后，外壳重启 agentd，新组合从这次启动生效；`props.cardtable` 只有渲染器用，换它只重启渲染器。有新版本可更新的组件仍可直接移除；更新或移除正在被使用的组件（含 `voice.gsv`、`voice.breeze`、`harness.pi` 和动作/动捕组件）前，agentd 会先停掉占用它的进程。安装、删除和接口见 [agentd · 组件](architecture/agentd.md#组件)。

`harness.pi` 的版本是 Pi 自己的版本后面加一个数（如 `1.10.0.2874512345`）。这个数由打包工具从 Pi 的 `package-lock.json`、Node 的锁文件、`rg` 和 `fd` 的锁文件、`pi_install_runtime.py`（它决定包里留下 Pi 的哪些部分）自动算出，四者有一个变了它就变，不用手工改，也不分先后。组件用 `requires` 里的 `endfield-pi-runtime` 写明这个数，`agentd` 提供同一个数，所以 app 只用为它自己打的那一份；没有这个数的旧副本由 `OLDEST` 拒绝。组件页面上只显示 Pi 自己的版本。

`props.cardtable` 是牌桌的 3D 道具，版本是 `tools/release/build_components.py` 的 `PROPS_VERSION`，素材或角色包格式变了就加，格式变了时 `protocol/ui-bridge/components.mts` 的 `OLDEST` 一起改。`voice.gsv` 是本机 gsv.cpp 引擎的 `gsv_server` 和文本前端，用 app 的 `runtime.python` 运行，版本是 `voice/gsv/lock.json` 的：它的构建输入变了（同一文件的 `inputs` 对不上，打包会失败）或 Python 换了次版本，都要把版本加大（换了 Python 而没有加，`publish_github.py` 拒绝上传）；`voice.breeze` 是本机 Breeze 引擎的 `breeze-server`（入口 `server`，Windows 上带 VC++ 运行库，不带模型），外壳以 `--breeze-server` 传给 agentd，没有它时 Breeze 不可用。Breeze 的模型不在组件里，用户在「功能 › 语音」下载或导入，见[语音合成服务 · 本机 Breeze 引擎](architecture/voice.md#本机-breeze-引擎)。

`service.motion` 是动作生成服务的运行环境和模型：生成动作的 ARDY，和理解文字的 Multilingual-kimodo（CC BY-NC 4.0，仅限非商业用途）。用户在「动作生成服务」里选「应用内置」（默认）后安装，由 agentd 运行，令牌也由它自己管；总下载大小和装好后的占用在安装时显示。Mac 要 Apple 芯片，Windows 要 NVIDIA 显卡。压缩包里只有 Python、ARDY 和安装脚本；模型（Hugging Face）和 Python 软件包（PyPI，CUDA 版 torch 在 PyTorch 的索引）由目录条目的 `files` 列出，app 各从原处下载。`python3 -I tools/release/build_motion_component.py --version <版本> --out <目录>` 在对应的系统上打出压缩包和条目，按 app 的方式装一遍，并试着生成一段动作；依赖锁是 `motion/requirements-*.lock`。

`motion.hymotion` 和 `motion.hymotion-lite` 是 `service.motion` 可以改用的腾讯 HY-Motion 1.0 和 1.0 Lite，用户在安装或更换动作模型时选。它们不在目录里，也没有压缩包：`agent/agentd/motion/weights.py` 写着每个文件的地址、大小和 sha256，app 从腾讯、Qwen、OpenAI 等发布者的地址下载。换模型文件就改这里，并把 `VERSION` 加大。两个模型共用的权重文件如果已由另一个已装组件校验好，安装时会用硬链接直接复用，不再重复下载和占空间；移除 `service.motion` 时，界面会提示一并移除已装的 HY-Motion 权重。

`service.mocap` 是视频动捕服务的 Python、依赖包、InstantHMR 代码和模型（Windows 上还有 onnxruntime 要的 CUDA 库，来自 NVIDIA 在 PyPI 上的软件包），依赖包和模型同样是单独的下载，只有人体模型裁到关节用得到的部分、放在压缩包里；用户在「动捕服务」里选「应用内置」后安装，由 agentd 运行。`python3 -I tools/release/build_mocap_component.py --version <版本> --out <目录>` 在对应的系统上（Apple 芯片的 Mac，或带 NVIDIA 显卡的 Windows）打出压缩包和它的目录条目，按 app 的方式装一遍，并确认模型跑在显卡上；依赖锁是 `mocap/requirements-instant-*.lock` 和 `mocap/requirements-cuda-windows.lock`，要用 Python 3.12 运行。

目录是 `--component-index <url>` 处的 `components-index.json`，经 HTTPS 下载；每个组件压缩包靠目录里的 `sha256` 校验。条目可以另有 `files`（压缩包以外要下载的文件，每个有 `name`、`url`、`sha256`、`bytes`）和 `archive_bytes`（压缩包大小）；这时 `bytes` 是全部下载量。压缩包里有 `payload/setup/setup.py` 的组件自己完成安装：全部下载好后，agentd 用组件自带的 Python（`entrypoints.python`）离线运行这个脚本，再删掉 `payload/setup/`；只有脚本用得到的文件，`files` 也放在那里。这样的条目要 `component-setup`，不会运行脚本的 app 就不会提供它。打包的 app 不论哪个版本都读同一份：仓库里 tag 为 `downloads` 的固定 release 上的那一份（更早发布的 app 读它自己那次发布里的）。

目录里同一个组件可以有几个版本，旧的不删。每个条目用 `requires` 写明它要什么：`voice.gsv` 要 `runtime.python` 的次版本（如 `3.12`），`props.cardtable` 要牌桌格式 `endfield-cardtable`，`service.motion` 要 `motion-encoder`（app 的动作服务读得懂的文本编码器），`service.mocap` 要 `mocap-websockets`（app 的动捕服务按哪个大版本的 websockets 写）。app 提供的是各随包组件 `component.json` 的 `id`、`version` 和 `provides`；牌桌格式由 `renderer` 提供，打包时从渲染器源码的 `PC_TABLE_SCHEMA` 读出；`component-setup`、`motion-encoder` 和 `mocap-websockets` 由 agentd 自己提供。要求的版本与提供的相同，或是它开头的几段（`3.12` 对 `3.12.9`），就算满足。另外，app 不用低于 `protocol/ui-bridge/components.mts` 里 `OLDEST` 所写版本的组件；agentd 对 `service.motion` 和 `service.mocap` 用 `motion/installed.py`、`mocap/installed.py` 里同样的 `OLDEST`，更旧的不启动。app 只提供满足的里面最新的一个；一个都不满足时，「设置 › 关于 › 组件」写「没有适合这个版本应用的下载」；撤下的组件先写撤下的原因。app 更新后，已装的版本不再满足时，那一行写需要更新，按「更新」换成合用的版本。

发行打包时把 `voice.gsv` 和 `props.cardtable` 写进发行目录的 `components/`：每个一份 `<id>-<版本>-<平台>.tar.gz` 和一份目录条目 `<id>-<平台>.json`。`tools/release/publish_github.py` 把它们传到 `downloads` 这个 release，再把条目并进那里的 `components-index.json`；`service.mocap` 和 `service.motion` 用 `--component <条目>` 另加。步骤见 [发行工具](../tools/release/README.md#windows-便携版)。
