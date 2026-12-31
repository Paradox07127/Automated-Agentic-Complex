---
id: first-steps
group: start
title: Getting Started
order: 1
target: {"page":"settings","group":"about","item":"onb"}
related: import-pack, ai-chat, voice, hotkeys, menu-icon
---

Import an Operator Pack or your own model to see her on your desktop. Connect a model to chat by text. You can set up voice later.

## Before you start

- The installer comes without Operators. Have an **Operator Pack** ending in `.acchar` ready, or a **humanoid model** (`.vrm`, `.pmx`, `.glb`, `.gltf`, `.fbx`).
- For chat, you can use a ChatGPT account, an API Key from a model provider, or Ollama, LM Studio, Claude Code or Codex on your computer. You only need one.
- If the app is not installed yet, see [Install, update and uninstall](install.en.md) first.

## Follow the setup wizard

The first time you open the app, **First-Time Setup** appears. Click **Next** to skip a step, or click a step at the top to go back. The wizard saves your choices as you go. After entering an API Key or a local service address, click **Save** beside it.

### 1. Choose an Operator

Click **Import Operator**, choose the `.acchar` file or the model, review the details and confirm the import. She appears on your desktop once she is installed. Lower **Graphics quality** if movement stutters. For the choices with your own model, see [Use your own model](../character/import-pack.en.md).

### 2. Set Up the AI Engine

Turn on **AI Chat** and choose the option that matches what you already have.

- If you have **Claude Code or Codex** on your computer, select it in the engine list. If it says **Not signed in**, follow the sign-in instructions.
- For **ChatGPT or an API Key**, choose **Pi (Built-in)**. Under **Model Provider**, choose ChatGPT and sign in, or select the provider that issued your API Key, enter it and click **Save**.
- For **Ollama or LM Studio**, download a model in that app and start its local server. Choose **Pi (Built-in)** and set **Model Provider** to **Compatible API**. Enter the address, click **Save** and wait for the background service to restart. The default local addresses usually need no key. Use `http://127.0.0.1:11434/v1` for Ollama or `http://127.0.0.1:1234/v1` for LM Studio.

Choose an available **Model**. If the list fails to load, enter the model ID by hand. Once you finish configuring the connection, the wizard tests it automatically. This may use a little of your account quota. If you see **Not tested yet**, click **Test**. If the account settings are read-only, wait for the background service to start and click **Reconnect**.

![Step 2 of the wizard, Set Up the AI Engine: choose an AI Engine, a Model Provider, enter the API Key, then choose a Model](../../images/first-setup-chat.webp)

### 3. Set Up Voice & Hold to Talk

- **To hear her replies**, select **Speak Aloud**. For the built-in Breeze engine, click **Download** next to **Voice model** (about 3.6 GB by default). If your Operator has a voice, the wizard tests speech synthesis after the download and shows the result in that row. To hear a sample, open [Operator › Voice](app:character/voice), type a **Preview Line** and click **Preview**.
- **To speak to her**, allow microphone access. On a Mac, holding Right Option on its own also needs **Input Monitoring**. To use a key combination instead, click **Change** next to **Hold to Talk** and press the new shortcut.
- **For text chat**, choose **Text Only**. You can skip the voice download and microphone access.

### 4. Finish

Review the results. To change anything, click the button in that row or the step at the top. Click **Finish** to close the wizard.

> [!NOTE]
> If you close the wizard window, it appears again the next time you start the app. To dismiss it for good, click **Skip Setup**.

## Say your first words

1. Press {key:hk_quick}, or rest the mouse on her and click **Say something to the Operator** when it appears.
2. Type a sentence and press Enter.

When her answer appears in the bubble next to her, chat is connected. After setting up **Hold to Talk**, hold {key:hk_ptt} to speak to her. See [Voice](../talk/voice.en.md).

## Finding her day to day

| What you want | How |
| --- | --- |
| Interact with her | Left-click her; drag her to move her |
| Dance, card games, switching Operators, Do Not Disturb, photos | Right-click her to open the [Quick Wheel](../her/wheel.en.md) |
| Open the main window | Left-click the app's icon in the menu bar (on Windows, at the bottom right of the taskbar), then click **Open App**. For what is inside, see [The main window](main-window.en.md) |
| Find any feature or setting | Press {key:hk_cmdk} in the main window |
| Hide her and call her back | Press {key:hk_hide} |

Closing the main window does not quit the app; she stays on your desktop. The app has no Dock icon; its icon is in the menu bar (on Windows, in the system tray at the bottom right of the taskbar). See [Menu bar & tray icon](../basics/menu-icon.en.md).

## What is on by default

Only AI Chat, Voice, Dance, Cards and Water Play are on by default. Looking at your screen, doing tasks and the like are on the [Features](app:features) page and run only after you turn them on.

- A feature that is off does not run in the background and costs no model fees.
- Chats and memories are stored on your computer. What you say is sent to the model you chose, so that she can answer.
- She does not read what is in password fields. Live Desktop Collaboration is the exception: everything visible on the screen goes to the model.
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
