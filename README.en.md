<div align="center">

# Agentic Complex

**Cross-Platform 3D Desktop Character Companion & Modular Personal Agent Framework**

[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-macOS%20arm64%20%7C%20Windows%20x64-informational.svg)](#getting-started)

[简体中文](README.md) · [English](README.en.md)

[Features](#features) · [Plug-ins](#modular-plug-ins) · [Public vs. Release Scope](#public-repository-releases--optional-components) · [Getting Started](#getting-started) · [Architecture & Docs](#architecture--documentation)

<br>

<table>
  <tr>
    <td align="center" width="144">
      <img src="docs/assets/qq-group.jpg" alt="QR code for QQ group 终末地集成智能体系统, ID 1079677371" width="128">
    </td>
    <td align="left">
      <b>Community QQ Group: 终末地集成智能体系统</b><br>
      Group ID: <code>1079677371</code><br>
      Scan or search the ID to discuss usage, feedback, and development.
    </td>
  </tr>
</table>

</div>

> [!CAUTION]
> **Experimental Project · Early Development**
>
> This is an **unofficial, experimental fan project for development and learning**, not finished consumer software. You may encounter rendering glitches, unexpected API/token costs, or incomplete features.
> - Background awareness, daily reports, proactive speech, and background tasks make ongoing LLM requests. Configure usage caps under **Settings › AI Engine** and disable unused plug-ins; an AI coding assistant plus the in-app **Diagnostics** page (click **Service** at the top of Home; **Developer Mode** under **Settings › About** adds **Chat Turns** and **Logs**) is recommended for troubleshooting.
> - **Import an Operator Pack to get started.** Operator packs, personas and voice weights are supplied separately. Official releases include additional interface artwork and a prebuilt closed-source 3D renderer. A build from the public repository runs in text-only mode.

---

## Features

**Agentic Complex** is built first as a **lightweight desktop character companion for everyday users**, paired with an **opt-in modular personal agent framework**. macOS and Windows share one Electron shell, React UI, Python `agentd` daemon, and cross-platform Operator pack format, each with a native OS helper and native GPU renderer (prebuilt in official releases).

<p align="center">
  <img src="docs/assets/character-page.en.webp" alt="The Operator page: a 3D preview of the character in the middle, the pack's details and dossier on the left, and tabs such as Overview, Appearance, Motions, Voice and Dance on the right" width="900">
</p>

| Home | Motions | Features |
| :---: | :---: | :---: |
| <img src="docs/assets/home.en.webp" alt="Home: four large keys on the left, a disc in the middle that says what the character is doing, two columns of small keys on the right, and Quick Input and Daily Report below"> | <img src="docs/assets/motions-page.en.webp" alt="The Motions page: the character's preview on the left, the motion library and the play controls on the right"> | <img src="docs/assets/features-page.en.webp" alt="The Features page: a card for each plug-in, with lines that show which needs which"> |

<p align="center"><sub>The released app as it looks. You import the Operator pack in the pictures yourself; neither this repository nor the release includes one.</sub></p>

- **Desktop Companionship & 3D Presentation**: Borderless transparent overlay (full-body or bust framing) with pats, pinches, pulling her by the hand, gifts, mouse gaze tracking, and idle routines; walking, running and sprinting as in the game; window occlusion & peeking, sitting on window tops, edge leaning, automatic step-aside, dodging a window that runs into her, and fullscreen & screen-recording protection; Photo Mode with poses and filters, saved with a transparent background; live quality/anti-aliasing/lighting/camera/weather tuning, with a switch or strength for each picture effect such as outlines, highlights and color grading.
- **Characters, Appearances, Motion & MMD**: Self-contained Operator packs with import, export, and batch management; EFMI appearance mods with live part/color switches; **VMD, BVH, glTF, GLB, VRMA, FBX**, and complete **MMD project** import (body/facial/camera/audio with `[fN]` sync) into a shared dance library, where each dance can keep a view and a look of its own; a Motion Editor that sets by occasion which motions she makes; optional text-to-motion generation and video motion capture.
- **Local-First Voice**: Local push-to-talk (Apple Speech on macOS 26 or later / local SenseVoice on macOS 15–25 and Windows) with barge-in; built-in local **Breeze** synthesis by default, cloning the voice from the character's reference clip (downloads a speech model in Features › Voice on first use, or imports one from a local folder); the built-in local **GPT-SoVITS (`gsv.cpp`)** engine is a choice, synthesizing from the reference clips in the Operator pack (the engine and the shared base model download on first use after consent; the base model can also be imported from a local folder); plus standard GPT-SoVITS and OpenAI TTS services. When voice is unavailable, replies are shown as text only with the reason; it never falls back silently to OS speech. When an Operator pack has the character’s own recordings, she answers a pat or a greeting with one at once.
- **Personal Agent with Switchable AI Engines**: 3D watch-face Home and full control panel; bundled **Pi** AI Engine (Anthropic, OpenAI, DeepSeek, Grok/xAI, ChatGPT subscription, compatible/local loopback APIs) plus optional local **Claude Code / Codex / ACP** bridge and per-purpose routing; web search/fetch, long-term memory that she keeps herself and you can edit, reminders, scoped background tasks & schedules, and per-run/daily usage caps; formulas in replies are typeset.
- **Opt-in awareness and collaboration** include screen reading, watching a game or video with you, daily and weekly reports, Claude Code and Codex session tracking and approvals, and access over MCP, CLI and WebSocket; a chatbot of your own (AstrBot, NoneBot, Koishi and others) can also answer you through her body and voice. Enabling [Computer Control](docs/manual/tasks/computer-use.en.md) lets the Operator read windows, click and type on request without a separate prompt for each window.
- **Privacy settings** let you [exclude apps and sites](docs/manual/privacy/filters.en.md). Computer Control skips recognized private windows; those that go undetected can still be visible. During Live Desktop Collaboration, everything visible on the screen goes to the model, including private windows and password fields; only what you added to the exclusion list is blacked out. Live Follow in Video Motion Capture reads the view you choose, including excluded windows. The app uses macOS Keychain or Windows DPAPI to store credentials.

---

## Modular Plug-ins

All capabilities are declared in [`protocol/plugins/plugins.json`](protocol/plugins/plugins.json). AI chat, voice, dance, cards and the Jet Drone start on by default; disabled plug-ins run zero polling, zero model calls, and zero background work.

| Plug-in | Default | Settings Group | Purpose |
| --- | :---: | --- | --- |
| **AI Chat** | On | Features (account and model in Settings › AI Engine) | Character chat, long-term memory & proactive speech |
| **Voice** | On | Features | Spoken replies & push-to-talk voice input |
| **Screen Awareness** | Off | Features | Local foreground window & activity summaries |
| **Read My Screen** | Off | Features | On-demand screen, selection, or clipboard reading |
| **Agent Sessions** | Off | Features | Local Claude Code / Codex log tracking & desktop approvals |
| **Daily Report** | Off | Features | Scheduled daily & weekly reports, with a tally of the character’s day |
| **Tasks & Schedules** | Off | Features | Background tasks & recurring schedules in scoped folders |
| **Computer Control** | Off | Features | Click, type and scroll in apps and web pages, except those on the exclusion list |
| **External Agent Access** | Off | Features | Let other local agents talk to the character via MCP, CLI or WebSocket, or a chatbot of yours answer in her place |
| **Motion Generation** | Off | Features | Synthesize & retarget motions from text prompts; its component installs in the app |
| **Video Motion Capture** | Off | Features | Extract body, 3D fingers, face & gaze motion from video, with a separately installed component or your own service |
| **Dance** | On | Features | Drop MMD dance files or play them from Operator › Dance |
| **Cards with the Operator** | On | Features | Play twenty-one or Dou Dizhu with the Operator from Features › Cards on the Quick Wheel |
| **Jet Drone** | On | Features | Send out a drone from Features › Jet Drone on the Quick Wheel and spray the character with water; she dodges and gets wet |
| **Game Dailies** | Off | Features | Run the daily tasks of Endfield and Arknights with MaaEnd or maa-cli that you installed; third-party tools can get an account banned, so [read this first](docs/manual/tasks/game-dailies.en.md) |
| **Live Desktop Collaboration** | Off | Features | Share the screen live to have the Operator explain, guide, or act |
| **Watch Together** | Off | Features | Pick a game or video window and the operator watches along, follows the picture and subtitles, and reacts |

Local Claude Code, Codex and ACP agents are not a plug-in; switch to them under **Settings › AI Engine**.

---

## Public Repository, Releases & Optional Components

| Component | This Public Repo (AGPL-3.0) | Official Releases | Notes |
| --- | :---: | :---: | --- |
| Shell, Web UI, `agentd`, OS helpers, protocols & tooling | Full source | Prebuilt components | Core framework is fully open source |
| 3D character renderer (macOS Metal / Windows Vulkan) | Source not included | Prebuilt binaries | Closed source; public builds run text-only |
| Operator packs, personas & voice weights | Not included | Not included | Import a compatible `.acchar` Operator Pack in the app |
| Additional interface artwork for the bust window, card table and other views | Not included | Included | Part of the web interface component |
| Breeze speech model (~2.5–6.3 GB), voice base model (`gsv.cpp` ~2.6 GB) & ASR model for macOS 15–25 and Windows | Not included | On-demand download | Downloaded on first use (the base model and ASR model after consent); local import supported for the Breeze model and base model |
| Optional external services (TTS / Motion / Mocap) | Full source | Not bundled | Motion and Mocap install from the **Features** page; or self-host and connect there |

---

## Getting Started

- **macOS**: Apple Silicon, macOS 15+; signed & notarized `Agentic Complex.dmg` with Velopack in-app updates.
- **Windows**: Windows 10/11 x64 (Vulkan-capable GPU driver); Velopack `Setup.exe`, portable zip, and in-app updates (**currently unsigned**, so Windows SmartScreen may warn on first run).

**Quick Start**:
1. Download and install the latest stable release: [Mac (DMG)](https://github.com/Paradox07127/Automated-Agentic-Complex/releases/latest/download/Agentic.Complex-macOS.dmg) · [Windows (Setup.exe)](https://github.com/Paradox07127/Automated-Agentic-Complex/releases/latest/download/Agentic.Complex-Windows-Setup.exe). Portable builds, betas and release notes are on [GitHub Releases](https://github.com/Paradox07127/Automated-Agentic-Complex/releases); the steps are in [Install, update and uninstall](docs/manual/start/install.en.md).
2. In the setup wizard, click **Import Operator**, choose an `.acchar` file and confirm. If you skip setup, you can also import a pack under **Operator › Manage Operators**.
3. To chat, choose an engine in the wizard or in **Settings › AI Engine**. Sign in or save your API Key, then pick a model. Pi comes with the app. To start with text chat, select **Text Only** in the voice step.

See the [Product guide](docs/product.en.md) for full usage details and shortcuts, and [Release components](docs/components.en.md) for installation and upgrades.

---

## Architecture & Documentation

```mermaid
flowchart LR
  UI["Web UI (web/)"] <-->|ui-bridge| Shell["Electron Shell (app/electron)"]
  Shell <--> Helper["Native Helper (app/helpers/)"]
  Shell <--> Agentd["Python Daemon (agent/agentd)"]
  Shell <--> Renderer["3D Renderer (Prebuilt in Releases)"]
  Agentd --> Renderer
  Agentd <--> Kernel["Pi / Claude Code / Codex / ACP"]
  Agentd <--> Ext["Built-in or External TTS / Motion / Mocap"]
```

### Documentation Map

Full user guides, architecture references, service deployment, and developer workflows live in [`docs/`](docs/README.en.md):

- **Using the App**: [Product guide](docs/product.en.md) · [Release components & installation](docs/components.en.md) · [Importing external motion](docs/guides/motion-import.en.md)
- **Architecture**: [Repository & runtime architecture](docs/architecture/overview.en.md) · [Electron shell & helper](docs/architecture/shell.en.md) · [agentd daemon](docs/architecture/agentd.en.md) · [Web UI](docs/architecture/web-ui.en.md) · [Tool gateway](docs/architecture/tool-gateway.en.md) · [Characters, motion & mocap](docs/architecture/characters.en.md) · [Speech synthesis service](docs/architecture/voice.en.md)
- **Development**: Prerequisites, component builds, public verification (`python3 -I tools/qa/gate.py --profile public`), and standalone Fake Bridge UI development are in [Development](docs/development.en.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

---

## Credits

This project builds on, integrates, or takes inspiration from the following open-source projects, models, protocols, and research works:

### Agent, Awareness & Desktop Shell

- **[Pi](https://github.com/earendil-works/pi)**: Default bundled AI Engine powering tool loops and multi-provider LLM routing.
- Pi uses **[ripgrep](https://github.com/BurntSushi/ripgrep)** to search file contents and **[fd](https://github.com/sharkdp/fd)** to find files.
- **[Agent Client Protocol (ACP)](https://github.com/agentclientprotocol/agent-client-protocol)** & **[Model Context Protocol (MCP)](https://modelcontextprotocol.io/)**: Open protocols used for external AI Engine bridging and local multi-agent integration.
- **[ActivityWatch](https://github.com/ActivityWatch/activitywatch)**: Reference for attention timeline heartbeat merging, window transitions, and active/AFK interval rules.
- **[Electron](https://github.com/electron/electron)** & **[Velopack](https://github.com/velopack/velopack)**: Cross-platform desktop shell, Windows setup installer, and in-app delta updates for macOS and Windows.
- **[opensky](https://github.com/saadkamal/opensky)**: Reference for reconnecting live desktop collaboration after a lost connection.
- **[N.E.K.O.](https://github.com/Project-N-E-K-O/N.E.K.O)**: Reference for how the character's long-term memories gain and lose strength.

### Voice (TTS & Speech Recognition)

- **[GPT-SoVITS](https://github.com/RVC-Boss/GPT-SoVITS)**: Foundation for character voice synthesis (no model weights ship with the repo).
- **[Breeze-TTS-2.cpp](https://github.com/HoppouAI/Breeze-TTS-2.cpp)**: Foundation of the built-in local Breeze voice engine (Metal / Vulkan).
- **[gsv.cpp](https://github.com/KakaruHayate/gsv.cpp)** & **[llama.cpp / ggml](https://github.com/ggml-org/llama.cpp)**: Local built-in GPT-SoVITS inference engine (Metal / Vulkan) and shared base-model runtime.
- **[GPT-SoVITS-mlx](https://github.com/baicai-1145/GPT-SoVITS-mlx)** & **[MLX](https://github.com/ml-explore/mlx)**: Source of the model code and the runtime of the optional Apple silicon voice engine (`voice/mlx/`).
- **[SenseVoice](https://github.com/FunAudioLLM/SenseVoice)** & **[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)**: Local push-to-talk speech recognition on macOS 15–25 and Windows (downloaded on first use after consent) and its ONNX runtime.
- **[Silero VAD](https://github.com/snakers4/silero-vad)**: Speech segmentation for push-to-talk on macOS 15–25 and Windows.

### Motion, 3D Import & Video Mocap

- **[NVIDIA ARDY](https://github.com/nv-tlabs/ardy)** & **[NVIDIA Kimodo](https://github.com/nv-tlabs/kimodo)**: The two backends of the optional SOMA-30 motion generation service (ARDY by default); the root constraint format is Kimodo's.
- **[jina-embeddings-v5-text-nano](https://huggingface.co/jinaai/jina-embeddings-v5-text-nano-text-matching)**: What [Multilingual-kimodo](https://huggingface.co/Iridium-193/Multilingual-kimodo), the text encoder of motion generation, was trained from (CC BY-NC 4.0, downloaded when installed).
- **[InstantHMR](https://github.com/Naturalpad-studio/InstantHMR)** & **[MediaPipe Face Landmarker](https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker)**: Body pose, 3D hand, and facial/iris-gaze tracking backends for optional video motion capture (`mocap/`).
- **[YOLOX](https://github.com/Megvii-BaseDetection/YOLOX)**: Person detection for video motion capture.
- **[ufbx](https://github.com/ufbx/ufbx)**: FBX parser used for external motion import.
- **[VRM Add-on for Blender](https://github.com/saturday06/VRM-Addon-for-Blender)**: Bone name tables and scoring method for importing the user's own models.
- **[stb_image](https://github.com/nothings/stb)** & **[bc7enc](https://github.com/richgel999/bc7enc)**: Reading and compressing the textures of imported models.
- **[saba](https://github.com/benikabocha/saba)**, **[three.js](https://github.com/mrdoob/three.js)** & **[babylon-mmd](https://github.com/noname0310/babylon-mmd)**: References for MMD knee IK limits, IK solving, camera interpolation, and camera orientation.
- **[EFMI Tools](https://github.com/SpectrumQT/EFMI-Tools)** & **[EFMI](https://github.com/SpectrumQT/EFMI-Package)**: The mod format that appearance import supports.

### Character Rendering (Used by the Closed-Source Renderer)

- **[Endfield-Poser](https://github.com/OedoSoldier/Endfield-Poser)** inspired the cloth inertia, leg colliders and secondary bone motion for imported animations; the renderer has its own implementation.
- **[volk](https://github.com/zeux/volk)** & **[SPIRV-Cross](https://github.com/KhronosGroup/SPIRV-Cross)**: Vulkan loading and shader conversion.
- **[Bullet](https://github.com/bulletphysics/bullet3)**: solves the rigid bodies a PMX model brings; how it is driven follows saba.

### Card Table

- **[FPDou](https://arxiv.org/abs/2612.39450)**: The networks that play Dou Dizhu on Hard ([Apache 2.0](agent/agentd/play/fpdou/LICENSE.txt)); its code builds on **[DouZero](https://github.com/kwai/DouZero)**.

### UI, Typography & Docs

- **[HarmonyOS Sans](https://developer.huawei.com/consumer/cn/design/resource/)** & **[Material Symbols](https://fonts.google.com/icons)**: Control panel typeface (license in [`web/public/licenses/HarmonyOS-Sans-LICENSE.txt`](web/public/licenses/HarmonyOS-Sans-LICENSE.txt)) and icon set ([Apache 2.0](web/public/licenses/Material-Symbols-LICENSE.txt)).
- **[lobe-icons](https://github.com/lobehub/lobe-icons)**: Icons of the AI engines and model providers (MIT, see [`web/public/licenses/lobe-icons-LICENSE.txt`](web/public/licenses/lobe-icons-LICENSE.txt)).
- **[JASSUB](https://github.com/ThaUnknown/jassub)**: Draws effect lyrics (MIT, with libass and other parts inside, see [`web/public/licenses/JASSUB-LICENSE.txt`](web/public/licenses/JASSUB-LICENSE.txt)).
- **[KaTeX](https://github.com/KaTeX/KaTeX)**: Draws formulas (MIT, its fonts SIL OFL 1.1, see [`web/public/licenses/KaTeX-LICENSE.txt`](web/public/licenses/KaTeX-LICENSE.txt)).
- **[React](https://react.dev/)**, **[TanStack Router & Query](https://tanstack.com/)**, **[Zustand](https://github.com/pmndrs/zustand)** & **[i18next](https://github.com/i18next/i18next)**: Web control panel framework and its three languages.
- **[Starlight](https://github.com/withastro/starlight)**: Documentation website.

See [`NOTICE`](NOTICE) for the complete list of third-party software and licenses.

---

## Unofficial Fan Project Notice & License

- **Unofficial Fan Project Notice**: This project is not affiliated with, endorsed by, or authorized by the developer or publisher of *Arknights: Endfield*. All game titles, characters, and assets belong to their respective owners. Issues or pull requests containing game assets, extraction tools, or copyrighted character packages will be closed and removed.
- **License**: Public source code is licensed under [AGPL-3.0](LICENSE); see [`SECURITY.md`](SECURITY.md) for security reporting.
