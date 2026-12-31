---
id: quick-input
group: her
title: Quick Input
order: 4
target: {"page":"settings","group":"keys","item":"hk_quick"}
related: drop-file, touch, screen-reading, voice
---

You can type to the Operator without opening the main window.

1. Press {key:hk_quick}. You can also rest the mouse on her and click **Say something to the Operator** when it appears.
2. When you are done, press Return.

The input box becomes the [chat panel](bubble.en.md) beside her. What you say and her answers are all in it, and you can keep talking. Click **End** or ✕ and it closes at once; press Esc and it closes by itself a few seconds later. When she has finished answering, you are not typing and the mouse is not over it, it closes by itself after 30 seconds. Before you have said anything, an empty box closes when you click elsewhere on the desktop, click ✕ or press {key:hk_quick} again; with text or an attachment in it, or while it records, a click elsewhere does not close it. At most 8,000 characters at a time.

## Keys in the input box

| Action | Key |
| --- | --- |
| Send | Return |
| New line | Shift+Return |
| Close; what you half wrote is kept | Esc, or {key:hk_quick} again |
| Go to the Chat page | ⌘J (Ctrl+J on Windows) |
| Use an action from a [plug-in](../tasks/plugins.en.md) you imported | Type `/` |

When the box has just opened and holds only the input field, there may be two more icons on the right. Hold the microphone while you speak, or click it and then speak: what you said goes into the box, and Return sends it. It is there only when [Hold to Talk](../talk/voice.en.md) works. **Attach Current Window** sends the window you are looking at along with your message; it needs [Read My Screen](app:features/plugins.screen_reading) turned on first. When the window cannot be read, the message is not sent, and the reason is shown below the input box. Once the box has become the chat panel, only **End** is next to the input field.

## Do something with selected text

Turn on [Read My Screen](app:features/plugins.screen_reading) first. Select some text, press {key:hk_sel}, then click one option to send it at once. Or type a question, and the text goes along with it:

| Option | What she does |
| --- | --- |
| Explain | Tells you what the text means |
| Translate | Depends on the Display Language. 简体中文: Chinese into English, other languages into Chinese. English: English into Chinese, other languages into English. 日本語: Japanese into English, other languages into Japanese |
| Fix Errors | Fixes typos and grammar mistakes |
| Remember | Saves it to her [Memory](../talk/memory.en.md) |
| Remind | Reminds you in 10 minutes, in 1 hour, or tomorrow at 9 AM. It is sent when you pick a time |

When no text is selected, she reads what is on the clipboard. At most 7,900 characters of selected text are taken. The first three stay in the conversation like any chat, so you can go on with "make it more casual". The selected text is only a quote: it is not remembered as something you said.

## Type when you click her

Set [Clicking the Operator](app:settings/behavior/avatar_click) to **Open Quick Input**.

## Common questions

| Message | What to do |
| --- | --- |
| No Model Set Up | Connect a model first. See [AI Chat](../talk/ai-chat.en.md) |
| Background service is coming back | Wait a few seconds: it comes back by itself, and then your line is sent |
| Background service didn’t come back | Click **Open Diagnostics** to see why. What you wrote is kept |
| Shortcut Not Registered (a notification) | Another app already uses the shortcuts it names. Pick another one in [Settings › Shortcuts](app:settings/keys/hk_quick) |
| Secure input is on, so nothing was read | You are in a password field. Leave it, then press the key again |

**Nothing happens when I press {key:hk_sel}**: The key does nothing while Read My Screen is off.
