---
id: usage-cap
group: basics
title: Spending and Daily Limits
order: 3
target: {"page":"settings","group":"kernel","item":"capUsd"}
related: ai-chat, memory, model-offline
---

See how much you've used today, and put a cap on the background work she starts by herself.

## What costs money

| Uses the model (costs money) | Free |
| --- | --- |
| Chatting with her, clicking her to make her talk | Speech and dictation (the app's built-in ones) |
| Her starting a conversation, organizing memories, writing reports | Walking, dancing, changing looks |
| Tasks you assign her, Computer Control | Features that are off |

With an API Key, the provider charges by usage. When you sign in with Claude Code, Codex or ChatGPT, that account's own quota is used. Ollama on your computer is free.

## Set a limit

1. Open [Settings › AI Engine › Usage Limit](app:settings/kernel/capUsd).
2. Fill in "Daily Spending Limit" (US dollars), or the [Daily Token Limit](app:settings/kernel/capTokens) below it. Leave both empty for no limit.

It takes effect at once. What you've used today stands beside each limit.

## What happens at the limit

**Stops**: background work she starts by herself, such as organizing memories, deciding whether to start a conversation, and writing reports.

**Does not stop**: your chats with her. So the limit is not a hard cap on total spending. If you chat a lot, you can still go over it.

At 80%, she shows a card to remind you, once a day. Its "Adjust Limit" takes you to this setting. There is no second reminder when the limit is reached: background work simply pauses and resumes the next day.

Even without a limit, each kind of background work has a fixed number of runs a day. When they are used, that kind goes on the next day, and the others are not affected.

## How accurate the numbers are

The amounts here are estimates. Your provider's bill is what counts.

- Models on your computer cost nothing. A local address that forwards to a paid online model counts as local too; set a token limit there.
- The built-in Pi with a ChatGPT account costs nothing here, so a spending limit does not hold it; set a token limit there.
- Codex and online models without a public price are estimated at 3 US dollars per million input tokens (0.3 for those read again from the provider's cache) and 15 US dollars per million output tokens, so an amount shows even when an account's own quota covers it. When you use them, a token limit works better.

## Common problems

**A message says the account balance is too low**: your provider has no quota left. Raising the limit here won't help. Top up with the provider, or switch to another account.

**I want to spend less**: set [Proactive Interaction](app:features/speakWhen) to "Only When Asked", turn off features you don't use, or give her a cheaper model. See [AI Chat](../talk/ai-chat.en.md).
