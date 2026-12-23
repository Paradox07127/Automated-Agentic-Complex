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
> - Background awareness, daily briefs, proactive speech, and background tasks make ongoing LLM requests. Configure usage caps under **Settings › AI Engine** and disable unused plug-ins; an AI coding assistant plus the in-app **Diagnostics** page (shown after enabling **Developer mode** under **Settings › About**) is recommended for troubleshooting.
> - **Assets & open-source boundary**: Neither this repository nor official releases include **any game assets, character packages, personas, or voice weights**. The 3D renderer is closed source and ships only as prebuilt binaries in official releases; building from this public repo runs characters in text-only mode.

---

## Features

**Agentic Complex** is built first as a **lightweight desktop character companion for everyday users**, paired with an **opt-in modular personal agent framework**. macOS and Windows share one Electron shell, React UI, Python `agentd` daemon, and cross-platform character package format, each with a native OS helper and native GPU renderer (prebuilt in official releases).

- **Desktop Companionship & 3D Presentation**: Borderless transparent overlay (full-body or bust framing) with pats, pinches, gifts, mouse gaze tracking, and idle routines; window occlusion & peeking, climbing/sitting on window tops, edge leaning, automatic step-aside, fullscreen & screen-recording protection, transparent-background Photo Mode, and live quality/AA/lighting/DOF/camera/weather tuning.
- **Characters, Appearances, Motion & MMD**: Self-contained character packages with import, export, and batch management; EFMI appearance mods with live part/color switches; **VMD, BVH, glTF, GLB, VRMA, FBX**, and complete **MMD project** import (body/facial/camera/audio with `[fN]` sync) into a shared dance library; optional text-to-motion generation and video motion capture.
- **Local-First Voice**: Local push-to-talk (Apple Speech on macOS / local SenseVoice on Windows) with barge-in; built-in local **Breeze** synthesis by default, cloning the voice from the character's reference clip (downloads a speech model in Features › Voice on first use, or imports one from a local folder); the built-in local **GPT-SoVITS (`gsv.cpp`)** engine is a choice, synthesizing from package voice models (downloads the shared base model on first use after consent, or imports from a local folder); plus standard GPT-SoVITS, OpenAI TTS, and self-hosted lip-sync TTS services. Never falls back silently to OS speech.
- **Personal Agent with Switchable AI Engines**: 3D watch-face Home and full control panel; bundled **Pi** AI Engine (Anthropic, OpenAI, DeepSeek, Grok/xAI, ChatGPT subscription, compatible/local loopback APIs) plus optional local **Claude Code / Codex / ACP** bridge and per-purpose routing; web search/fetch, user-confirmed memory, reminders, scoped background tasks & schedules, and per-run/daily usage caps.
- **Opt-In Awareness, Collaboration & Privacy**: Optional screen awareness & daily/weekly briefs, on-demand screen/selection reading, Chrome MV3 extension, Claude Code/Codex session tracking & desktop approvals, per-window authorized computer use, and MCP/CLI external access. An exclusion list is the default (password managers, chat and banking apps and sites built in); an allow-list mode is available; incognito windows and secure inputs are never read; secrets live in macOS Keychain / Windows DPAPI.

---

## Modular Plug-ins

All capabilities are declared in [`protocol/plugins/plugins.json`](protocol/plugins/plugins.json). AI chat, voice and dance start on by default; disabled plug-ins run zero polling, zero model calls, and zero background work.

| Plug-in | Default | Settings Group | Purpose |
| --- | :---: | --- | --- |
| **Light AI (Chat & Memory)** | On | AI Engine | Character chat, long-term memory & proactive speech |
| **Voice** | On | Features | Spoken replies & push-to-talk voice input |
| **Screen Awareness** | Off | Features | Local foreground window & activity summaries |
| **Screen Reading** | Off | Features | On-demand screen, selection, or clipboard reading |
| **Agent Sessions** | Off | Features | Local Claude Code / Codex log tracking & desktop approvals |
| **Daily Brief** | Off | Features | Scheduled daily & weekly briefings, with a tally of the character’s day |
| **External AI Engines** | Off | AI Engine | Switch execution to local Claude Code, Codex, or ACP |
| **Tasks & Schedules** | Off | Features | Background tasks & recurring schedules in scoped folders |
| **Computer Use** | Off | Features | Per-window authorized inspection & native UI actions |
| **External Access** | Off | Features | Let other local agents talk to the character via MCP/CLI |
| **Motion Generation** | Off | Features | Synthesize & retarget motions from text prompts |
| **Motion Capture** | Off | Features | Extract body, 3D fingers, face & gaze motion from video |
| **Dance** | On | Features | Drop MMD dance files or play them from Operator › Dance |
| **Cards with the Character** | Off | Features | Play twenty-one with the character from Play › Cards |
| **Live Desktop Collaboration** | Off | Features | Share the screen live to have the Operator explain, guide, or act |

---

## Public Repository, Releases & Optional Components

| Component | This Public Repo (AGPL-3.0) | Official Releases | Notes |
| --- | :---: | :---: | --- |
| Shell, Web UI, `agentd`, OS helpers, protocols & tooling | Full source | Prebuilt components | Core framework is fully open source |
| 3D character renderer (macOS Metal / Windows Vulkan) | Source not included | Prebuilt binaries | Closed source; public builds run text-only |
| Game assets, character packages, personas & voice weights | Not included | Not included | Zero bundled characters; import packages in-app |
| Breeze speech model (~2.5–6.3 GB), voice base model (`gsv.cpp` ~2.6 GB) & Windows ASR model | Not included | On-demand download | Downloaded on first use (the base model and ASR model after consent); local import supported for the Breeze model and base model |
| Optional external services (TTS / Motion / Mocap / Chrome ext) | Full source | Not bundled | Self-host or install separately under **Features** |

---

## Getting Started

- **macOS**: Apple Silicon, macOS 15+; signed & notarized `Agentic Complex.dmg` with Velopack in-app updates.
- **Windows**: Windows 10/11 x64 (Vulkan-capable GPU driver); Velopack `Setup.exe`, portable zip, and in-app updates (**currently unsigned**, so Windows SmartScreen may warn on first run).

**Quick Start**:
1. Download the installer for your OS from [GitHub Releases](https://github.com/Paradox07127/Automated-Agentic-Complex/releases).
2. Complete or skip the first-run setup assistant, then import compatible character packages under **Character › 角色管理 (Manage)**.
3. Configure a model API key or sign-in under **Settings › AI Engine** (bundled Pi works out of the box); enable optional plug-ins as needed.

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

- **Using the App**: [Product guide](docs/product.en.md) · [Release components & installation](docs/components.en.md) · [Importing external motion](docs/guides/motion-import.en.md) · [Deploying the voice service](docs/guides/tts-deploy.en.md) · [Browser extension](docs/guides/browser-extension.en.md)
- **Architecture**: [Repository & runtime architecture](docs/architecture/overview.en.md) · [Electron shell & helper](docs/architecture/shell.en.md) · [agentd daemon](docs/architecture/agentd.en.md) · [Web UI](docs/architecture/web-ui.en.md) · [Tool gateway](docs/architecture/tool-gateway.en.md) · [Characters, motion & mocap](docs/architecture/characters.en.md) · [Speech synthesis service](docs/architecture/voice.en.md)
- **Development**: Prerequisites, component builds, public verification (`python3 -I tools/qa/gate.py --profile public`), and standalone Fake Bridge UI development are in [Development](docs/development.en.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

---

## Credits

This project builds on, integrates, or takes inspiration from the following open-source projects, models, protocols, and research works:

### Agent, Awareness & Desktop Shell

- **[Pi](https://github.com/earendil-works/pi)**: Default bundled AI Engine powering tool loops and multi-provider LLM routing.
- **[Agent Client Protocol (ACP)](https://github.com/agentclientprotocol/agent-client-protocol)** & **[Model Context Protocol (MCP)](https://modelcontextprotocol.io/)**: Open protocols used for external AI Engine bridging and local multi-agent integration.
- **[ActivityWatch](https://github.com/ActivityWatch/activitywatch)**: Reference for attention timeline heartbeat merging, window transitions, and active/AFK interval rules.
- **[Electron](https://github.com/electron/electron)** & **[Velopack](https://github.com/velopack/velopack)**: Cross-platform desktop shell, Windows setup installer, and in-app delta updates for macOS and Windows.
- **[opensky](https://github.com/saadkamal/opensky)**: Reference for reconnecting live desktop collaboration after a lost connection.
- **[N.E.K.O.](https://github.com/Project-N-E-K-O/N.E.K.O)**: Reference for how the character's long-term memories gain and lose strength.
- **[Trafilatura](https://github.com/adbar/trafilatura)**: Main-text extraction for web reading.

### Voice (TTS & Speech Recognition)

- **[GPT-SoVITS](https://github.com/RVC-Boss/GPT-SoVITS)**: Foundation for character voice synthesis and the optional self-hosted lip-sync TTS service (no model weights ship with the repo).
- **[Breeze-TTS-2.cpp](https://github.com/HoppouAI/Breeze-TTS-2.cpp)**: Foundation of the built-in local Breeze voice engine (Metal / Vulkan).
- **[gsv.cpp](https://github.com/KakaruHayate/gsv.cpp)** & **[llama.cpp / ggml](https://github.com/ggml-org/llama.cpp)**: Local built-in GPT-SoVITS inference engine (Metal / Vulkan) and shared base-model runtime.
- **[GPT-SoVITS-mlx](https://github.com/baicai-1145/GPT-SoVITS-mlx)** & **[MLX](https://github.com/ml-explore/mlx)**: Source of the model code and the runtime of the optional Apple silicon voice engine (`voice/mlx/`).
- **[SenseVoice](https://github.com/FunAudioLLM/SenseVoice)** & **[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)**: Local push-to-talk speech recognition on Windows (downloaded on first use after consent) and its ONNX runtime.
- **[Silero VAD](https://github.com/snakers4/silero-vad)**: Speech segmentation for push-to-talk on Windows.
- **[Montreal Forced Aligner (MFA)](https://github.com/MontrealCorpusTools/Montreal-Forced-Aligner)**: Phoneme forced alignment for lip-sync cue generation in the external voice service.

### Motion, 3D Import & Video Mocap

- **[NVIDIA ARDY](https://github.com/nv-tlabs/ardy)** & **[NVIDIA Kimodo](https://github.com/nv-tlabs/kimodo)**: The two backends of the optional SOMA-30 motion generation service (ARDY by default); the root/end-effector constraint format is Kimodo's.
- **[kimodo-qwen3-projection](https://huggingface.co/Qian2501/kimodo-qwen3-projection)**: Community projection weights that let motion generation use a Qwen3 text encoder (downloaded at deployment).
- **[InstantHMR](https://github.com/Naturalpad-studio/InstantHMR)**, **[NVlabs GEM-X](https://github.com/NVlabs/GEM-X)**, **[FAH](https://github.com/noahcao/FAH)** & **[MediaPipe Face Landmarker](https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker)**: Body pose, 3D hand, and facial/iris-gaze tracking backends for optional video motion capture (`mocap/`).
- **[YOLOX](https://github.com/Megvii-BaseDetection/YOLOX)**: Person detection for video motion capture.
- **[ufbx](https://github.com/ufbx/ufbx)**: FBX parser used for external motion import.
- **[VRM Add-on for Blender](https://github.com/saturday06/VRM-Addon-for-Blender)**: Bone name tables and scoring method for importing the user's own models.
- **[stb_image](https://github.com/nothings/stb)** & **[bc7enc](https://github.com/richgel999/bc7enc)**: Reading and compressing the textures of imported models.
- **[LZFSE](https://github.com/lzfse/lzfse)**: Decompression of character motion data.
- **[saba](https://github.com/benikabocha/saba)**, **[three.js](https://github.com/mrdoob/three.js)** & **[babylon-mmd](https://github.com/noname0310/babylon-mmd)**: References for MMD knee IK limits, IK solving, camera interpolation, and camera orientation.
- **[EFMI Tools](https://github.com/SpectrumQT/EFMI-Tools)** & **[EFMI](https://github.com/SpectrumQT/EFMI-Package)**: The mod format that appearance import supports.

### Character Rendering (Used by the Closed-Source Renderer)

- **[volk](https://github.com/zeux/volk)**, **[meshoptimizer](https://github.com/zeux/meshoptimizer)** & **[SPIRV-Cross](https://github.com/KhronosGroup/SPIRV-Cross)**: Vulkan loading, mesh simplification, and shader conversion.

### UI, Typography & Docs

- **[HarmonyOS Sans](https://developer.huawei.com/consumer/cn/design/resource/)** & **[Material Symbols](https://fonts.google.com/icons)**: Control panel typeface (license in [`web/public/licenses/HarmonyOS-Sans-LICENSE.txt`](web/public/licenses/HarmonyOS-Sans-LICENSE.txt)) and icon set (Apache 2.0).
- **[React](https://react.dev/)**, **[TanStack Router & Query](https://tanstack.com/)**, **[Zustand](https://github.com/pmndrs/zustand)** & **[i18next](https://github.com/i18next/i18next)**: Web control panel framework and its three languages.
- **[Starlight](https://github.com/withastro/starlight)**: Documentation website.

See [`NOTICE`](NOTICE) for the complete list of third-party software and licenses.

---

## Unofficial Fan Project Notice & License

- **Unofficial Fan Project Notice**: This project is not affiliated with, endorsed by, or authorized by the developer or publisher of *Arknights: Endfield*. All game titles, characters, and assets belong to their respective owners. Issues or pull requests containing game assets, extraction tools, or copyrighted character packages will be closed and removed.
- **License**: Public source code is licensed under [AGPL-3.0](LICENSE); see [`SECURITY.md`](SECURITY.md) for security reporting.
