# Product Guide

[简体中文](product.md) · [Documentation Index](README.en.md) · [Project README](../README.en.md)

**Agentic Complex** is an experimental desktop character companion and modular personal agent app for Apple Silicon macOS and Windows x64. The desktop character handles live companionship and spatial interaction, while the main window serves as the control panel. It opens to the 3D watch-face **Home** (`主页`, `⌘0` / `Ctrl+0`: page keys on the left, tool keys on the right, a center disc switching between Pending and Running, today's task progress below, a character card showing current status, outfit, and render FPS, and the clock, connection status, and reminder banner at the top right).

The top navigation bar switches between **Briefing** (`每日简报`, `⌘1`), **Chat** (`对话`, `⌘2`), **Memory** (`记忆`, `⌘3`), **Character** (`角色`, `⌘4`), **Tasks** (`任务`, `⌘5`), **Features** (`功能`, `⌘6`), and **Settings** (`设置`, `⌘,`) (`Ctrl+0`–`Ctrl+6` and `Ctrl+,` on Windows). Press `⌘K` / `Ctrl+K` for the global **Search** (`搜索`) and `Esc` to return Home. Enabling **Developer mode** adds **Diagnostics** (`诊断`) to the top bar and **Pipeline** (`管线`) to Memory. The Home disc's Pending/Running views and today's task progress require the **Daily Brief** plug-in to be enabled.

> [!CAUTION]
> **Experimental & Early-Stage Notice**
>
> This project is still in early development and intended solely for development and learning. You may encounter rendering glitches, unexpected API/token usage, partially wired controls, or layout issues. We recommend operating and troubleshooting it with an **AI coding assistant**, using **Diagnostics** and logs to inspect runtime state, model routing, and usage caps.

---

## Modular Plug-ins & Settings Layout

Each capability is a plug-in with its own switch, managed on the separate **Features** page (`⌘6` / `Ctrl+6`, with a skill-tree canvas, a list view and import of local custom plug-ins). Only **AI Chat**, **Voice** (turned off at first launch on slower machines; you can turn it on any time) and **Dance** are on by default; everything else starts off. A disabled plug-in does no background polling or model calls, keeps only its switch in the feature detail, and its settings stay greyed out until it is on; their keys on the home page, page tabs and the menu bar console are drawn with a padlock, and a click goes to the switch. After you change a plug-in switch, the background service restarts by itself and applies it.

### 15 Built-in Plug-ins (+ Custom Plug-ins)

- **Enabled by default**:
  - **AI Chat** (`Features`): character conversations, memory, and proactive interaction.
  - **Voice** (`Features`): spoken replies and push-to-talk or tap-to-talk voice input (turned off at first launch on slower machines).
  - **Dance** (`Features`): drop .vmd or MMD dance files onto the desktop Operator, or import them in Operator › Dance, to dance with music; read on this computer only, no model calls.
- **Opt-in (off by default)**:
  - **Screen Awareness** (`Features`): local foreground window and activity summaries for proactive companionship and briefings.
  - **Screen Reading** (`Features`): reads the foreground window, selected text, or clipboard only when you press its hotkey, click a button, or hold to talk; it can point at the screen with a box and guide you step by step.
  - **Agent Sessions** (`Features`): reads local Claude Code and Codex session logs for task tracking, with optional desktop approval.
  - **Daily Brief** (`Features`): generates scheduled daily and weekly briefings and tallies the character’s day; screen awareness is not required.
  - **External AI Engines** (`Settings › AI Engine`): routes conversations and tasks through locally installed Claude Code, Codex, or ACP agents.
  - **Tasks & Schedules** (`Features`): longer tasks and recurring schedules in the background; she reads your files only after you give them to her.
  - **Computer Use** (`Features`): inspection, reading, screenshots, and UI actions on native windows; it stops when you touch the keyboard or mouse.
  - **External Access** (`Features`): allows other local agents to talk to the character via MCP or CLI.
  - **Motion Generation** (`Features`): calls an external motion generation service to synthesize character animations from text prompts.
  - **Motion Capture** (`Features`): calls an external video mocap service to extract body, 3D fingers, face, and gaze onto the character.
  - **Cards with the Character** (`Features`): pick Play › Cards from the right-click wheel to open the table and play twenty-one with the character.
  - **Live Desktop Collaboration** (`Features`): start from Play › Collaborate on the right-click wheel to ask the Operator to explain, guide, or act live; shared views and text go to OpenAI, billed by usage.
- **Custom plug-ins**: on the Features page, click **Import plug-in…** to import a local plug-in package or folder; then call its actions by typing `/` in quick input or from `⌘K`.

### Settings Groups Overview (7 groups; plug-ins live on the Features page)

| Group | What It Controls |
| --- | --- |
| **General** | Light/dark theme, reduce motion, UI zoom, reply language, desktop display (hide while recording, switch banner), launch at login, and notification delivery (the app uses the system proxy settings) |
| **Character & Desktop** | Character movement & framing (full/bust, click action), window interaction, touch & gaze, expression/physics toggles, and desktop overlays (shared across characters) |
| **Graphics** | Quality presets, FPS and battery limits, anti-aliasing (SSAA / temporal TAA / SMAA / off), key light & outline, ground shadow, camera, and weather (shared across characters) |
| **Features** | Voice (plug-in toggle, Operator Voice Output, global speech volume, TTS status), proactive interaction (Only When Asked or one proactive level) and quiet hours, screen awareness / screen reading / agent sessions / daily brief, and computer use / tasks / external access / motion generation / video mocap plug-ins |
| **AI Engine** | Light AI & External AI Engines plug-ins, accounts & API keys, OpenAI-compatible LLM service, model & per-purpose routing (developer mode), question card toggle, web access mode & search backend, Pi per-run cap, and global daily usage caps |
| **Privacy & Data** | Outbound data overview, system permissions, sensitive redaction, allow/exclude lists, retention periods and the data folder, and local data cleanup and reset to defaults |
| **Shortcuts** | Global shortcut bindings and conflict indicators |
| **About** | Version info and updates, downloadable components, copy structured diagnostic summary, re-run first-run setup, font licenses, and developer mode toggle |

Only troubleshooting rows show in developer mode alone: the AI Engine troubleshooting rows (run source, executable, provider, API address, unpriced model rates) under AI Engine, the test notification card under General, and Log Folder, the background service and the developer parameters under About. Turn developer mode on under **Settings › About › Troubleshooting**.

---

## Personal Agent

| Goal | How It Works |
| --- | --- |
| Chat casually | Use quick input (`⌃⌥Space` / `Ctrl+Alt+Space`), push-to-talk, or open/resume conversations on **Chat** (`对话`, `⌘2` / `Ctrl+2`). |
| Delegate a task | Enable **Tasks & Schedules** and authorize at least one folder, then tell the character in chat your goal, constraints, and expected output; she decides whether to run it in the background. On **Tasks** or **Briefing**, check progress, answer questions, approve, stop, and read text deliverables; inspect step details under **Diagnostics** (developer mode). |
| Dispatch an agent session | Tell the character in chat what Claude Code or Codex should do and she dispatches it; follow role tasks and agent sessions together on **Tasks**. The form that picks the tool, working directory, and permission mode directly is on **Tasks** in developer mode only. |
| Reminders & schedules | Ask the character to set a reminder; due reminders pop up as desktop bubbles (appearing marks a one-shot reminder seen/done). Snooze, edit, or cancel via chat or **Briefing**. For recurring or session-triggered work, tell the character in chat (e.g. "tidy up the weekly report every Friday afternoon") and she proposes a schedule; enable it, or change its time and instructions, on **Tasks**. |

### AI Engines, Accounts & Per-Purpose Routing

Configure the active AI Engine under **Settings › AI Engine**:

- **Pi** (default, bundled Node SDK runtime): configure providers under **Settings › AI Engine › 账号**, supporting **Anthropic API**, **DeepSeek**, **Grok / xAI**, **OpenAI API**, **OpenAI-compatible APIs** (including keyless local loopback servers, also manageable under **Settings › AI Engine**), Pi's offline provider catalog, and **ChatGPT subscriptions**.
- **Local Codex / Claude Code / ACP agents** (requires **External AI Engines**): executables are auto-detected, or chosen manually in developer mode; accounts reuse each CLI's own login by default; Claude Code and Codex can also sign in inside the app, and Codex can use API credentials. Turning **External AI Engines** on or off for the first time needs a restart of the background service.

With **Developer mode** enabled, **Settings › AI Engine › 模型** unlocks per-purpose routing to assign distinct AI Engines, models, and reasoning efforts for **chat**, **background tasks**, **proactive judge**, **screen understanding**, **memory & journal**, and **computer control** (any engine other than Pi needs **External AI Engines**). Reply language is configured globally under **Settings › General › Language** (follow conversation / Simplified Chinese / English / Japanese / AI Engine default).

Persona and performance come from the character package; history, tasks, memory, tool calls, and authorizations stay in the app across AI Engine switches. See [Character AI Engines](architecture/agentd.en.md#character-ai-engines).

### Web Access

Configure online access under **Settings › AI Engine › Allow the Operator Online**:

- **Off**: no web search or page fetching.
- **Search only (default)**: enables web search. Uses the active AI Engine's native search when available; otherwise connects to **Brave**, **Tavily**, **Exa**, or self-hosted **SearXNG**.
- **Search & fetch**: also allows fetching web pages (each new host requires per-call approval).

### Token & Cost Controls

Background observation, daily/weekly briefings, proactive speech, background tasks, and computer use trigger recurring model requests:

- Set daily cost and token caps for all model calls under **Settings › AI Engine › 用量上限**; when using Pi, **Settings › AI Engine › 运行** also offers the per-run cost cap. Models without a published price count at an estimated one.
- Review today's call counts, verifiable estimated costs, and turn context sizes in **Diagnostics** (developer mode).
- Route lighter jobs (proactive judge, screen understanding) to smaller models or lower reasoning effort, and turn off unused plug-ins.

### Memory

**Memory** (`记忆`, `⌘3` / `Ctrl+3`) holds user-confirmed facts, project notes, and sourced records that you can add, confirm, edit, delete, or trace back to their source. Facts extracted automatically from activity enter as candidates until you confirm them.

---

## Companionship & Awareness

- **Screen awareness** (off by default): once enabled in **Features › Screen Awareness**, records foreground apps, windows, and activity summaries locally per your switches and permissions; can be paused for 1 hour at any time. Local foreground state also drives desktop character animations. While it is on, each chat turn sends the model your kind of activity, today's computer time and the names of your 5 most used apps; window text, web pages and typed text are sent only when turned on separately.
- **Filter modes**: **Settings › Privacy & Data › 遮蔽与排除** supports **exclude mode** (default: by app name, app ID, domain, or window-title regex) and **allow-list mode** (reads only the listed apps and websites; the exclusions still apply). The contents of private browser windows and password inputs are not read, except by live video motion capture.
- **Daily & weekly briefs** (off by default): when **Daily Brief** is on, summarizes the chats, background tasks and, when screen awareness is on, screen records of the previous day or completed week at your configured time (to the minute) on the **Briefing** page.
- **Proactive interaction & Do Not Disturb**: under **Features › AI Chat › 主动交互**, pick **Only When Asked** or one proactive level (Balanced, Frequent) for her to speak up on her own; with a level picked, set minute-precision quiet-hour ranges. Built-in break/water reminders can be muted per category from the bubble menu. To turn on Do Not Disturb, click her on the desktop and pick **DND** on her wheel: 30 min, 1 hour, until 7 AM or a custom length pauses observation and shows reminders silently, persisting across backend restarts until the end time; **In a Meeting** keeps reminders active for screen sharing until you end it; **Pause Observing** pauses observation only, for an hour. While it is on, that slot reads **End DND**. Per-event notification delivery is configured under **Settings › General › Notifications**.
- **Agent sessions** (off by default): turning on **Agent Sessions** in **Features** reads local Claude Code and Codex logs to show progress and waiting states; installing one optional sync hook from a terminal enables desktop approval of Claude Code permission prompts (Codex stays in Codex); that one switch covers both reading sessions and desktop approval. Turning it off first asks you to confirm deleting the stored session content. Sessions dispatched by the app surface approval cards and completion notices.
- **On-demand screen reading** (off by default): `⌃⌥S` / `Ctrl+Alt+S` pulls selected text (or clipboard) into quick input; `⌃⌥L` / `Ctrl+Alt+L` reads the current screen (screenshot attachments obey a daily quota).
- **Browser extension**: optional Chrome MV3 extension reporting regular tab status; page text and selection require a separate opt-in toggle. See [Browser extension guide](guides/browser-extension.en.md).

---

## Desktop & Rendering

- **Transparent desktop overlays**: the borderless character pairs with floating speech bubbles, card stack, hover icon ring, radial command menu, tray console, and status chip for replies, reminders, approvals, and questions. Panels can be dragged to remember custom offsets.
- **Movement & window interaction**: configure full-body vs. half-body framing and click behavior (character interaction vs. quick input) under **Settings › Character & Desktop**. Supports automatic step-aside when covered (turn off Free Roam under Spot & Size in the quick wheel to pin position), window occlusion & peeking past edges, sitting on top of windows and moving with them, edge leaning, and optional gentle window nudging (see [Desktop window motion](guides/motion-import.en.md#desktop-window-motion)).
- **Fullscreen & recording protection**: stays visible over a fullscreen app but stops walking and starting conversations, and keeps to the edge of the screen for fullscreen video or games. Under **Settings › General › Desktop Display**, toggle **屏幕录制或共享时隐藏** (Hide While Screen Recording or Sharing) (macOS hides once when recording/sharing starts—press `⌃⌥H` to restore; Windows enables capture protection for the Operator view so the character stays visible to you while hidden from captures/shares).
- **Click-through & Photo Mode**: `⌃⌥P` / `Ctrl+Alt+P` temporarily lets all clicks pass through the character and overlays. Choose **Photo** from the character's radial wheel to adjust aperture and focus and capture transparent-background PNGs.
- **Live visual tuning**: under **Settings › Graphics**, adjust quality presets, FPS and battery limits, anti-aliasing (SSAA / temporal TAA / SMAA / off), key light direction & outline, ground shadow, camera orbit/zoom/closeup/sway, and weather effects for all characters. The character reloads when required. On a base M1 try Low first, then Light if needed. Light uses 50% desktop scale, targets half the triangles on eligible surfaces and limits mipmapped textures to 512 where available. Low uses 85% scale, a 75% triangle target, 1024 textures and SMAA. Both disable ground shadows, bloom and character particles. Medium uses 85% scale, full geometry, 1024 textures, TAA and contact shadows. High restores full scale and textures with cast shadows. Very High uses 2× SSAA. You can tune these options, self-shadow and extra lights separately. Presets reset sharpening and keep FPS, weather and texture filtering unchanged.

---

## Characters, Appearance, Motion & Dance

The **Character** page (`角色`, `⌘4` / `Ctrl+4`) shows a top head strip for rapid switching, with a right-hand rail and management views:

- **Overview & Character Management**: view profile details, outfit, and package size; open **角色管理 (Manage)** to import, export, multi-select, and batch-uninstall character packages. Exports exclude locally imported appearances and voice overrides; uninstalling keeps memories and state by default unless you opt to delete them.
- **Appearance (`外观`)**: switch built-in outfits, import EFMI appearance mods, and toggle individual parts and colors live.
- **Motion (`动作`)**: browse, preview in live 3D (when the Operator view is connected), and toggle character motions and expressions.
  - **Import**: import VMD, BVH, glTF, GLB, VRMA, FBX, and motion ZIP archives (or drag a `.vmd` onto the desktop character for the Dance library, or a `.bvh` / `.vrma` to import it as a character motion). See [Importing external motion](guides/motion-import.en.md).
  - **Generate** (requires **Motion Generation** plug-in): test text-to-motion synthesis live.
  - **Chain**: inspect and edit motion orchestration chains.
- **Voice (`语音`)**: play her fixed lines or any line you type; on the **Voice Style** (`声线`) tab, check voice binding status, import or replace standalone voice packs, and adjust per-character loudness compensation.
- **Dance (`舞蹈`)** (shown when the Operator view is available):
  - **Dance Library (`舞蹈库`)**: shared across all characters; supports multi-file MMD project import (body, facial/lip-sync, camera VMD, and audio with `[fN]` offset alignment), audio swapping, renaming, deletion, per-character setlists, and in-place or centered fullscreen playback.
  - **Video Motion Capture (`视频动捕`)** (requires **Motion Capture** plug-in): extract body, 3D finger, facial, and gaze motion from video via a local or remote mocap service.

Renderable packages supply 3D models and motion assets; text-only packages still work for conversations.

---

## Voice

### Push-to-Talk (Voice Input)

- **macOS**: hold right `Option` to speak and release to send (runs locally via Apple Speech frameworks). It needs macOS 26 or later, the system speech model downloaded on first use, and the Microphone, Speech Recognition and Input Monitoring permissions.
- **Windows**: hold right `Ctrl` to speak and release to send (runs locally via SenseVoice + sherpa-onnx; prompts for consent before downloading on first use, not bundled in the installer).
- To talk without holding a key, set one for tap-to-talk in **Features › Voice** (none is set by default): tap to start, tap again to send. Recognition and reply language follow **Settings › General › Language**. Starting to speak interrupts any active character speech; if recording cannot start, the desktop shows why.

### Speech Synthesis (Voice Output)

Replies are spoken by the provider chosen under **Features › Voice**, shared across all characters and automatically switching to each character's voice:

- **Breeze (default)**: clones the character's voice from a reference clip on this machine; it speaks Chinese and English, not Japanese, has an emotion strength per character, and can let her now and then make inline sounds such as a laugh or a sigh. The first use needs a speech model downloaded in **Features › Voice** (about 3.6 GB for the default; never downloaded by itself; a local `.gguf` file can be imported instead); the default model takes about 3.8 GB of memory (macOS) or 4.7 GB of graphics memory (Windows) while running. Each character's reference clip is chosen, or your own uploaded, in the voice tab of the character page.
- **Built-in GPT-SoVITS engine (`gsv.cpp`)**: likewise synthesizes locally, with the shared base model prompted by the reference audio inside a character package (`v5turbo` fast / `v5dev` detailed modes). Asks before downloading the ~2.6 GB shared base model on first use, or imports the files offline from a local folder.
- **External / self-hosted TTS services**: connects to standard GPT-SoVITS `/tts` APIs, OpenAI-compatible `/v1/audio/speech` endpoints, or the self-hosted NVIDIA GPU lip-sync TTS service ([Deploying the voice service](guides/tts-deploy.en.md)) via direct URL, SSH tunnel (with optional on-demand start script), or local command.
- **Volume & downloadable components**: adjust global speech volume and text-only mode in **Features › Voice**, per-character loudness compensation in **Character › Voice › Voice Style**, the voice models and the shared base model in the model section of **Features › Voice**, and the other optional components in **Settings › About › 组件**.
- **No silent fallback**: when speech cannot play, replies appear as text only with the exact reason stated under **Features › Voice**—never falling back silently to OS text-to-speech.

---

## Privacy, Computer Use & Permissions

### Privacy & Local Storage

- Window text, page text, typed text, agent sessions, screenshots, input counts, and microphone-using apps each have independent switches, plus outbound sensitive-data redaction.
- Settings and local records live in OS support directories (macOS: `~/Library/Application Support/local.agenticcomplex.companion/` and `AgenticComplex/agentd/`; Windows: `%APPDATA%\local.agenticcomplex.companion\` and `%LOCALAPPDATA%\Agentic Complex\`). Manage retention, cleanup, and reset-to-defaults (preserving AI Engine and credentials) under **Settings › Privacy & Data**.
- API keys, OAuth tokens, and service tokens are stored in the OS credential store (macOS Keychain / Windows DPAPI) and never returned in plaintext to the UI.

### Computer Use & External Access

- **Computer use** (off by default): turning it on is your consent for the character to observe controls, read text and act in native app windows, with no prompt per window or per action; screenshots have their own switch, Attach Screenshots; apps on the exclusion list stay off limits. Your own keyboard or mouse input stops the current action, and Stop on the banner ends the whole operation. See [Tool gateway & computer use](architecture/tool-gateway.en.md).
- **External access** (off by default): lets other local agents talk to the character via MCP or CLI using the active model configuration.

### System Permissions

All permissions are requested on demand and inspectable under **Settings › Privacy & Data › 系统权限** (showing only items applicable to your platform):

| Permission | Purpose | Platform |
| --- | --- | --- |
| Microphone (plus Speech Recognition & Input Monitoring) | Push-to-talk voice input | macOS / Windows (platform-specific items) |
| Accessibility | Window text reading, gentle window nudging, computer use | macOS (UI Automation on Windows) |
| Screen Recording | Screen awareness, screen reading, and screenshots | macOS |
| Automation | Running commands in Terminal, browser integration | macOS |
| Notifications | When using native OS notifications | macOS / Windows |

OS permissions bound what the app can access; in-app plug-ins and privacy switches further control what is actually collected and sent.

---

## Keyboard Shortcuts

All global shortcuts can be customized under **Settings › Shortcuts**:

| macOS | Windows | Action |
| --- | --- | --- |
| Hold right `Option` | Hold right `Ctrl` | Push-to-talk voice input |
| `⌃⌥Space` | `Ctrl+Alt+Space` | Quick input |
| `⌃⌥H` | `Ctrl+Alt+H` | Show or hide desktop character |
| `⌃⌥L` | `Ctrl+Alt+L` | Trigger screen reading (requires Screen Reading plug-in) |
| `⌃⌥S` | `Ctrl+Alt+S` | Send selected text (or clipboard) into quick input |
| `⌃⌥P` | `Ctrl+Alt+P` | Temporarily toggle click-through on character & overlays |
| `⌃⌥R` | `Ctrl+Alt+R` | Open or close the character radial menu |
| `⌘0`–`⌘6` / `⌘,` | `Ctrl+0`–`Ctrl+6` / `Ctrl+,` | Switch main window pages / open Settings |
| `⌘K` / `Q` `E` / `Esc` | `Ctrl+K` / `Q` `E` / `Esc` | Search / switch page tabs / return Home |

---

## Runtime & Diagnostics (Early-Stage Troubleshooting)

When diagnosing rendering issues, unwired controls, AI Engine errors, or unexpected token usage (ideally alongside an AI coding assistant):

- **Developer mode**: enable under **Settings › About › Troubleshooting** to unlock the internal numbers, turns and logs of **Diagnostics** (`诊断`), and per-purpose AI Engine routing. You can also re-run **First-run setup** from the same section.
- **Diagnostics (`诊断`)**: which parts run, recent errors and today's cost, with copy and restart; in developer mode also subprocess health, connections, today's model call counts and estimated cost, recent turns, failures, and detailed turn/log views.
- **Standard troubleshooting tools** (no developer mode required): **Copy diagnostic summary** (version, platform, process states, and error-code counts only—no raw logs, chat text, or memories) under **Settings › About › Troubleshooting**. The Log Folder row that opens the logs directory shows only in developer mode.

See [Components and installation](components.en.md) and [Repository and runtime architecture](architecture/overview.en.md) for bundle layout, upgrades, and degraded behavior.
