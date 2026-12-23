---
id: other-kernels
group: tasks
title: External AI Engines
order: 4
plugin: harness_bridge
target: {"page":"settings","group":"kernel","item":"kernel"}
tour: teach-kernel
related: ai-chat, model-offline, coding-sessions, dispatch-tasks
---

Use Claude Code, Codex or another agent already installed on your computer to answer and do the work, on its own account and quota. It is off by default, and the app’s built-in Pi is used.

If this is the first time you connect a model, read [AI Chat](../talk/ai-chat.md) first. To connect a model you host yourself, the built-in Pi is enough. See [Connect a Local Model](../../guides/local-models.md).

## Which one to choose

| AI Engine | What you need | Who pays |
| --- | --- | --- |
| Pi (Built-in) | Nothing to install. Connect a model account | The model account you connect |
| Claude Code | Installed and signed in | Your Claude account’s quota |
| Codex | Installed and signed in, or an OpenAI API key | Your ChatGPT account’s quota, or pay as you go |
| ACP | An agent that supports ACP, installed and signed in | That agent’s own account |

ACP is a common way for agents to connect. Cursor, GitHub Copilot, Kimi Code, Qwen Code, OpenCode, DeepSeek Harness and others have versions that support it. The list in the app is what counts.

## Switch to it

1. Install and sign in to that program on your computer. For Claude Code, run `claude auth login`; for Codex, run `codex login`.
2. Open [Settings › AI Engine](app:settings/kernel/kernel), expand “Change AI Engine”, and select it.
3. If you chose ACP, also pick one in [ACP Agent](app:settings/kernel/acpAgent).

The first switch also turns on “External AI Engines”. Wait a few seconds. Then say something to her. If she answers, you are set.

### It is not found

The page shows which step it is stuck on:

| Stuck at | What to do |
| --- | --- |
| Installed | The program was not found. Install it, then click “Check Again” |
| Entry Ready | The version is too old, or the install is broken. Update it, then click “Check Again” |
| Signed In | Click “Run in Terminal” to sign in, then come back and click “Check Again” |

### Pick an ACP agent

Agents already on your computer are listed first. Those under “More (Download Needed)” must be downloaded first: click “Install”, or click “Download and Run”. Downloading needs npm or uv.

For those marked “Direct Mode”, the app can connect to them directly. Click “Use …” to switch. This is better than going through ACP.

## Account and model

| Setting | How to choose |
| --- | --- |
| [Account Source](app:settings/kernel/acct) | “Reuse Local CLI Sign-In” uses the account signed in in the terminal. “Sign In Within the App” signs in a separate one, and the two do not affect each other. Codex can also use “Use API Credentials”, which supports only official OpenAI keys |
| [Sign In](app:settings/kernel/kernelLogin) | With “Sign In Within the App”, sign in or out in the browser here. If you do not finish signing in within 5 minutes, start again |
| [Main Session Model](app:settings/kernel/mainModel) | If you choose none, the AI engine’s own default model is used (“Engine Default”). For newly released models, click “Refresh List” |
| [Main Session Effort](app:settings/kernel/mainEffort) | Higher means she thinks longer, and uses more quota. **App Default**: your chats use the engine's own setting, and lines she starts herself use Low, which is faster and cheaper |

The built-in Pi reads your own Pi config: a provider whose key is written directly in `~/.pi/agent/models.json` (or in the folder `PI_CODING_AGENT_DIR` names) appears under the model providers, marked “key from your Pi config”. Once you pick it, a new address or key that a tool such as CC Switch writes there takes effect from your next message. If the app has a saved key for the same provider, that key is used. The app only reads this file and never changes it, and changes in it to the app's own providers, such as Anthropic and OpenAI, have no effect.

ACP agents use their own sign-in, so there is no “Account Source” here. DeepSeek Harness can use a DeepSeek account, or the DeepSeek key saved in the app.

## How much it can do

> [!WARNING]
> An external AI engine brings its own file and command tools into chat, and also uses the plug-ins and instructions you set up for it. When it wants to change files or run commands, an approval card appears. If nobody answers within 3 minutes, it counts as denied. Actions you already allowed in its own settings may not be asked again.

Background work such as organizing memories and writing briefs goes only to an AI engine whose own tools can be turned off. If you pick an ACP agent that cannot do that, your chats still use it; background work uses the built-in Pi with a model you connected, or stops and tells you why when there is none.

The built-in Pi has the same tools, but only after you turn on [Tasks & Schedules](app:features/plugins.personal_agent). These settings control it:

| Setting | What it controls | Default | Which AI engine has it |
| --- | --- | --- | --- |
| [Ask Before Writing Files or Running Commands](app:settings/kernel/piApproval) | A card appears before she writes or changes files or runs commands | On | Pi |
| [Spending Limit per Run](app:settings/kernel/maxCost) | When one job reaches this amount, it stops | 10 US dollars | Pi |
| [Workspace](app:settings/kernel/workspace) | The folder where she creates and changes files | `AgenticComplex` in your home folder | All |

> [!WARNING]
> With “Ask Before Writing Files or Running Commands” off, she no longer asks you before she changes files, runs commands, or reads files outside the workspace. A file deleted by mistake cannot be recovered. Keep it on.

The [Daily Spending Limit](app:settings/kernel/capUsd) applies to all AI engines. See [Costs and the Daily Limit](../basics/usage-cap.md). For external AI engines, the amounts are estimates. For the real usage, check that engine’s own account.

## Settings in Developer Mode

First turn on “Developer Mode” in [Settings › About](app:settings/about/dev). Only then does the AI Engine page show these:

| Setting | What it controls | Default |
| --- | --- | --- |
| [AI Engine by Purpose](app:settings/kernel/routes) | Lets different jobs use different AI engines, models and effort | Same as Main Engine |
| [Pi Built-in Tools](app:settings/kernel/piTools) | View only: which tools Pi has, which need approval, which are missing on your computer | — |
| [Runtime Source](app:settings/kernel/runsrc) | Use the Pi that comes with the app, or one installed separately on your computer | Bundled with the App |
| [Executable](app:settings/kernel/exe) | Which program to use, when several versions are installed on your computer | Detect automatically |

“AI Engine by Purpose” has six purposes:

| Purpose | When it is used |
| --- | --- |
| Chat | When you chat with her |
| Background Tasks | Tasks you assigned and scheduled tasks |
| Proactive Judgment | Deciding whether to speak up now |
| Screen Understanding | Making sense of what Screen Awareness reads |
| Memory and Logs | Sorting memories and writing work logs |
| Computer Control | Controlling a window for you, step after step |

A common split: a smart model for chat, and cheap ones for “Proactive Judgment” and “Memory and Logs”.

## After you switch

- **Chats and memories stay**. They are stored in the app, and switching the AI engine does not lose them.
- **Work in progress is interrupted**. Wait until she is done before you switch.
- **How she goes online changes**. Claude Code and Codex have their own search. Pi needs a separate search service.
- **The way she talks changes**. The persona is the same, but the model is not.

To switch back: choose Pi in “Change AI Engine”.

## Common questions

**There is no “Test Connection”**: only Pi has it. For an external AI engine, just say something to her to see if it works.

**I signed in in the terminal, but it still says not signed in here**: click “Check Again”. “Account Source” must be “Reuse Local CLI Sign-In”.

**It says API credentials only work with OpenAI’s official URL**: Codex cannot connect to other providers’ compatible endpoints. Use Pi’s “Compatible API”.

**The AI engine took too long to start**: click “Check Again”. If that does not help, run the program once by itself in a terminal and see what it reports.

**The quota is used up**: an external AI engine uses its own quota. Wait until it resets, or switch back to Pi for now.

For more cases, see [The Model Won’t Connect](../trouble/model-offline.md).
