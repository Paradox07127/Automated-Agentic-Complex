# Product Guide

[简体中文](product.md) · [Documentation Index](README.en.md) · [Project README](../README.en.md)

**Agentic Complex** is an experimental desktop character companion and modular personal agent app for Apple Silicon macOS and Windows x64. The desktop Operator handles live companionship and spatial interaction, while the main window serves as the control panel. It opens to the 3D watch-face **Home** (`⌘0` / `Ctrl+0`: page keys on the left, tool keys on the right, a center disc showing what the Operator is doing and the most urgent pending item, which you can usually handle on the spot, a character card showing current status and outfit (plus render FPS in developer mode), and the clock, connection status, and reminder banner at the top right).

The top navigation bar switches between **Daily Report** (`⌘1`), **Chat** (`⌘2`), **Memory** (`⌘3`), **Operator** (`⌘4`), **Tasks** (`⌘5`), **Features** (`⌘6`), and **Settings** (`⌘,`) (`Ctrl+0`–`Ctrl+6` and `Ctrl+,` on Windows). Press `⌘K` / `Ctrl+K` for the global **Search** and `Esc` to return Home. Enabling **Developer Mode** adds **Diagnostics** to the top bar. Pending items on the Home disc come from **Tasks & Schedules**, **Agent Sessions**, and **External Agent Access**; with all three off, the disc shows only what the Operator is doing.

> [!CAUTION]
> **Experimental & Early-Stage Notice**
>
> This project is still in early development and intended solely for development and learning. You may encounter rendering glitches, unexpected API/token usage, partially wired controls, or layout issues. We recommend operating and troubleshooting it with an **AI coding assistant**, using **Diagnostics** and logs to inspect runtime state, model routing, and usage caps.

---

## Modular Plug-ins & Settings Layout

Each capability is a plug-in with its own switch, managed on the separate **Features** page (`⌘6` / `Ctrl+6`, with a skill-tree canvas, a list view and import of local custom plug-ins). Only **AI Chat**, **Voice** (on slower machines the first launch mutes her voice; you can still talk to her), **Dance** and **Cards with the Operator** are on by default; everything else starts off. A disabled plug-in does no background polling or model calls, and its feature detail offers only the switch, with its settings listed by name and greyed out until it is on. The keys for switched-off plug-ins on the home page, page tabs and the menu bar console are drawn with a padlock, and a click goes to the switch. Most switches take effect at once; for the others the background service restarts by itself, which takes a few seconds and lets running work finish first.

### 16 Built-in Plug-ins (+ Custom Plug-ins)

- **Enabled by default**:
  - **AI Chat**: conversations with the Operator, memory, and proactive interaction.
  - **Voice**: spoken replies and push-to-talk or tap-to-talk voice input (on slower machines the first launch mutes her voice; voice input stays).
  - **Dance**: drop .vmd or MMD dance files onto the desktop Operator, or import them in Operator › Dance, to dance with music; read on this computer only, no model calls.
  - **Cards with the Operator**: pick Features › Cards from the Quick Wheel to open the table and play twenty-one or Dou Dizhu with the Operator.
- **Opt-in (off by default)**:
  - **Screen Awareness**: local foreground window and activity summaries for proactive companionship and reports.
  - **Read My Screen**: reads the foreground window, selected text, or clipboard only when you press its hotkey, click a button, or hold to talk; it can point at the screen with a box and guide you step by step.
  - **Agent Sessions**: reads local Claude Code and Codex session logs for task tracking, with optional desktop approval.
  - **Daily Report**: writes scheduled daily and weekly reports and tallies the Operator’s day; Screen Awareness is not required.
  - **Tasks & Schedules**: longer tasks and recurring schedules in the background; she reads your files only after you give them to her.
  - **Computer Control**: inspection, reading, screenshots, and UI actions on native windows; it stops when you touch the keyboard or mouse.
  - **External Agent Access**: allows other local agents to talk to the Operator via MCP, CLI or WebSocket.
  - **Motion Generation**: makes Operator animations from a text description, with the downloadable motion component or a service of your own.
  - **Video Motion Capture**: takes body, fingers, face, and gaze from a video onto the Operator, with the downloadable capture component or a service of your own.
  - **Live Desktop Collaboration**: start from Features › Collaborate on the Quick Wheel to ask the Operator to explain, guide, or act live; shared views and text go to the Claude or ChatGPT account signed in on this computer, within its plan; without one, to an OpenAI key, or else to the chat model, billed by usage.
  - **Watch Together**: pick a game or video window, and the Operator watches it with you: subtitles are read and changes told on this computer, and only when there is something new do a few small moments and the subtitles go to the background model. Mostly the face reacts, the best moments get a remark, and you can ask at any time. A model that cannot see images gets the subtitles only. The notes stay in memory. Browser windows are not supported yet.
  - **Game Dailies**: does daily tasks with tools you installed yourself, MaaEnd for Endfield and maa-cli for Arknights, and reports progress and results.
- **Custom plug-ins**: on the Features page, click **New plug-in** to make one from a name and a question, or **Import plug-in** to import a local plug-in package or folder; then call its actions by typing `/` in quick input or from `⌘K`.

### Settings Groups Overview (8 groups; plug-ins live on the Features page)

| Group | What It Controls |
| --- | --- |
| **General** | Light/dark theme, window background and frosted glass, reduce motion, interface scale, interface sounds, display language, reply language, open at login, a desktop shortcut (Windows), and notification delivery (the app uses the system proxy settings) |
| **Operator** | Click action, touch & cheek pinch, greeting on wake or unlock, gaze, mood changes, drag inertia, facing, hair and clothing physics and wind, expressions synced with voice, small face movements, fan-made stickers, sound output device, motion sounds, and card game sounds and music (shared across Operators) |
| **Desktop** | Movement mode & framing (full/upper body), hiding while recording, window interaction, and desktop overlays (status icon, mood bubble, visiting dragons, speech bubble, hover hints, dance player bar, switch animation) (shared across Operators) |
| **Graphics** | Quality presets, FPS and battery limits, anti-aliasing (SSAA / temporal TAA / off), visual effects (outlines, highlights, color grading and more), key and outdoor light, photo filters, ground shadow, camera, and weather (shared across Operators) |
| **AI Engine** | AI engine choice, accounts & API Keys, OpenAI-compatible LLM service, model & the model for background work, whether she asks before acting, question card toggle, web access mode & search backend, Pi per-run cap, and global daily usage caps |
| **Privacy & Data** | Outbound data overview, system permissions, sensitive redaction (the exclusion list and the clearing of observation records are under **Features › Screen Awareness**, with a link here), retention periods and the data folder, and deleting all local data |
| **Shortcuts** | Global shortcut bindings and conflict indicators (with links to **Features** for the voice and Read My Screen shortcuts) and a list of the main-window shortcuts |
| **About** | Version info, the GitHub link, updates and the update channel, downloadable components, error reports, reset to default settings, copy structured diagnostic summary, re-run first-run setup, font licenses, and developer mode toggle |

Only troubleshooting rows are limited to developer mode: Runtime Source, Executable, API URL and Pi Built-in Tools under AI Engine, and Log Folder, Background Service and Launch Parameters under About. Turn developer mode on under **Settings › About › Troubleshooting**.

---

## Personal Agent

| Goal | How It Works |
| --- | --- |
| Chat casually | Use quick input (`⌃⌥Space` / `Ctrl+Alt+Space`), push-to-talk, or open/resume conversations on **Chat** (`⌘2` / `Ctrl+2`). |
| Delegate a task | Enable **Tasks & Schedules** and authorize at least one folder, then tell the Operator in chat your goal, constraints, and expected output; she decides whether to run it in the background. On **Tasks** or **Daily Report**, check progress, answer questions, approve, stop, and read text deliverables; inspect step details under **Chat Turns** in **Diagnostics** (developer mode). |
| Dispatch an agent session | Tell the Operator in chat what Claude Code or Codex should do and she dispatches it; follow the Operator's tasks and agent sessions together on **Tasks**. The form that picks the tool, working directory, and permission mode directly is on **Tasks** in developer mode only. |
| Reminders & schedules | Ask the Operator to set a reminder, which can repeat on chosen days of the week; due reminders pop up as desktop bubbles (appearing marks a one-shot reminder seen/done). Snooze, edit, or cancel via chat, or cancel on the Scheduled tab of **Tasks**. When the Operator should do something herself at a time, tell her in chat too (e.g. "tidy up the weekly report every Friday afternoon"): it is on as soon as she saved it. The same tab shows it and lets you change its time and instructions or pause it. It can run once, on chosen days of the week, or when an agent session ends. |

### AI Engines, Accounts & Model for Background Work

Configure the active AI Engine under **Settings › AI Engine**:

- **Pi** (default, bundled Node SDK runtime): configure providers under **Settings › AI Engine › Account**, supporting **Anthropic API**, **DeepSeek**, **Grok / xAI**, **OpenAI API**, **OpenAI-compatible APIs** (including keyless local loopback servers, also manageable under **Settings › AI Engine**), Pi's offline provider catalog, and **ChatGPT subscriptions**.
- **Local Codex / Claude Code / ACP agents**: executables are auto-detected, or chosen manually in developer mode; accounts reuse each CLI's own login by default; Claude Code and Codex can also sign in inside the app, and Codex can use API credentials. One ChatGPT account works from Pi, Codex in the app or Codex in the terminal: while the chosen one is signed out another is used and named in the note under the engine cards, never a pay-as-you-go API Key.

**Model for Background Work** under **Settings › AI Engine › Model** picks another AI engine and model for background tasks, the proactive judge, screen understanding, memory, journal and reports; chat and computer control within a chat use the main AI engine. Reply language is configured globally by **Reply Language** under **Settings › General › Language** (Follow the Chat / Simplified Chinese / English / Japanese / Per AI Engine Settings).

Persona and performance come from the Operator Pack; history, tasks, memory, tool calls, and authorizations stay in the app across AI Engine switches. See [Character AI Engines](architecture/agentd.en.md#character-ai-engines).

### Web Access

Configure online access under **Settings › AI Engine › Allow the Operator Online**:

- **Off**: no web search or page fetching.
- **Search Only (default)**: enables web search. Uses the active AI Engine's native search when available; otherwise connects to **Brave**, **Tavily**, **Exa**, or self-hosted **SearXNG**.
- **Search and Read**: also allows fetching web pages (each new host needs your approval). With Claude Code or Codex it does the same as Search Only: their own tools open pages anyway.

### Token & Cost Controls

Background observation, daily/weekly reports, proactive speech, background tasks, and Computer Control trigger recurring model requests:

- Set daily cost and token caps under **Settings › AI Engine › Usage Limit**. All model calls count toward them, but reaching one pauses only background work such as tidying memory, speaking up unprompted and writing reports; chat and dispatched tasks go on. When using Pi, **Settings › AI Engine › Run** also offers the per-run cost cap. Models without a published price are counted at a fixed estimate of $3 per million input tokens, $0.30 per million cached tokens and $15 per million output tokens; Pi on a ChatGPT subscription counts as free.
- Click **Service** at the top of Home and open **Remarks & Usage** in **Diagnostics** to see today's cost, model calls and tokens. Developer mode adds the usage by kind and by channel there and, under **Chat Turns**, the context size of each turn.
- Pick a lighter model for background jobs such as the proactive judge and screen understanding with **Model for Background Work** under **Settings › AI Engine › Model**, and turn off unused plug-ins on **Features**.

### Memory

**Memory** (`⌘3` / `Ctrl+3`) holds what she remembers about the user, project notes, and sourced records that you can add, edit, delete, or trace back to their source. What she extracts from chats and activity takes effect at once and names its source.

---

## Companionship & Awareness

- **Screen Awareness** (off by default): once enabled in **Features › Screen Awareness**, records foreground apps, windows, and activity summaries locally per your switches and permissions; stops while Do Not Disturb is on or the Operator is hidden. Local foreground state also drives the desktop Operator's animations. While it is on, each chat turn sends the model your kind of activity and inferred state, today's computer time and breaks, and the names of your 5 most used apps; the name of the app in front, the kinds and shortcut keys of your latest actions, window titles, window text, web pages and typed text are sent only when you turn on the matching setting.
- **Exclusion List**: **Features › Screen Awareness** (with a link from **Settings › Privacy & Data › Masking & Exclusions**) leaves out windows by app name, app ID, domain, or words in the window title. The contents of private browser windows and password inputs are not read, except by live video motion capture and by Live Desktop Collaboration, which blacks out only the entries you added yourself. The browsers that can be read are Chrome and, on Windows, Edge.
- **Daily & weekly reports** (off by default): when **Daily Report** is on, summarizes the chats, background tasks and, when screen awareness is on, screen records of the previous day or completed week at your configured time (to the minute) on the **Daily Report** page.
- **Proactive interaction & Do Not Disturb**: under **Features › AI Chat › Proactive Interaction**, pick **Only When Asked** or one proactive level (Balanced, Frequent) for her to speak up on her own. She welcomes you back and tells you about agent sessions; to talk about what you are doing, she also needs Screen Awareness on. Tell her in chat to stop mentioning rest or water, and she stops. To turn on Do Not Disturb, right-click her and pick **DND** on the Quick Wheel: 30 min, 1 hour, until 7 AM, a custom length, or until you end it. It pauses observation, stops her from speaking up, and shows reminders silently; it persists across backend restarts. Do Not Disturb hours (up to 8 ranges, to the minute) turn it on when a range starts and end it when the range ends. While it is on, that slot reads **End DND**. Per-event notification delivery is configured under **Settings › General › Notifications**.
- **Agent Sessions** (off by default): turning on **Agent Sessions** in **Features** reads local Claude Code and Codex logs to show progress and waiting states; installing one optional sync hook from a terminal enables desktop approval of Claude Code permission prompts (Codex stays in Codex); that one switch covers both reading sessions and desktop approval. Turning it off first asks you to confirm deleting the stored session content. Sessions dispatched by the app surface approval cards and completion notices.
- **On-demand screen reading** (off by default): `⌃⌥S` / `Ctrl+Alt+S` pulls selected text (or clipboard) into quick input; `⌃⌥L` / `Ctrl+Alt+L` has the Operator read the foreground window once and answer (a screenshot can be attached when no text can be read, within a daily quota).

---

## Desktop & Rendering

- **Transparent desktop overlays**: the borderless Operator pairs with floating speech bubbles, card stack, hover icon ring, Quick Wheel, tray console, and status chip for replies, reminders, approvals, and questions. Panels can be dragged to remember custom offsets.
- **Movement & window interaction**: configure full-body vs. upper-body framing under **Settings › Desktop** and click behavior (Operator interaction vs. quick input) under **Settings › Operator**. Supports automatic step-aside when covered (turn off Free Roam under Camera & Spot on the Quick Wheel to pin position), window occlusion & peeking past edges, sitting on top of windows and moving with them, edge leaning, gentle window nudging, and dodging a window that runs into her (see [Desktop window motion](guides/motion-import.en.md#desktop-window-motion)).
- **Fullscreen & recording protection**: stays visible over a fullscreen app but stops walking and starting conversations, and keeps to the edge of the screen for fullscreen video or games. Under **Settings › Desktop**, adjust **Hide While Screen Recording or Sharing**. On macOS the default is **Always**: she hides when recording or sharing starts and comes back when it ends; press `⌃⌥H` to bring her back sooner. On Windows the default is **Only in Collaboration**; with **Always** she stays visible on your own screen and is left out of screenshots, recordings and shares.
- **Click-through & Photo Mode**: `⌃⌥P` / `Ctrl+Alt+P` temporarily lets all clicks pass through the Operator and overlays. Choose **Take Photo** from the Quick Wheel, pick a pose, a filter and a size, and save the Operator as a transparent-background PNG.
- **Live visual tuning**: under **Settings › Graphics**, adjust quality presets, FPS and battery limits, a lower render scale while the GPU is busy, anti-aliasing (SSAA / temporal TAA / off), key light direction, an outdoor light that can follow the time of day, photo filters, ground shadow, camera orbit/zoom/closeup/sway, and weather effects for all Operators. The Operator reloads when required. Outlines, highlights, rim light, shade, self shadows, extra lights, color grading and bloom strength can each be turned off, weakened or strengthened at once, and one button restores the game's look. On a base M1 try Low first, then Light if needed. You can also adjust desktop render scale, model triangles, texture resolution, bloom and Operator particles separately. See [Picture quality, frame rate, visual effects and weather](manual/look/picture.en.md) for how the presets differ.

---

## Operators, Appearance, Motion & Dance

The **Operator** page (`⌘4` / `Ctrl+4`) shows a top head strip for rapid switching, with a right-hand rail and management views:

- **Overview & Operator management**: view profile details, outfit, and pack size; open **Manage Operators** to import, export, multi-select, and batch-uninstall Operator Packs. Exports include the pack's own reference audio and, by default, imported appearances, motions and music, but not reference audio you added yourself; uninstalling keeps memories and state by default unless you opt to delete them.
- **Appearance**: switch built-in outfits, import EFMI appearance mods, and toggle individual parts and colors live.
- **Motions**: browse, preview in live 3D (when the Operator view is connected), and toggle the Operator's own, imported and saved motions and expressions.
  - **Import**: import VMD, BVH, glTF, GLB, VRMA, FBX, and motion ZIP archives (or drag a `.vmd` onto the desktop Operator for the Dance Library, or a `.bvh` / `.vrma` to import it as an Operator motion). See [Importing external motion](guides/motion-import.en.md).
  - **Motion editor**: inspect and edit motion orchestration chains.
- **Generate** (requires the **Motion Generation** plug-in): test text-to-motion synthesis live, favorite what you like and add it to the motion library. See [External motion generation service](architecture/motion-provider.en.md).
- **Voice**: play her fixed lines or any line you type; on the **Voice Style** tab, check voice status and adjust per-Operator loudness compensation.
- **Persona**: read and change her name, identity, personality, relationship with you, way of speaking and catchphrases; each one can go back to the text of the pack.
- **Dance** (shown when the Operator view is available): a dance library shared across all Operators; supports multi-file MMD project import (body, facial/lip-sync, camera VMD, and audio with `[fN]` offset alignment), audio swapping, renaming, deletion, a play queue, favorites and lists of your own, and in-place or centered fullscreen playback.
- **Mocap** (requires the **Video Motion Capture** plug-in): extract body, 3D finger, facial, and gaze motion from video via a local or remote motion capture service.

Renderable packs supply 3D models and motion assets; text-only packs still work for conversations.

---

## Voice

### Push-to-Talk (Voice Input)

- **macOS**: hold right `Option` to speak and release to send (runs locally: with Apple Speech frameworks on macOS 26 or later, with the same SenseVoice model as Windows on macOS 15 to 25). It needs a speech model, downloaded on first use after consent, and the Microphone and Input Monitoring permissions.
- **Windows**: hold right `Ctrl` to speak and release to send (runs locally via SenseVoice + sherpa-onnx; prompts for consent before downloading on first use, not bundled in the installer).
- To talk without holding a key, set one for tap-to-talk in **Features › Voice** (none is set by default): tap to start, and it sends by itself shortly after you stop talking; tap again to send at once. Recognition and reply language follow **Settings › General › Language**. Starting to speak interrupts any active Operator speech; if recording cannot start, the desktop shows why.

### Speech Synthesis (Voice Output)

Replies are spoken by the provider chosen under **Features › Voice**, shared across all Operators and automatically switching to each Operator's voice:

- **Breeze (default)**: clones the Operator's voice from a reference clip on this machine; it speaks Chinese and English, not Japanese, has an emotion strength per Operator, and can let her now and then make inline sounds such as a laugh or a sigh. The first use needs a speech model downloaded in **Features › Voice** (about 3.6 GB for the default; never downloaded by itself; a local `.gguf` file can be imported instead); the default model takes about 3.8 GB of memory (macOS) or 4.7 GB of graphics memory (Windows) while running. Each Operator's reference clip is chosen, or your own uploaded, under **Voice › Voice Style** on the Operator page.
- **Built-in GPT-SoVITS engine (`gsv.cpp`)**: likewise synthesizes locally, with the shared base model prompted by the reference audio inside an Operator Pack. Asks before downloading the ~2.6 GB shared base model on first use, or imports the files offline from a local folder.
- **External / self-hosted TTS services**: connects to standard GPT-SoVITS `/tts` APIs and OpenAI-compatible `/v1/audio/speech` endpoints via direct URL or local command.
- **Own short sounds**: when an Operator Pack has recordings of the Operator, a pat, a nod, a greeting, a gift or a tactical emote is answered at once with one, without waiting for synthesis and also with no model connected; switch it in **Features › Voice**.
- **Volume & downloadable components**: adjust global speech volume and text-only mode in **Features › Voice**, per-Operator loudness compensation in **Operator › Voice › Voice Style**, the voice models and the shared base model in the model section of **Features › Voice**, and the other optional components in **Settings › About › Components**.
- **No silent fallback**: when speech cannot play, replies appear as text only with the exact reason stated under **Features › Voice**—never falling back silently to OS text-to-speech.

---

## Privacy, Computer Control & Permissions

### Privacy & Local Storage

- Text on screen (with window titles and sites), typed text, agent sessions, screenshots, and input counts each have independent switches, plus outbound sensitive-data redaction.
- Settings and local records live in OS support directories (macOS: `~/Library/Application Support/local.agenticcomplex.companion/` and `AgenticComplex/agentd/`; Windows: `%APPDATA%\local.agenticcomplex.companion\` and `%LOCALAPPDATA%\Agentic Complex\`). Manage retention and delete all local data under **Settings › Privacy & Data**; reset to defaults (preserving AI Engine and credentials) under **Settings › About › Troubleshooting**.
- API Keys, OAuth tokens, and service tokens are stored in the OS credential store (macOS Keychain / Windows DPAPI) and never returned in plaintext to the UI.

### Computer Control & External Agent Access

- **Computer Control** (off by default): turning it on is your consent for the Operator to observe controls, read text and act in native app windows, with no prompt per window or per action; screenshots have their own switch, Attach Screenshots; apps on the exclusion list stay off limits. Your own keyboard or mouse input stops the current action, and Stop on the banner ends the whole operation. See [Tool gateway & computer use](architecture/tool-gateway.en.md).
- **External Agent Access** (off by default): lets other local agents and scripts have the Operator speak, move, change outfits and dance via MCP, CLI or WebSocket, or control their motions for a while. The model is used when the Operator passes on a notice in their own words, billed against the currently configured model's quota.

### System Permissions

All permissions are requested on demand and inspectable under **Settings › Privacy & Data › System Permissions** (showing only items applicable to your platform):

| Permission | Purpose | Platform |
| --- | --- | --- |
| Microphone (plus Speech Recognition & Input Monitoring) | Push-to-talk voice input | macOS / Windows (platform-specific items) |
| Accessibility | Window text reading, gentle window nudging, Computer Control | macOS (UI Automation on Windows) |
| Screen Recording | Screen Awareness, Read My Screen, Computer Control, Live Desktop Collaboration, and screenshots | macOS |
| Automation | Running commands in Terminal, browser integration | macOS |
| Notifications | When using native OS notifications | macOS / Windows |

OS permissions bound what the app can access; in-app plug-ins and privacy switches further control what is actually collected and sent.

---

## Keyboard Shortcuts

Everything below except `Esc` can be changed under **Settings › Shortcuts**. The first seven rows work in any app, the others in the main window. The manual lists every key under [Shortcuts](manual/start/hotkeys.en.md):

| macOS | Windows | Action |
| --- | --- | --- |
| Hold right `Option` | Hold right `Ctrl` | Push-to-talk voice input |
| `⌃⌥Space` | `Ctrl+Alt+Space` | Quick Input |
| `⌃⌥H` | `Ctrl+Alt+H` | Show or hide the desktop Operator |
| `⌃⌥L` | `Ctrl+Alt+L` | Trigger Read My Screen (requires the Read My Screen plug-in) |
| `⌃⌥S` | `Ctrl+Alt+S` | Send selected text (or clipboard) into quick input |
| `⌃⌥P` | `Ctrl+Alt+P` | Temporarily toggle click-through on the Operator & overlays |
| `⌃⌥R` | `Ctrl+Alt+R` | Open or close the Quick Wheel |
| `⌘0`–`⌘6` / `⌘,` | `Ctrl+0`–`Ctrl+6` / `Ctrl+,` | Switch main window pages / open Settings |
| `⌘K` / `Q` `E` / `Esc` | `Ctrl+K` / `Q` `E` / `Esc` | Search / switch page tabs / go up a level, or home from the top |
| `⌘N` / `⌘F` / `⌘W` | `Ctrl+N` / `Ctrl+F` / `Ctrl+W` | Assign a task / search this page / close the window |

---

## Runtime & Diagnostics (Early-Stage Troubleshooting)

When diagnosing rendering issues, unwired controls, AI Engine errors, or unexpected token usage (ideally alongside an AI coding assistant):

- **Developer Mode**: enable under **Settings › About › Troubleshooting** to unlock the internal numbers, Chat Turns and Logs of **Diagnostics**, and advanced options such as Runtime Source. You can also re-run **First-Time Setup** from the same section.
- **Diagnostics**: whether each part works, recent errors, and today's cost, model calls and tokens, with copy and restart; in developer mode also the CPU and memory of each service's process, model usage by kind and by channel, the chat turns and failures of the last hour, why she isn't starting conversations, the original text of each error, and the detailed Chat Turns and Logs.
- **Standard troubleshooting tools** (no developer mode required): **Copy Diagnostics** (version, platform, process states, and error-code counts only—no raw logs, chat text, or memories) under **Settings › About › Troubleshooting**. The Log Folder row that opens the logs directory shows only in developer mode.

See [Components and installation](components.en.md) and [Repository and runtime architecture](architecture/overview.en.md) for bundle layout, upgrades, and degraded behavior.
