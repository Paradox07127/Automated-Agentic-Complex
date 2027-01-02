---
id: other-kernels
group: tasks
title: External AI Engines
order: 4
plugin: light_ai
target: {"page":"settings","group":"kernel","item":"kernel"}
tour: teach-kernel
related: ai-chat, model-offline, coding-sessions, dispatch-tasks
---

Use Claude Code, Codex or another agent already installed on your computer to answer and do the work, on its own account and quota. It is off by default, and the app’s built-in Pi is used.

If this is the first time you connect a model, read [AI Chat](../talk/ai-chat.en.md) first. To connect a model you host yourself, the built-in Pi is enough. See [Connect a Local Model](../../guides/local-models.en.md).

## Which one to choose

| AI Engine | What you need | Who pays |
| --- | --- | --- |
| Pi (Built-in) | Nothing to install. Connect a model account | The model account you connect |
| Claude Code | Installed and signed in, or an Anthropic API key | Your Claude account’s quota, or pay as you go |
| Codex | Installed and signed in, or an OpenAI API key | Your ChatGPT account’s quota, or pay as you go |
| ACP | An agent that supports ACP, installed and signed in | That agent’s own account |

ACP is a common way for agents to connect. Cursor, GitHub Copilot, Kimi Code, Qwen Code, OpenCode, DeepSeek Harness and others have versions that support it.

## Switch to it

1. Install and sign in to that program on your computer. To sign in to Claude Code, run:

   ```bash
   claude auth login
   ```

   To sign in to Codex, run:

   ```bash
   codex login
   ```
2. Open [Settings › AI Engine](app:settings/kernel/kernel), and click its card. Each ACP agent installed has a [card](app:settings/kernel/acpAgent) of its own.

It takes a few seconds. Then say something to her. If she answers, you are set.

### It is not found

Each engine card shows its state. When the selected engine cannot be used, a note under the cards says why and gives the command to run. For Codex or Claude Code that is not installed, click its card to get the install command:

| It says | What to do |
| --- | --- |
| Not installed, or Executable not found | The program was not found. Install it, then click “Check Again” |
| Connection entry unavailable | The version is too old, or the install is broken. Update it, then click “Check Again” |
| Not signed in | Click “Run in Terminal” to sign in, then come back and click “Check Again”; or click “Sign In” on the account row below |

### Install an ACP agent

The engine cards list only the agents installed on this computer. **More Engines**, below the cards, lists a few common ones; **Run in Terminal** installs one with its command below. Install any other yourself:

1. Install the agent as its own website says.
2. Run its command once in the terminal, and sign in as it asks.
3. Back in the app, click “Check Again”, then click its card.

You can install these in the terminal with npm, which needs Node.js:

- OpenCode; its command afterwards is `opencode`:

  ```bash
  npm install -g opencode-ai
  ```

- Kimi Code; its command afterwards is `kimi`:

  ```bash
  npm install -g @moonshot-ai/kimi-code
  ```

- Qwen Code; its command afterwards is `qwen`:

  ```bash
  npm install -g @qwen-code/qwen-code
  ```

- GitHub Copilot; its command afterwards is `copilot`:

  ```bash
  npm install -g @github/copilot
  ```

- Cline; its command afterwards is `cline`:

  ```bash
  npm install -g cline
  ```

- Kilo; its command afterwards is `kilo`:

  ```bash
  npm install -g @kilocode/cli
  ```

For DeepSeek Harness, installing its desktop app is enough on both Mac and Windows; for a portable Windows build, `dsh` must be on `PATH`. The app also knows these: Amp, Google Antigravity, Auggie CLI, Autohand Code, Bob, Codebuddy Code, Cortex Code, Corust Agent, crow-cli, Cursor, DeepAgents, Devin, DimCode, Dirac, Factory Droid, fast-agent, GLM Agent, goose, Grok Build, Harn, Junie, Kimchi, Kiro CLI, MiniMax Code, Minion Code, Mistral Vibe, Muse Code, Nova, pi ACP, Qoder CLI, siGit Code, Stakpak, VT Code.

“Not on this computer” marks an agent you picked that is not installed here. Install it as above, or pick another one.

## Account and model

| Setting | How to choose |
| --- | --- |
| [Account Source](app:settings/kernel/acct) | An account or an API key. A choice for Claude Code, Codex and DeepSeek Harness. For “Anthropic API” with Claude Code, see below. For Codex, “ChatGPT Account” uses whichever sign-in works, see below. “OpenAI API” is pay as you go, and supports only official OpenAI keys |
| [Sign In](app:settings/kernel/kernelLogin) | Sign in to Codex or Claude Code, or out of it, in the browser here. The sign-in in the terminal is not affected. If you do not finish signing in within 5 minutes, start again. With a sign-in made here, the MCP servers and other settings you set up for it yourself have no effect; to use them, sign in in the terminal |
| [Model for Chat](app:settings/kernel/mainModel) | If you choose none, the AI engine’s own default model is used (“Engine Default”); for Codex, that is the one you chose in its configuration file. For newly released models, click “Refresh List” |
| [Thinking Level for Chat](app:settings/kernel/mainEffort) | **Engine default** leaves the choice to the engine, with or without Tasks & Schedules. You can also pick a level the model supports. Higher levels can take longer and use more credits. |

Claude Code can run on an API key in this app only, without using your subscription: set “Account Source” to “Anthropic API”, and enter a key made in the Claude Console below it. This is also how you spend API credits that come with a plan.

- The chat, the background work, the tasks handed to Claude Code and Claude in Live Desktop Collaboration all use this key. Claude Code anywhere else on your computer keeps the account you signed in with.
- The MCP servers, skills and other settings you set up for Claude Code still apply.
- The key is kept in the system’s credential store. Claude Code fetches it when needed, and the commands and MCP servers it runs are not given the key.
- The key goes to Anthropic itself. If you set another API address for Anthropic under Pi, that address shows above the key, and the key goes there; you can change it back here.
- When the key is missing or not accepted, the app says so and does not move to the subscription.
- Once both the chat and the background work run on other engines, tasks handed to Claude Code use its own sign-in again.

If your Codex configuration file names another model service, Codex works without a ChatGPT sign-in, and the account row says so. The app never moves to it by itself: you pick Codex.

One ChatGPT account can be signed in at three places: Codex in the terminal, Codex in the app, and the built-in Pi. One of them is enough for her to answer:

- While the one you picked is signed in, it is always used.
- While it is signed out, the app uses another one, and a note under the engine cards says which engine and account that is.
- The same goes for the model for background work: its own row says which one is used now, or why it cannot run and what to do.
- It never moves to a pay-as-you-go API key by itself, and never signs in, signs out or copies a sign-in for you.

The built-in Pi reads your own Pi config: a provider whose key is written directly in `~/.pi/agent/models.json` (or in the folder `PI_CODING_AGENT_DIR` names) appears under “Model provider for Pi”, marked “Uses the key in your Pi config”. Once you pick it, a new address or key that a tool such as CC Switch writes there takes effect from your next message. If the app has a saved key for the same provider, that key is used. The app only reads this file and never changes it, and changes in it to the app's own providers, such as Anthropic and OpenAI, have no effect.

ACP agents use their own sign-in and cannot use an API key instead. DeepSeek Harness is the exception: it can use a DeepSeek account, or the DeepSeek key saved in the app.

## The model for background work

[Model for Background Work](app:settings/kernel/background) picks another AI engine and model for what happens in the background. By default it is the AI engine you chose.

| Which one | What it does |
| --- | --- |
| The AI engine chosen above | Your chats with her, and what she does on your computer in a chat |
| Model for Background Work | Tasks you assigned and scheduled tasks, deciding whether to speak up, understanding the screen, sorting memories, writing logs and reports |

A common split: a smart model for chat, and a cheap one for the background.

## How much it can do

> [!WARNING]
> An external AI engine brings its own file and command tools into chat, and also uses the plug-ins you set up for it. It follows the coding instructions you wrote for it (`CLAUDE.md`) only in tasks you hand over, not in chat; `AGENTS.md` of Codex cannot be turned off, so chat still reads it. Whether it asks you first depends on [Whether the Operator Asks Before Acting](app:settings/kernel/approvalMode) below.

In a task you gave files or folders, Claude Code first reads the `CLAUDE.md` of the workspace and of those folders and follows it; in chat it does not read them. When a service you connected needs you to open a web page, a card asks you first. When it needs you to fill in a form, the app cannot do that: it declines for you and has her tell you.

In chat, she answers you without waiting for what Claude Code still runs in the background. When that is done, she tells you in the same chat. Choosing another model or thinking effort meanwhile does not end it. When you stop her, the helpers it sent stop too, and a program it left running does not.

Background work such as organizing memories and writing reports goes only to an AI engine whose own tools can be turned off. If you pick an ACP agent that cannot do that, your chats still use it; background work uses the built-in Pi with a model you connected, or stops and tells you why when there is none.

Turn on [Tasks & Schedules](app:features/plugins.personal_agent) to let the built-in Pi use its own tools in chat. It reads your Pi settings and Skills, Skills in the workspace, and `AGENTS.md` (or `CLAUDE.md` if absent) in the workspace and its parent folders.

To add external tools, edit `mcp.json` in your personal Pi configuration folder. The default is `~/.pi/agent/mcp.json`. If you set `PI_CODING_AGENT_DIR`, use that folder instead. Pi can reuse your MCP sign-ins. It skips the workspace’s `.pi/mcp.json` and custom Pi extensions. After editing the file, let current tasks finish, quit the app completely and reopen it. An existing Pi session can keep using a tool you removed.

These settings control how much she may do:

| Setting | What it controls | Default | Which AI engine has it |
| --- | --- | --- | --- |
| [Whether the Operator Asks Before Acting](app:settings/kernel/approvalMode) | Whether she asks before she runs commands, changes files or uses outside tools | Automatic | All |
| [Spending Limit per Run](app:settings/kernel/maxCost) | When one job reaches this amount, it stops | 10 US dollars | Pi, except with a ChatGPT account |
| [Workspace](app:settings/kernel/workspace) | The folder where she creates and changes files | `AgenticComplex` in your home folder | All |

“Whether the Operator Asks Before Acting” has three choices:

| Choice | What she does |
| --- | --- |
| Every Time | A card appears each time. On the card you can choose “Allow similar actions for this session”, and the same thing is not asked again in this conversation. Deleting files, sending things out, opening private files such as keys and sign-ins (but not reading those you gave her, see below), and dangerous actions marked in red are asked every time |
| Automatic | She goes ahead. Before she deletes, sends or pays for something you did not ask for, she asks you in the chat. Dangerous actions marked in red, such as deleting a whole folder or a forced push, and anything that touches keys go ahead when you asked for them; otherwise a card asks once. A yes to her question counts too |
| Never Ask | She goes ahead and does not ask |

It takes effect at once, also for work and tasks under way, and stops none of them. She reads the files and folders you give her without asking. A file in such a folder that holds keys, such as `.env`, still follows the choice above. Depending on the AI engine, she may read other sign-in files there, such as `auth.json`, and a private file you give her by itself without asking.

> [!WARNING]
> With “Never Ask”, she deletes and changes files without asking, and a file deleted by mistake may not be recoverable.
> With “Automatic” and Codex, it does not ask about anything it does inside the working folder, deleting files included.

In **Settings › AI Engine**, [Follow character habits when asking](app:settings/kernel/personaQuestions) is off by default. In chat and delegated tasks, she uses her character’s tone and skips extra questions suggested by her personality. Turn it on to let her ask those questions. She can still clarify missing details and must respect your approval settings.

[Computer actions in chat](computer-use.en.md) have a separate confirmation step. Live Desktop Collaboration uses its own countdown. For tasks delegated to Claude Code or Codex the engine judges when to stop and ask. The first use of a folder asks too, and your whole home folder asks every time. If the engine cannot use Automatic, the setting shows the mode in effect.

The [Daily Spending Limit](app:settings/kernel/capUsd) applies to all AI engines. See [Costs and the Daily Limit](../basics/usage-cap.en.md). For external AI engines, the amounts are estimates. For the real usage, check that engine’s own account.

## Settings in Developer Mode

First turn on “Developer Mode” in [Settings › About](app:settings/about/dev). Only then does the AI Engine page show these:

| Setting | What it controls | Default |
| --- | --- | --- |
| [Pi Built-in Tools](app:settings/kernel/piTools) | View only: which tools Pi has, which are missing on your computer, and which MCP servers did not start or need a sign-in | — |
| [Runtime Source](app:settings/kernel/runsrc) | Use the Pi that comes with the app, or one installed separately on your computer | Bundled with the App |
| [Executable](app:settings/kernel/exe) | Which program to use, when several versions are installed on your computer | Detect automatically |

## After you switch

- **Chats and memories stay**. They are stored in the app, and switching the AI engine does not lose them.
- **Work in progress is interrupted**. Wait until she is done before you switch.
- **How she goes online changes**. Claude Code and Codex have their own search. Pi needs a separate search service.
- **The way she talks changes**. The persona is the same, but the model is not.

To switch back: click the Pi card.

## Common questions

**You are not sure it works**: click “Test” next to [Test Connection](app:settings/kernel/mtest). It sends one very short request with the engine, account and model you picked, which uses a little of your allowance.

**I signed in in the terminal, but it still says not signed in here**: click “Check Again”, and pick “ChatGPT Account”, not “OpenAI API”.

**You want Codex to use another provider’s compatible API**: “OpenAI API” works only with an official OpenAI key. For other providers, use Pi’s “Compatible API”.

**The program that runs the chat didn’t start in time**: click “Check Again”. If that does not help, run the program once by itself in a terminal and see what it reports.

**The quota is used up**: an external AI engine uses its own quota. Wait until it resets, or switch back to Pi for now.

For more cases, see [The Model Won’t Connect](../trouble/model-offline.en.md).
