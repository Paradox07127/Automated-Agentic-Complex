---
id: ai-chat
group: talk
title: AI Chat
order: 1
plugin: light_ai
target: {"page":"settings","group":"kernel"}
tour: teach-model
related: voice, reply-language, other-kernels, model-offline
---

Let the Operator chat with you, remember what you told her, and speak up when the moment is right. She has no model of her own, so connect one first: your ChatGPT account, an API key from a model provider, Ollama or LM Studio on this computer, or Claude Code or Codex if they are already installed.

Once it is connected, press {key:hk_quick} and type to talk to her.

## Before you start

- **Import an Operator**: without an Operator, the AI Engine stays not ready. See [Import an Operator Pack](../character/import-pack.en.md).
- **“AI Chat” is on**: the switch is in [Features › AI Chat](app:features/plugins.light_ai). It is on by default.
- **Choose which model to use**:

| Your situation | Choose | Cost |
| --- | --- | --- |
| You have a ChatGPT account | ChatGPT Subscription | Uses your account’s own quota |
| You have an API key | Anthropic, OpenAI, DeepSeek, Grok and others | Pay the provider for what you use |
| You want to work offline, or not pay | Compatible API, with Ollama or LM Studio | No model cost; the computer needs at least 16 GB of memory or 8 GB of graphics memory |
| Claude Code or Codex is signed in on this computer | Its engine card | Uses their existing account |

## Connect a model

Everything is done in [Settings › AI Engine](app:settings/kernel). Choose three things from top to bottom: **which engine → whose account → which model**. Only one engine is used at a time. For the built-in Pi you pick the model provider; Codex, Claude Code and the like are programs on your computer and use their own accounts. When something is missing, a note under the engine cards says why. Click its button to go where you need to change it.

![Settings › AI Engine: the engine cards at the top, and the model providers of Pi, the selected one, below](../../images/ai-engine.webp)

> [!NOTE]
> Changes on this page take effect at once. If you picked the wrong engine or account, click “Undo” right away; change anything else back directly. After you enter an API key or a service address, click “Save” next to it.

### Use a ChatGPT account

1. Select the engine Pi. Under “Model provider for Pi”, choose “ChatGPT Subscription” and click “Connect ChatGPT”. A sign-in page opens in your browser. Sign in and come back to the app. The account in use is shown here.
2. Under “Model”, choose a model. ChatGPT has no default model, so you cannot skip this step. For a model that can think, you can choose “Thinking Level” below it.
3. Click “Test” next to [Test Connection](app:settings/kernel/mtest).

### Use an API key

1. Select the engine Pi. Under “Model provider for Pi”, choose your provider.
2. Paste the key into “API Key” and click “Save”. The key is stored in the system keychain or credential store and is not shown again.
   If you do not see your provider, click “More”, for example OpenRouter, Groq or Mistral.
3. Anthropic and DeepSeek have a default model, so you can test right away. For other providers, choose a model first.
4. Click “Test”.

### Use Ollama or LM Studio on this computer

First check that your computer is up to it. 7B–9B models need 16 GB of memory (a Mac with Apple silicon) or a separate graphics card with 8 GB of memory. 14B–32B models need 32 GB of memory or 16–24 GB of graphics memory. Local voice also uses memory. When you use both, switch the voice model to “Compact”.

1. Install a local model app: download Ollama from [ollama.com](https://ollama.com) or LM Studio from [lmstudio.ai](https://lmstudio.ai), and install it like any other app.
2. Download a model that **supports tool calls**, and keep the service running. With Ollama, run this in a terminal:

   ```bash
   ollama pull qwen3
   ollama serve
   ```

   `qwen3` is about 5 GB. The download takes a few minutes to half an hour, depending on your network. With LM Studio, download a model from its search, then click Start Server on the Local Server page.
3. Select the engine Pi. Under “Model provider for Pi”, choose “Compatible API”, then enter the address, `http://127.0.0.1:11434/v1` for Ollama or `http://127.0.0.1:1234/v1` for LM Studio, and click “Save”. The background service restarts by itself. Wait a few seconds.
4. Under “Model”, click “Refresh List” and choose the model.
5. Click “Test”, then say something to her. The first time a model loads, the first reply may take from ten-odd seconds to a minute. With Ollama, the app also shows under the test result how many tokens the model can read at once right now. Below 16384 it tells you to raise it; see “Ollama” under “Host your own model service” below.

> [!WARNING]
> “Test Connection” only checks that the app can connect. It does not check tool calls. If the test passes but chat shows an error, the model most likely does not support tool calls. Switch to another model.

### Use Claude Code or Codex

1. Sign in from a terminal first. For Claude Code:

   ```bash
   claude auth login
   ```

   For Codex:

   ```bash
   codex login
   ```
2. Click its engine card, then wait a few seconds.

They have no “Test Connection”. Say something to her and you will know whether it works. For more, see [External AI Engines](../tasks/other-kernels.en.md).

### How to tell it is connected

No note under the engine cards asks you to fix something, the test row says “Connected” with the time it took, and she replies to you.

## Talk to her

| What you want | How |
| --- | --- |
| Say something quickly | Press {key:hk_quick}. Enter sends, Shift+Enter starts a new line, Esc closes (your draft is kept) |
| Open the input box with the mouse | Hold the pointer over her for 0.3 seconds and click “Chat” |
| Talk out loud | Hold {key:hk_ptt}. See [Voice](voice.en.md) |
| Long messages, or past chats | Open the “Chat” page in the main window |

A message can be at most 8000 characters.

**On the Chat page**:

- Each Operator has a tab. Topics are listed on the left. What you say to her on the desktop also goes into the topic marked “Default”.
- Right-click a topic to pin, rename, archive or delete it. Archiving can be undone; deleting cannot. When you have many topics, use “Search topics” at the top. It also finds what was said (type at least two characters); click a result to jump to it.
- When you message a different Operator, the app asks you to switch first. Choose “Switch and Send” to send the message once the switch is complete. You can chat directly with your current Operator even if her desktop model is hidden or unavailable.
- Right-click a message to copy it, or quote it to ask a follow-up. For a reply that used memories, you can also see which ones.
- Now and then she ends a reply with a sticker of her own: a greeting, thanks, a joke, some comfort. Stickers appear both on the Chat page and in the desktop bubble, talk window and subtitle bar. Each Operator has a set of her own alongside shared official stickers, and you can upload custom per-character stickers with names and meanings under Operator › Persona › Stickers. Some built-in stickers are fan art drawn by AI and may not match the official character; to leave them out, turn off [Fan-Made Stickers](app:settings/behavior/beh.fanStickers).
- You can send her emotes too: click “＋” to the right of the input box and choose “Tactical Emotes”, the 18 of the game's co-op. A click sends one. She answers at once with a sound of her own, a face and a gesture, and then in words to what the emote means. With no model set up yet, the sound and the face are all, and the emote is not kept in the chat.
- When she wrote or changed files for a message, they are listed under her reply. Click one to open it. Right-click it to show it in its folder or copy its path. When a previous version was kept, the menu also has an item such as “Restore v1”. No previous version is kept of a file in the Workspace or another folder. Files that a command she ran made are not listed.
- If you ask something while she is busy with a task, the answer is marked “Side”, and the task goes on as before. She can set a reminder, start, extend or stop a focus timer and remember what you tell her at once, and look things up on the web when a search service is set up. She does not change files, use the computer or take on a new task then. What you say, and the files you send with it, also go to the task: she makes the change right away when she still can, or else as soon as the current step is done. She does not answer a second time when it has nothing to do with the task.
- Formulas in her answers are shown typeset, in the desktop bubble too, and she does not read them out. One that is too wide scrolls sideways.
- When you click a web address in a reply, you see the full address first. It opens in your browser only after you confirm.
- To stop a reply that is still being written, click “Stop” to the right of the input box. You can also type or say “stop”. When you go on after that, she still knows what she had read and how far she was.
- If you say “be quiet” or “stop talking” while she is busy with a task, she only goes silent: the task goes on, and the rest of her reply is shown as text.
- When “Not saved: the disk may be full.” shows under a reply, that exchange is gone after a restart. Free some disk space, then say again what you want to keep.
- “＋” adds files and images. To ask more about the same file, you need not add it again. When the AI engine is Pi, turn on [Features › Tasks & Schedules](app:features/plugins.personal_agent) first; it is off by default. Each image can be at most 5 MiB.
- “Include Read My Screen” under “＋” also sends her the window behind the main window. [Read My Screen](app:features/plugins.screen_reading) must be on. When the window has no text to read, [Attach Screenshots](app:features/shot) must be on as well. When the window cannot be read, the message is not sent, and the reason appears next to the input box.

**When you do not know how to do something, just ask her**, for example “Turn on Read My Screen for me” or “Why was there no sound just now?”. She checks the manual and the current state, then gives you buttons you can click. When you ask her to turn a feature on or off, or to change whether she speaks up on her own, Do Not Disturb, its hours, or the reply language, she changes it at once and tells you, with an **Undo** button under her reply. She can neither see nor change keys and passwords: enter those in Settings yourself.

## Let her speak up, or keep her quiet

Choose in [Features › AI Chat › Proactive Interaction](app:features/speakWhen):

- **Only When Asked**: she speaks only when you talk to her. Task results and reminders still arrive.
- **Balanced** (default): she says something now and then, when you come back after being away, turn to something else, or seem stuck in one place.
- **Frequent**: at most twice as many lines a day as Balanced.

When you come back after 10 minutes or more, she welcomes you, at most once in 2 hours. This works without Screen Awareness, and she does not look at your windows. With [Agent Sessions](app:features/plugins.coding_sessions) on, she also tells you when a session finishes, fails or waits for you; these lines have no daily limit. To have her talk about what you are doing, turn on [Screen Awareness](app:features/plugins.screen_awareness), which is off by default.

She mentions the same thing only once. Click “Show fewer like this” on a bubble to hear that kind of remark less often for the rest of the day. Other remarks keep their usual frequency. Click “Helpful” to bring it back to normal sooner. Ignoring or closing a bubble does not make her say less later.

She does not speak up while you are in a meeting, watching something full screen, or when you have hidden her. While you type, she still says it aloud.

To answer something she said on her own, just go on talking; you need not click “Reply” first. She knows what she just said, and where your chat had got to.

## Common settings

| Setting | What it does | Default |
| --- | --- | --- |
| [Thinking Level](app:settings/kernel/think) | Higher means she thinks longer, and it costs more. Only for models that support it | Model default |
| [Daily Spending Limit](app:settings/kernel/capUsd) | Once reached, the background calls she starts by herself stop. **Your own chats with her are not blocked** | No limit |
| [Daily Token Limit](app:settings/kernel/capTokens) | The same, counted in tokens | No limit |
| [Allow the Operator Online](app:settings/kernel/webAccess) | Whether she can search the web and read pages | Search Only |
| [Allow the Operator to Ask You via Question Cards](app:settings/kernel/k_ask) | When key information is missing, she first asks you with a card, in the chat and on the desktop. After you turn it off, you can still answer the questions already asked | On |
| [Reply Language](app:settings/general/replyLang) | See [Reply Language](reply-language.en.md) | Follow the Chat |
| [Do Not Disturb Hours](app:features/quiet_hours) | Do Not Disturb turns on by itself during these hours | Off |

With the app’s built-in Pi engine, web search also needs a search service (Brave, Tavily, Exa or SearXNG) set up under “Allow the Operator Online”. Claude Code and Codex have their own search, and open web pages with “Search Only” too.

With Pi she reads the whole page except its menus: the article, the replies in a thread, and the parts that are folded away. She takes a long page in parts. She cannot read a page that first asks for a sign-in, checks that you are a person, or only shows its text in a browser. She tells you so, and you can open it in your browser yourself.

## Data and cost

- What you say, her persona, related memories and what you did with her in the last hour (head pats, which gifts, the title of a dance, the result of a card game) are sent to the model you chose. What you say goes as you wrote it; in text read from the screen, things like keys are masked first.
- Chats and memories are stored only on your computer. They stay when you change the model or the AI Engine.
- The “Daily Spending Limit” row shows today’s cost. Models with no public price (local models, Codex and others) are counted at an estimate. **This is not a real bill.**
- When you turn off “AI Chat”, she no longer replies and no longer records new chats. After you change this switch, the background service restarts by itself. Wait a few seconds for it to take effect.

## Common questions

**The model service didn’t accept the content or settings of this request**: this usually means the model does not support tool calls. Switch to a model that does.

**No model selected**: except for Anthropic and DeepSeek, you must choose a model yourself.

**“No Key Needed” only works with a compatible API**: this happens when the sign-in method is still “No Key Needed” but the provider is not “Compatible API”. Choose “Compatible API” again first, then choose the provider you want. When you change the provider, the method switches back to “API Key” by itself.

**Unable to connect to the required network service**: check your network. With a local model, check that Ollama or LM Studio is running. Right after you change the system proxy, wait half a minute and send again.

**This request is too long for the model to read**: start a new topic, or raise the model’s context length.

**No Operator is loaded yet: import one on the Operator page; if one is already listed there, wait a moment**: no Operator has been imported, or the one you imported is still loading. Import one and let her appear on the desktop; if one is listed, wait until she has loaded, then send again.

**The first reply after a break is a little slower**: when you have not talked to her for 15 minutes, the AI Engine quits and gives its memory back to the computer. It comes back by itself when you talk again, usually in less than two seconds. She then remembers the last 8 exchanges; what is older is still on the chat page, so remind her of it when you want to go on with it, and add a file again to ask more about it. Opening the chat page or Quick Input already gets it ready.

**An external AI Engine says “Not signed in”**: sign in from a terminal, then click “Check Again”.

For other cases, see [The Model Won’t Connect](../trouble/model-offline.en.md).

## Next

- [Voice](voice.en.md): hear her talk, and talk to her.
- [Read My Screen](../sense/screen-reading.en.md): point at something on the screen and ask her.
- [Memory page](memory.en.md): see what she remembers, and change or delete it.

## Host your own model service

“Compatible API” connects to any service that offers the OpenAI `chat/completions` format. The address ends at `/v1`.

| Where the service runs | Address | API Key |
| --- | --- | --- |
| Ollama on this computer | `http://127.0.0.1:11434/v1` | Choose “No Key Needed” |
| LM Studio on this computer | `http://127.0.0.1:1234/v1` | Choose “No Key Needed” |
| Another computer on your local network | `http://192.168.x.x:11434/v1` | Choose “No Key Needed” if the service has no key, else enter it |
| The internet | `https://<domain>/v1` | Enter the service’s key |

`http://` works only for this computer, the local network (an IP address, a computer name such as `nas`, `.local` or `.lan`) and Tailscale addresses. Every other address must use `https://`. The address cannot contain a user name, a password or `?` parameters.

### Ollama

```bash
ollama pull qwen3
OLLAMA_CONTEXT_LENGTH=64000 ollama serve
```

Ollama decides from your graphics memory how much it can read by default: 4k with less than 24 GB of graphics memory, 32k from 24 to 48 GB, and 256k from 48 GB up. Her persona and tool descriptions need at least 16384 to fit, so on a computer with 8 GB of graphics memory you must change it yourself. When they do not fit, Ollama shows no error and simply drops the beginning, and she talks as if she had no character at all. The command above sets it to 64000. If you use the Ollama app, raise Context length in that app’s own settings. If that much does not fit, lower it (but not below 16384), or use a smaller model.

With Ollama, click “Test” once after the change, and the app knows how much it can read now. With another service, in [Settings › AI Engine](app:settings/kernel), under “Model › More”, set “Context Length” to the same number. This only tells the app how much the service can read. It does not change the service for you.

First check that the service is running and the model is there:

```bash
curl http://127.0.0.1:11434/v1/models
```

### Turn it off, or connect to a service on another computer

To stop using the model, clear the address in “Self-Hosted Model API (OpenAI-Compatible)” and save. You start and stop the service yourself; the app only connects.

When the service runs on another computer and you do not want to open a port, run the command below in a terminal, keep it open, and set the address to `http://127.0.0.1:<port>/v1`.

```bash
ssh -N -L <port>:127.0.0.1:<port> <that computer>
```

### Can the model see pictures?

With Ollama you need not do anything: when you choose a model or click “Test”, the app asks Ollama whether the model can see pictures, whether it can think, and how much it can read at once, and sets this for you. It does not change a switch or a number that you set yourself.

Other services, such as LM Studio, do not say, so the app sends only text by default. If the model can see pictures, turn on “Image Input” under “Model › More”.
