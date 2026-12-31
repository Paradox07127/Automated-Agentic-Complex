# 仓库与运行架构

[English](overview.en.md)

**Agentic Complex** 是一款实验性的桌面角色与个人智能体应用，支持 Apple 芯片的 macOS 和 Windows x64。两端用同一套外壳、网页、agentd 和角色包，只有平台 helper 和渲染器各写一份。Electron 外壳管理窗口、托盘和子进程，控制面板与桌面浮窗是它的网页窗口；系统权限、读屏、截图、按住说话等平台能力由原生 helper 提供。`agentd` 负责角色会话、任务、记忆和工具调用。Metal 宿主（macOS）或 Vulkan 宿主（Windows）从角色库加载可用的渲染和动作资源，语音默认由内置的 Breeze 引擎在本机合成（声音模型要先在「功能 › 语音」下载或导入），也可改用别的语音引擎或外部 TTS 服务；没有可用的语音引擎时只显示文字，不朗读。

功能和交互设计见[产品指南](../product.md)。

## 顶层目录

| 目录 | 内容 |
|---|---|
| `app/` | `electron/`（Electron 外壳：窗口、托盘、子进程监督、agentd 客户端、C3 连接、网页桥，见 [shell.md](shell.md)）、`helpers/mac`（Swift 写的平台 helper `ac-helper`，协议 C12）、`helpers/windows`（Windows 版 helper `ac-helper.exe`）；`Resources/`（`parent_watch.py`，进 host 组件）；`packaging/`（发行配置 `release.json`）；发行入口 `build_app.sh` |
| `web/` | React + TypeScript 网页 UI，在 Electron 外壳的窗口里跑，构建进 web-ui 组件，见 [web-ui.md](web-ui.md) |
| `agent/` | `agentd/`（Python 角色 agent），见 [agentd](agentd.md) |
| 渲染器（不在公开仓库） | macOS Metal 宿主 `metal-avatar-host` 和 Windows Vulkan 渲染器 `efw.exe`。两者都是私有组件，源码不公开，程序只随发行版提供。桌面渲染器向 Electron 的原生插件提供实时预览，macOS 使用 Mach 端口，Windows 使用 C3 连接。渲染器接口见 C1、C2、C3 |
| `characters/` | 角色包工具：导入（`agentic_complex_build/`，入口 `build.py`）、原生包打包（`packaging/`）；角色包由外部工具生成，见[角色包工具与动作生成](characters.md) |
| `motion/` | 动作生成服务：按文字描述生成动作的 HTTP 服务，见[角色包工具与动作生成](characters.md#动作生成服务) |
| `mocap/` | 视频动捕服务（默认关闭；代码随 app 打包，运行环境和模型是可下载组件 `service.mocap`）：实时屏幕/窗口跟跳与视频动作、手部和表情捕捉的 HTTP 服务，见[角色包工具与动作生成](characters.md#视频动捕服务可选扩展) |
| `voice/` | 随包的语音引擎的补丁和构建脚本（`gsv/`、`breeze/`）和 MLX 版 gsv 服务（`mlx/`），见[语音合成服务](voice.md) |
| `protocol/` | 组件之间的接口：进程协议 C1、C2、C3、C6、C8、C9、C12，共享文件 C10，`ui-bridge`（应用宿主 ↔ 网页），以及角色库的文件格式；目录内含登记表、校验器与测试夹具 |
| `tools/` | `dev/`（开发控制台）、`qa/`（门禁、路径检查）、`release/`（发行、打包、门禁回执）、`platform/`（GPU 锁、签名）、`report-server/`（接收错误报告的服务），命令见 [development.md](../development.md) |
| `docs/` | 本目录：现行架构、开发和设计文档，`manual/` 是应用内手册的来源 |
| `docs-site/` | 把 `docs/` 做成文档网站和应用内手册的 Astro 工程，不放正文；网站首页是 `docs/index.md`，`docs/README.md` 只是 GitHub 上的索引 |
| `private` | 本机内容，不在公开仓库 |

以下目录不进 Git：

| 目录 | 内容 |
|---|---|
| `.local/cache/` | 门禁临时目录、GPU 锁文件（`tools/platform/gpu-lock.sh`）、发行构建准备的 `personal-agent-runtime/`（`tools/release/release.py`） |
| `.local/pi-runtime/` | Pi SDK 的 Node 依赖；源码检出里运行时由 `agent/agentd/character_agent/harness/pi_config.py` 找到它 |
| `app/build/` | 发行输出 `releases/`（`release.json` 的 `output_root`） |
| `app/helpers/mac/.build/` | SwiftPM 构建目录 |
| `app/electron/node_modules/`、`app/electron/dist/` | Electron 外壳的依赖和构建产物 |
| `web/node_modules/`、`dist/`、`dist-docs/`、`test-results/`、`playwright-report/`、`.shots/` | 网页依赖、构建和测试产物 |
| `agent/.venv/` | agentd 的 Python 环境；发行构建从这里取解释器和依赖 |

## 运行时进程

```mermaid
flowchart LR
  W[网页 UI] <-->|ui-bridge| C[Electron 外壳]
  C <-->|C12| X[ac-helper]
  C <-->|C6 端点| A[agentd]
  C <-->|C3 宿主 IPC| H[metal-avatar-host]
  C <-->|PreviewTransport 预览帧| P[角色页预览]
  A -->|C1 表演意图| H
  A -->|C2 语音流| H
  A <-->|语音请求和音频| T[语音引擎或 TTS 服务]
```

- 网页 UI 经 preload 装的 `window.agenticComplex` 调主进程的 op，直接请求 agentd 路由只能走 `agentd.request`，按 `protocol/ui-bridge/routes.json` 放行。
- agentd 由 Electron 外壳启动；角色页预览也由桌面 `metal-avatar-host` 进程画。
- 外部 TTS 服务和兼容 OpenAI 的模型 API 不在 app 里；动作生成和动捕服务的代码随 app 打包，也可改接别处运行的服务。config.json 的 `services.<id>`（`tts_api`、`tts_openai`、`tts_breeze`、`motion`、`mocap`、`llm`）各描述一个，「功能」页和「设置 › AI 引擎」改写它。每个服务有三种接法：关闭、直连地址、本机命令。本机命令下 Electron 外壳用 `parent_watch.py` 运行 `command`；动作生成和动捕服务另有默认的「应用内置」（`app`），由 agentd 运行装好的组件 `service.motion`、`service.mocap`；应用退出时这些进程一起退出。新装的发行版里，外部 TTS 服务默认关闭（语音默认用内置的 Breeze 引擎）；动作生成和动捕服务默认是「应用内置」，用它们的两个功能默认关闭。字段和校验见[外壳](shell.md#外置服务)。

agentd 的代码分三层：入口 `agent/agentd/server.py` → `daemon/`（`AgentdServer` 与启动顺序）和 `api/`（HTTP `Handler`，按 `route_registry.py` 的登记检查令牌并分派）→ 领域包（`sessions/`、`observation/`、`personal/`、`character/`、`voice/`、`components/`、`plugins/`、`models/`、`motion/`、`mocap/`、`live/`、`traces/`、`play/`、`tool_gateway/`、`brain/`、`character_agent/`）→ `infra/`（SQLite 存储、令牌文件、状态路径）。各包和留在根目录的文件见 [agentd 代码结构](agentd.md#代码结构)。

agentd 每条工具路径由谁把关、桌面授权何时释放、效果账本和工具注册表见 [tool-gateway.md](tool-gateway.md)。

## 发行版

由 `bash app/build_app.sh` 构建（`tools/release/release.py` → `build_components.py`、`package_app.py`）。产物是 `Agentic Complex.app`，和旁边 `components/` 里要另外下载的组件的压缩包。组件表、安装和缺组件时的表现见 [components.md](../components.md)。检出里没有渲染器源码时，构建出的 app 没有 renderer 组件，没有预览，角色只显示文字。

| 位置 | 内容 |
|---|---|
| `Contents/MacOS/` | `AgenticComplex`（host 组件，Electron 主程序）、`ac-helper`（host 组件，平台 helper）、`AgenticComplexMetalAvatar`（renderer 组件，即 `metal-avatar-host`） |
| `Contents/Frameworks/`、`Contents/Resources/app/`（外壳的 `package.json`、`dist/`）、`parent_watch.py`、`AppIcon.icns` | host 组件。包含 UI 美术的构建提供图标 |
| `Contents/Resources/components/<ID>/` | 组件清单 `component.json`；host、renderer 以外的组件还有 `payload/` |
| `Contents/Resources/distribution.json` | 发行身份、layout、端口、构建版本 |

Windows x64 的程序目录由 `tools/release/package_windows.py` 组装为 `Agentic Complex\` 目录，详情见[发行 · Windows 便携版](../../tools/release/README.md#windows-便携版)。

外部 TTS 服务单独部署。
