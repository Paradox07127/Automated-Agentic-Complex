<div align="center">

# Agentic Complex

**跨平台 3D 桌面角色陪伴应用与模块化个人智能体框架**

[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-macOS%20arm64%20%7C%20Windows%20x64-informational.svg)](#获取与安装)

[简体中文](README.md) · [English](README.en.md)

[核心功能](#核心功能) · [模块化插件](#模块化插件) · [公开与发行边界](#公开仓库发行版与可选组件) · [获取与安装](#获取与安装) · [架构与文档](#架构与文档)

<br>

<table>
  <tr>
    <td align="center" width="144">
      <img src="docs/assets/qq-group.jpg" alt="QQ 群「终末地集成智能体系统」二维码，群号 1079677371" width="128">
    </td>
    <td align="left">
      <b>交流 QQ 群：终末地集成智能体系统</b><br>
      群号：<code>1079677371</code><br>
      扫码或搜索群号加入，交流使用体验、问题反馈与开发讨论。
    </td>
  </tr>
</table>

</div>

> [!CAUTION]
> **实验性质项目 · 早期开发阶段**
>
> 本项目为爱好者开发的**非官方实验性同人项目，仅供开发与技术学习使用**，尚未达到成熟稳定软件标准，使用中可能出现渲染异常、Token/API 费用异常或部分能力未完全接通等问题。
> - 开启后台感知、简报、主动发言或后台任务会持续发起模型调用，请在「设置 › AI 引擎」配置用量上限并按需关闭不使用的插件；建议配合 AI 编程助手与「诊断」页（点主页上方的「后台」打开；在「设置 › 关于」开启**开发者模式**后还有「对话轮次」和「日志」）排查问题。
> - **首次启动需要导入角色包**。公开仓库和发行版均不附带角色包、人设或声线权重。发行版另含界面图像和预编译的闭源 3D 渲染器。从公开源码构建的版本以纯文字模式运行。

---

## 核心功能

**Agentic Complex** 以**面向普通用户的轻量桌面角色陪伴**为核心，搭配**按需开启的模块化智能体框架**；macOS 与 Windows 共享同一套 Electron 外壳、React 控制面板、`agentd` 后台与通用角色包格式，并各配原生系统助手与 GPU 渲染管线（发行版提供）。

<p align="center">
  <img src="docs/assets/character-page.webp" alt="角色页：中间是角色的 3D 预览，左边是角色包信息和档案，右边是总览、外观、动作、语音、舞蹈等页签" width="900">
</p>

| 主页 | 动作 | 功能 |
| :---: | :---: | :---: |
| <img src="docs/assets/home.webp" alt="主页：左侧四个大键，中间圆盘写着角色在做什么，右侧两列小键，下方是快速输入和每日简报"> | <img src="docs/assets/motions-page.webp" alt="动作页：左边是角色预览，右边是动作库的列表和播放按键"> | <img src="docs/assets/features-page.webp" alt="功能页：每个插件一张卡片，连线表示谁依赖谁"> |

<p align="center"><sub>发行版的实际界面。图中的角色包需要自行导入，不随仓库和发行版提供。</sub></p>

- **桌面陪伴与 3D 表现**：无边框透明悬浮（全身/半身构图）、摸头/捏脸/拉手/送礼/目光跟随与闲时自主活动；像游戏里那样走、跑和冲刺；支持窗口遮挡探身、坐到窗口顶部、靠边扶窗、遮挡让位、窗口撞来时躲开、全屏/录屏自动避让；「拍照」可选姿势和滤镜，存成透明背景的图片；画质、抗锯齿、光照、镜头和天气实时可调，描边、高光、调色等画面效果可以逐项开关。
- **角色、外观、动作与 MMD**：独立角色包自由导入、导出与批量管理；支持 EFMI 外观模组（实时开关部件与配色）；支持导入 **VMD、BVH、glTF、GLB、VRMA、FBX** 与 **MMD 整包工程**（身体/表情/镜头/音频与 `[fN]` 偏移对齐），共享跨角色舞蹈库，每支舞可以单独设机位和画面；「动作编排」按场合决定她什么时候做哪个动作；可选接入动作生成（按文字描述）与视频动捕。
- **本机优先的自然语音**：支持本机按住说话（macOS 26 及以上用系统语音识别，macOS 15–25 与 Windows 用本机 SenseVoice）与打断；语音合成默认使用内置 **Breeze 引擎**，用角色的参考音频在本机克隆声音（首次使用在「功能 › 语音」下载语音模型或从本地导入），也可改用内置 **GPT-SoVITS（`gsv.cpp`）引擎**，用角色包里的参考音频合成（引擎和共用底模在首次使用时经确认下载，底模也可从本地文件夹导入），还支持标准 GPT-SoVITS 与 OpenAI TTS 接口；不可用时仅显示文字并写明原因，不静默回退系统朗读。角色包带有角色的录音时，摸头、打招呼这些时候会马上用录音应一声。
- **可切换 AI 引擎的个人智能体**：手表盘风格主页与完整控制台；默认内置 **Pi** 引擎（支持 Anthropic、OpenAI、DeepSeek、Grok/xAI、ChatGPT 订阅、兼容/本机回环 API），可选桥接本机 **Claude Code / Codex / ACP** 及按用途路由；内置联网搜索/抓取、自动记下且随时可改的长期记忆、提醒、授权目录内后台任务与定时任务，以及单次与每日用量上限；回答里的数学公式会排好版。
- **按需感知与协作**支持屏幕识读、陪你看游戏或视频、每日和每周简报、Claude Code 和 Codex 会话跟踪与审批，以及 MCP、CLI 和 WebSocket 接入；也可以让你自己的聊天机器人（AstrBot、NoneBot、Koishi 等）借她的身体和声音回答你。开启[电脑操作](docs/manual/tasks/computer-use.md)就允许角色按请求读取窗口、点击和输入，应用不会逐个窗口询问。
- **隐私设置**可[排除应用和网站](docs/manual/privacy/filters.md)。电脑操作会跳过已识别的无痕窗口，未识别的仍可能被看到。实时桌面协作时，屏幕上看得见的都会发给模型，包括无痕窗口和密码框，只涂黑你自己加进排除名单的内容。视频动捕的实时跟跳直接读取你选的画面，不应用排除名单。凭据通过系统钥匙串或 DPAPI 保存。

---

## 模块化插件

所有能力在 [`protocol/plugins/plugins.json`](protocol/plugins/plugins.json) 中统一管理。默认开启 AI 对话、语音、舞蹈、打牌和射流无人机五项，其余全部默认关闭——关闭时不轮询、不调用模型、不产生后台开销。

| 插件 | 默认 | 设置位置 | 作用 |
| --- | :---: | --- | --- |
| **AI 对话** | 开启 | 功能（账号与模型在 设置 › AI 引擎） | 角色对话、长期记忆与主动搭话 |
| **语音** | 开启 | 功能 | 语音朗读回复与按住说话 |
| **屏幕感知** | 关闭 | 功能 | 本机记录前台窗口与活动摘要 |
| **屏幕识读** | 关闭 | 功能 | 按快捷键读取当前屏幕、选中文字或剪贴板 |
| **智能体会话** | 关闭 | 功能 | 跟踪本机 Claude Code / Codex 会话进度与桌面审批 |
| **每日简报** | 关闭 | 功能 | 按时生成每日和每周简报，并统计角色这一天的活动 |
| **派发任务与定时任务** | 关闭 | 功能 | 在授权文件夹内执行后台长任务与定时任务 |
| **电脑操作** | 关闭 | 功能 | 在应用和网页中代为点击、输入和滚动，排除名单里的除外 |
| **外部智能体接入** | 关闭 | 功能 | 允许本机其他智能体经 MCP、CLI 或 WebSocket 与角色交互，或让你的聊天机器人代替她回答 |
| **动作生成** | 关闭 | 功能 | 按文字描述生成并重定向动作，组件在应用内安装 |
| **视频动捕** | 关闭 | 功能 | 用另行安装的动捕组件或自建服务从视频提取身体、手指、表情与视线 |
| **舞蹈** | 开启 | 功能 | 拖入 MMD 舞蹈文件或在「角色 › 舞蹈」配乐播放 |
| **和角色打牌** | 开启 | 功能 | 快捷轮盘「功能 › 打牌」与角色玩 21 点或斗地主 |
| **射流无人机** | 开启 | 功能 | 快捷轮盘「功能 › 射流无人机」放出无人机朝角色喷水，角色会躲开、被淋湿 |
| **游戏日常** | 关闭 | 功能 | 用你自己装的 MaaEnd 或 maa-cli 做《终末地》《明日方舟》的每日任务；第三方工具可能导致封号，[打开前先看说明](docs/manual/tasks/game-dailies.md) |
| **实时桌面协作** | 关闭 | 功能 | 实时共享屏幕，请角色讲解、指引或代操作 |
| **一起看** | 关闭 | 功能 | 选一个游戏或视频窗口，角色陪你看，看得懂画面和字幕，也会有反应 |

本机 Claude Code、Codex 或 ACP 智能体不是插件，在「设置 › AI 引擎」切换。

---

## 公开仓库、发行版与可选组件

| 内容 | 本公开仓库（AGPL-3.0） | 官方发行版（Releases） | 说明 |
| --- | :---: | :---: | --- |
| 外壳、网页 UI、`agentd`、双平台 Helper、协议与工具链 | 包含源码 | 包含预构建组件 | 核心框架全部开源 |
| 3D 角色渲染器（macOS Metal / Windows Vulkan） | 不含源码 | 包含预编译程序 | 闭源组件；公开源码构建为纯文字模式 |
| 角色包、人设与声线权重 | 不包含 | 不包含 | 在应用内导入兼容的 `.acchar` 角色包 |
| 半身窗口、牌桌等附加界面图像 | 不包含 | 包含 | 随网页界面组件提供 |
| Breeze 语音模型（约 2.5–6.3 GB）、语音底模（`gsv.cpp` ~2.6 GB）与 macOS 15–25、Windows 的语音识别模型 | 不包含 | 按需下载 | 首次使用时下载或确认后下载，Breeze 模型和底模都支持本地导入 |
| 外部可选服务（自建 TTS / 动作生成 / 视频动捕） | 包含源码 | 不随安装包捆绑 | 动作生成和视频动捕在「功能」页一键安装，也可自部署后接入 |

---

## 获取与安装

- **macOS**：Apple Silicon，macOS 15+；提供已签名公证的 `Agentic Complex.dmg` 与应用内更新。
- **Windows**：Windows 10/11 x64（支持 Vulkan 驱动）；提供 Velopack `Setup.exe`、便携 zip 与应用内更新（**当前未签名**，首次运行可能出现 SmartScreen 提示）。

**快速上手**：
1. 下载最新正式版并安装：[Mac（DMG）](https://github.com/Paradox07127/Automated-Agentic-Complex/releases/latest/download/Agentic.Complex-macOS.dmg) · [Windows（Setup.exe）](https://github.com/Paradox07127/Automated-Agentic-Complex/releases/latest/download/Agentic.Complex-Windows-Setup.exe)。免安装版、测试版和更新内容在 [GitHub Releases](https://github.com/Paradox07127/Automated-Agentic-Complex/releases)，步骤见[安装、更新和卸载](docs/manual/start/install.md)。
2. 在首次设置中点「导入角色」，选择 `.acchar` 文件并确认。跳过向导后也可以在「角色 › 角色管理」导入。
3. 想聊天，在向导或「设置 › AI 引擎」中选引擎、登录账号或保存 API Key，再选模型。内置 Pi 无需另装命令行工具。想先打字，在语音步骤选「仅显示文字」。

详细用法、快捷键表、组件结构与升级方式见[产品指南](docs/product.md)和[组件与安装](docs/components.md)。

---

## 架构与文档

```mermaid
flowchart LR
  UI["网页 UI (web/)"] <-->|ui-bridge| Shell["Electron 外壳 (app/electron)"]
  Shell <--> Helper["原生 Helper (app/helpers/)"]
  Shell <--> Agentd["Python 后台 (agent/agentd)"]
  Shell <--> Renderer["3D 渲染器 (发行版预编译)"]
  Agentd --> Renderer
  Agentd <--> Kernel["Pi / Claude Code / Codex / ACP"]
  Agentd <--> Ext["内置引擎或外置 TTS / 动作 / 动捕服务"]
```

### 常用文档导航

全部使用细节、协议契约、外置服务部署与源码开发步骤均维护在 [`docs/`](docs/README.md)：

- **使用指南**：[产品指南](docs/product.md) · [组件与安装](docs/components.md) · [导入外部动作](docs/guides/motion-import.md)
- **架构与接口**：[仓库与运行架构](docs/architecture/overview.md) · [Electron 外壳与 Helper](docs/architecture/shell.md) · [agentd 后台](docs/architecture/agentd.md) · [网页 UI](docs/architecture/web-ui.md) · [工具网关](docs/architecture/tool-gateway.md) · [角色包与动作/动捕服务](docs/architecture/characters.md) · [语音服务架构](docs/architecture/voice.md)
- **从源码开发**：环境准备、单组件构建、公开校验门禁（`python3 -I tools/qa/gate.py --profile public`）与前端假桥调试见[开发](docs/development.md)和[参与贡献](CONTRIBUTING.md)。

---

## Credits

本项目的实现离不开以下优秀的开源项目、模型、开放协议与研究工作：

### 智能体、感知与桌面框架

- **[Pi](https://github.com/earendil-works/pi)**：应用内置的默认 AI 引擎，承担工具循环与多模型服务商接入。
- Pi 使用 **[ripgrep](https://github.com/BurntSushi/ripgrep)** 搜索文件内容，使用 **[fd](https://github.com/sharkdp/fd)** 查找文件。
- **[Agent Client Protocol (ACP)](https://github.com/agentclientprotocol/agent-client-protocol)** & **[Model Context Protocol (MCP)](https://modelcontextprotocol.io/)**：外部 AI 引擎桥接与本机多智能体外部接入所遵循的开放协议。
- **[ActivityWatch](https://github.com/ActivityWatch/activitywatch)**：屏幕注意力时间线的心跳合并、窗口切换与活跃/AFK 区间算法参考。
- **[Electron](https://github.com/electron/electron)** & **[Velopack](https://github.com/velopack/velopack)**：跨平台桌面外壳、Windows 安装向导与双平台应用内增量更新方案。
- **[opensky](https://github.com/saadkamal/opensky)**：实时桌面协作断线重连的做法参考。
- **[N.E.K.O.](https://github.com/Project-N-E-K-O/N.E.K.O)**：角色长期记忆的强化与衰减算法参考。

### 语音合成与语音识别

- **[GPT-SoVITS](https://github.com/RVC-Boss/GPT-SoVITS)**：角色语音合成的核心基础（不随仓库携带模型权重）。
- **[Breeze-TTS-2.cpp](https://github.com/HoppouAI/Breeze-TTS-2.cpp)**：内置本机 Breeze 语音引擎（Metal / Vulkan）的基础。
- **[gsv.cpp](https://github.com/KakaruHayate/gsv.cpp)** & **[llama.cpp / ggml](https://github.com/ggml-org/llama.cpp)**：内置本机 GPT-SoVITS 语音引擎（Metal / Vulkan）与共用底模推理基础。
- **[GPT-SoVITS-mlx](https://github.com/baicai-1145/GPT-SoVITS-mlx)** & **[MLX](https://github.com/ml-explore/mlx)**：可选的 Apple 芯片语音引擎（`voice/mlx/`）的模型代码来源与运行框架。
- **[SenseVoice](https://github.com/FunAudioLLM/SenseVoice)** & **[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)**：macOS 15–25 与 Windows 端本机按住说话语音识别模型（首次使用确认后下载）与 ONNX 推理运行时。
- **[Silero VAD](https://github.com/snakers4/silero-vad)**：macOS 15–25 与 Windows 端按住说话的语音分段。

### 动作、三维导入与视频动捕

- **[NVIDIA ARDY](https://github.com/nv-tlabs/ardy)** & **[NVIDIA Kimodo](https://github.com/nv-tlabs/kimodo)**：可选动作生成服务（SOMA-30）的两个后端（默认 ARDY），根轨迹约束格式取自 Kimodo。
- **[jina-embeddings-v5-text-nano](https://huggingface.co/jinaai/jina-embeddings-v5-text-nano-text-matching)**：动作生成的文本编码器 [Multilingual-kimodo](https://huggingface.co/Iridium-193/Multilingual-kimodo) 由它训练而来（CC BY-NC 4.0，安装时下载）。
- **[InstantHMR](https://github.com/Naturalpad-studio/InstantHMR)** & **[MediaPipe Face Landmarker](https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker)**：可选视频动捕服务（`mocap/`）的身体姿态、3D 手指与面部/视线追踪后端。
- **[YOLOX](https://github.com/Megvii-BaseDetection/YOLOX)**：视频动捕的人物检测。
- **[ufbx](https://github.com/ufbx/ufbx)**：外部 FBX 动作导入解析库。
- **[VRM Add-on for Blender](https://github.com/saturday06/VRM-Addon-for-Blender)**：导入自制模型时的骨骼名称识别表与计分方法。
- **[stb_image](https://github.com/nothings/stb)** & **[bc7enc](https://github.com/richgel999/bc7enc)**：自制模型的贴图读取与压缩。
- **[saba](https://github.com/benikabocha/saba)**、**[three.js](https://github.com/mrdoob/three.js)** & **[babylon-mmd](https://github.com/noname0310/babylon-mmd)**：MMD 动作的膝盖 IK 限制、IK 求解、镜头插值与镜头朝向的实现参考。
- **[EFMI Tools](https://github.com/SpectrumQT/EFMI-Tools)** & **[EFMI](https://github.com/SpectrumQT/EFMI-Package)**：外观模组导入所支持的模组格式。

### 角色渲染（闭源渲染器使用）

- 导入动作时的布料惯性、腿部碰撞体和骨骼二次运动参考了 **[Endfield-Poser](https://github.com/OedoSoldier/Endfield-Poser)** 的思路，由渲染器自行实现。
- **[volk](https://github.com/zeux/volk)** & **[SPIRV-Cross](https://github.com/KhronosGroup/SPIRV-Cross)**：Vulkan 加载与着色器转换。
- **[Bullet](https://github.com/bulletphysics/bullet3)**：PMX 模型自带的刚体物理的求解；接法参考了 saba。

### 牌桌

- **[FPDou](https://arxiv.org/abs/2612.39450)**：斗地主「困难」难度的出牌网络（[Apache 2.0](agent/agentd/play/fpdou/LICENSE.txt)），其代码基于 **[DouZero](https://github.com/kwai/DouZero)**。

### 界面、字体与文档

- **[HarmonyOS Sans](https://developer.huawei.com/consumer/cn/design/resource/)** & **[Material Symbols](https://fonts.google.com/icons)**：控制面板字体（许可见 [`web/public/licenses/HarmonyOS-Sans-LICENSE.txt`](web/public/licenses/HarmonyOS-Sans-LICENSE.txt)）与图标集（[Apache 2.0](web/public/licenses/Material-Symbols-LICENSE.txt)）。
- **[lobe-icons](https://github.com/lobehub/lobe-icons)**：AI 引擎和模型提供方的图标（MIT，许可见 [`web/public/licenses/lobe-icons-LICENSE.txt`](web/public/licenses/lobe-icons-LICENSE.txt)）。
- **[JASSUB](https://github.com/ThaUnknown/jassub)**：显示特效歌词（MIT，内含 libass 等组件，许可见 [`web/public/licenses/JASSUB-LICENSE.txt`](web/public/licenses/JASSUB-LICENSE.txt)）。
- **[KaTeX](https://github.com/KaTeX/KaTeX)**：显示公式（MIT，字体为 SIL OFL 1.1，许可见 [`web/public/licenses/KaTeX-LICENSE.txt`](web/public/licenses/KaTeX-LICENSE.txt)）。
- **[React](https://react.dev/)**、**[TanStack Router & Query](https://tanstack.com/)**、**[Zustand](https://github.com/pmndrs/zustand)** & **[i18next](https://github.com/i18next/i18next)**：网页控制面板框架与三语文案。
- **[Starlight](https://github.com/withastro/starlight)**：文档网站。

完整第三方软件与许可清单见 [`NOTICE`](NOTICE)。

---

## 非官方同人声明与许可

- **非官方同人声明**：本项目与《明日方舟：终末地》开发商及发行商无任何关联，亦未获其认可或授权；相关游戏名称、角色及素材权利归各自权利人所有。本仓库不接受任何游戏素材、解包提取工具或受版权保护角色包的 Issue 与 PR。
- **许可证**：本公开仓库源码采用 [AGPL-3.0](LICENSE) 许可发布；安全问题上报见 [`SECURITY.md`](SECURITY.md)。
