---
id: model-offline
group: trouble
title: The Model Won’t Connect
order: 3
target: {"page":"settings","group":"kernel","item":"kcur"}
related: ai-chat, usage-cap, other-kernels, copy-diagnostics
---

When she does not answer, or her bubble says something went wrong, first look at the note under the engine cards, then match the message below.

## First see what the engine cards say

1. Open [Settings › AI Engine](app:settings/kernel/kcur).
2. When the selected engine cannot be used, a note under the engine cards says why, and has a button that takes you to fix it.
3. When there is no such note: with the built-in Pi, click “Test” next to “Test Connection” under “Model”. Other engines such as Claude Code and Codex do not have this. Just say something to her and see whether it gets through.

A change of the account or the model takes effect at once.

## Match the message

| Message | What to do |
| --- | --- |
| API Key not entered, or the model service doesn’t accept the current API Key | Paste it again under the selected model provider and click “Save” |
| Sign-in expired | Sign in again |
| No model selected, or the model service can’t find the selected model | Click “Refresh List”, then choose a model again |
| The model account is out of balance or has used up its quota | Top up with the provider, or switch to another account |
| Too many messages were sent to the model, or the model service is too busy right now | Wait a while, then click “Retry” |
| The network is down; reconnecting | Nothing. She goes on with the answer once the network is back, so do not send again. To give up, press stop |
| Unable to connect to the required network service | Check your network. With Ollama or LM Studio, check that it is running |
| This request is too long for the model to read | Start a new topic. With a local model, raise its context length |
| The model service didn’t accept the content or settings of this request | The model most likely does not support tool calls. Switch to one that does |

## Special cases

**The test passes, but chat shows an error**: “Test Connection” does not check tool calls, and chat needs them. Switch to a model that supports tool calls. See [AI Chat](../talk/ai-chat.en.md).

**You changed the system proxy or turned a VPN on or off**: the app takes the new proxy within half a minute, without a restart. Wait a moment and send again.

**With Claude Code or Codex**: when it is not signed in, the note under the engine cards shows the sign-in command, and you can click “Run in Terminal”. After you sign in, come back and click “Check Again”.

**It says “Background service is coming back”**: wait a few seconds; it comes back by itself. If it changes to “Background service didn’t come back”, right-click the app icon and choose “Restart Background Service and Operator”. If that doesn’t help, open the app again.

**She just does not speak up by herself**: this is not a fault. Check which level [Proactive Interaction](app:features/speakWhen) is set to, and whether today’s [daily limit](../basics/usage-cap.en.md) has been reached.

If it still does not work, [copy the diagnostics](copy-diagnostics.en.md). For all error descriptions, see [Troubleshooting › Conversation and models](../../troubleshooting.en.md#conversation-and-models).
