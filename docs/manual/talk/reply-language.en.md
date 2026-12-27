---
id: reply-language
group: talk
title: Reply Language
order: 4
target: {"page":"settings","group":"general","item":"replyLang"}
related: voice, breeze-voice, ai-chat
---

Decides which language she answers and speaks in, and which language she listens for when you talk.

Open [Settings › General](app:settings/general/replyLang) and choose in “Reply Language”. It takes effect at once:

| Option | Her language |
| --- | --- |
| Follow the Chat (default) | The language of your latest message: write in English and she answers and speaks in English, write in Chinese and it stays Chinese. A lone “ok” or a command does not switch her to English |
| 简体中文, English, 日本語 | Always this one |
| Per AI Engine Settings | Left to the AI Engine, such as Claude Code or Codex; when listening to you, the Display Language |

While following the chat, the language she listens for changes more slowly: only after two typed messages in a row in the same language. One English sentence does not make her mishear your next Chinese one. Which language she listens for matters only on macOS 26 or later; on macOS 15 to 25 and on Windows you can mix Chinese, English and Japanese.

## Can the voice keep up?

The text can change language, but the voice may not be able to speak it. Breeze speaks Chinese and English, not Japanese, so Japanese replies are text only; her bubble says so the first time. To hear Japanese, see “Which voice to use” in [Voice](voice.en.md).

Display Language is a separate setting, in the same place.
