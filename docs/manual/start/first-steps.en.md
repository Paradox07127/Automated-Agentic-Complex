---
id: first-steps
group: start
title: Getting Started
order: 1
target: {"page":"settings","group":"about","item":"onb"}
related: import-pack, ai-chat, voice, hotkeys, menu-icon
---

From opening the app to her first answer takes about 5 minutes, plus the time to download the voice model.

## Before you start

- **An Operator Pack**: a file ending in `.acchar`. The installer comes without Operators.
- **A model that can answer**: a ChatGPT account, an API Key from a model provider, or Ollama, Claude Code or Codex already on your computer. Any one of them is enough.
- If the app is not installed yet, see [Install, update and uninstall](install.en.md) first.

## Follow the setup wizard

The first time you open the app, **First-Time Setup** appears. It has 4 steps. What you choose is saved at once; skip a step you are unsure about with **Next**.

1. **Choose an Operator**: click **Import Operator** and pick your `.acchar` Operator Pack. Once it is installed, she appears on your desktop by herself. With one pack in, you can import your own models here too (`.vrm`, `.pmx`, `.glb`, `.gltf`, `.fbx`). **Graphics quality** below starts at High; lower it if things stutter.
2. **Set Up the AI Engine**: choose the engine first. To use Claude Code or Codex on your computer, just pick it; if it says **Not signed in**, sign in on this step. To connect a model yourself, stay with the default, **Pi (Built-in)**: choose a **Model Provider**, enter the API Key and click **Save**, or sign in to ChatGPT; then choose a **Model**. For Ollama or LM Studio on your computer, download a model in it and keep it running, stay with **Pi (Built-in)**, choose **Compatible API** as the Model Provider, enter its address (`http://127.0.0.1:11434/v1` for Ollama, `http://127.0.0.1:1234/v1` for LM Studio) and click **Save**; no key is needed. The app tests the connection once; when you see "The model is connected and ready to chat", you are done.
3. **Set Up Voice & Hold to Talk**: under **Voice Base Model**, click **Download** (about 3.6 GB); a sample plays when it is done. On a Mac, also allow Microphone and Input Monitoring. If you only want text, skip this whole step.
4. **Finish**: lists the results of the first three steps, with a link back to any step that is not set up yet. Click **Finish**.

![Step 2 of the wizard, Set Up the AI Engine: choose an AI Engine, a Model Provider, enter the API Key, then choose a Model](../../images/first-setup-chat.webp)

> [!NOTE]
> Closing the wizard window does not finish it; it appears again at the next start. If you do not want to see it again, click **Skip Setup**.

## Say your first words

1. Press {key:hk_quick}, or rest the mouse on her and click **Say something to the Operator** when it appears.
2. Type a sentence and press Enter.

When her answer appears in the bubble next to her, everything is connected. Next, hold {key:hk_ptt} and speak to her; see [Voice](../talk/voice.en.md).

## Finding her day to day

| What you want | How |
| --- | --- |
| Interact with her | Left-click her; drag her to move her |
| Dance, card games, Do Not Disturb, photos | Right-click her to open the [Quick Wheel](../her/wheel.en.md) |
| Open the main window | Left-click the app's icon in the menu bar (on Windows, at the bottom right of the taskbar), then click **Open App**. For what is inside, see [The main window](main-window.en.md) |
| Find any feature or setting | Press {key:hk_cmdk} in the main window |
| Hide her and call her back | Press {key:hk_hide} |

Closing the main window does not quit the app; she stays on your desktop. The app has no Dock icon; its icon is in the menu bar (on Windows, in the system tray at the bottom right of the taskbar). See [Menu bar & tray icon](../basics/menu-icon.en.md).

## What is on by default

Only AI Chat, Voice and Dance are on by default. Looking at your screen, doing tasks and the like are on the [Features](app:features) page and run only after you turn them on.

- A feature that is off does not run in the background and costs no model fees.
- Chats and memories are stored on your computer. What you say is sent to the model you chose, so that she can answer.
- She does not read what is in password fields.
- When you ask her to turn a feature on or off, or to change whether she speaks up on her own, Do Not Disturb, its hours, or the reply language, she changes it at once and tells you, with an **Undo** button under her reply. She can neither see nor change keys and passwords: enter those in Settings yourself.

## Common questions

**She is not on the desktop**: the desktop stays empty until you import an Operator. If you have imported one and still do not see her, see [The Operator does not show](../trouble/avatar-missing.en.md).

**She does not answer**: see [The model cannot connect](../trouble/model-offline.en.md).

**I want to run the wizard again**: open [Settings › About](app:settings/about/onb) and click **Start** next to **Run First-Time Setup Again**. Your Operators, chats and memories stay.

**I do not know how to do something**: just ask her, for example "turn on Read My Screen for me", "how do I connect a local Ollama" or "why was there no sound just now". She checks the manual and the app's current state, then gives you buttons you can click.

## Next

- [AI Chat](../talk/ai-chat.en.md): change the model, manage topics and when she starts a conversation.
- [Shortcuts](hotkeys.en.md): every key, and how to change them.
- [Features and system permissions](permissions.en.md): which system permissions each feature needs.
