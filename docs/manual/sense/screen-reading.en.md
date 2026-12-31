---
id: screen-reading
group: sense
title: Read My Screen
order: 2
plugin: screen_reading
target: {"page":"features","item":"plugins.screen_reading"}
related: quick-input, screen-awareness
---

Point at something on your screen and ask the Operator about it: what a button does, what a paragraph means, where a setting is changed. She can read the text and buttons in your front window, and she can draw a box on the screen to show you where to look.

The quickest way: bring the window to the front and press {key:hk_look} once. She reads it and tells you what is in the window. To ask something specific, hold {key:hk_ptt} and ask.

> [!WARNING]
> The text she reads and the screenshots she takes are sent to the model you chose in [AI Chat](../talk/ai-chat.en.md). When that model cannot see pictures, the [Model for Background Work](app:settings/kernel/background) looks at the screenshots from Read My Screen and tells her in words what they show. Add apps you do not want her to see to the [Exclusion List](../privacy/filters.en.md) first.

## Before you start

- She must be able to reply to you first. See [AI Chat](../talk/ai-chat.en.md). To ask by voice, also set up [Voice](../talk/voice.en.md).
- A Mac needs system permissions. Windows does not:

| Permission (macOS only) | What it is for | Needed? |
| --- | --- | --- |
| Screen Recording | Captures the window as a picture for her | **Required** |
| Accessibility | Reads text and buttons in the window, reads selected text, draws boxes to show you | Optional. Without it, turn on “Attach Screenshots” and she looks at screenshots only |

## Turn it on

1. In [Features › Read My Screen](app:features/plugins.screen_reading), turn on the switch. It is off by default. If “Attach Screenshots” is still off, a card asks whether to turn it on too (it starts off): without screenshots she cannot see browsers or windows whose text can’t be read.
2. The switch takes effect at once, with no restart.
3. On a Mac, go to [Settings › Privacy & Data › System Permissions](app:settings/privacy/perms), find “Screen Recording”, click “Open System Settings” and allow Agentic Complex. To let her read text and buttons and draw boxes, allow “Accessibility” the same way. Come back and click “Check Again”.

![Once it is on, the screenshot switch and the two hotkeys are here](../../images/screen-reading-settings.webp)

**Try it**: open an app that is not a browser, bring it to the front and press {key:hk_look} once. When she tells you what is in the window, you are set.

## How to ask her

### Press once to let her look

All of the ways below do the same thing. She reads the window once and tells you in a few sentences what is in it and what to watch for. You can then ask more:

- Press {key:hk_look}.
- Hold the pointer over her for 0.3 seconds and click “Let the Operator see the screen”.
- In the main window, click “Read My Screen” on [Home](app:home), or press {key:hk_cmdk} and search for “Read My Screen”. In this case she reads the front-most window **behind** the main window.

Each press sends one request to your model. When a window cannot be read, the reason appears on screen and no request is sent.

### Hold to talk and ask directly

Hold {key:hk_ptt} and ask about something on the screen, such as “What does this button do?” or “How do I export this as a PDF?”. She reads your front window; you do not need to say “look at the screen”. For “What time is it?” or “Tell me a joke” she answers at once and reads no window. If she misses that you mean the screen, she looks by herself, and that answer takes a little longer. When she mentions a button, she draws a box around it. The box disappears about 6 seconds after she finishes.

### Ask about selected text

1. Select some text and press {key:hk_sel}.
2. The input box opens and shows what you selected.
3. Click “Explain”, “Translate”, “Fix Errors”, “Remember” or “Remind”, or type your own question.

When nothing is selected, the text on the clipboard is used. At most 7900 characters are taken at once. The rest is cut off.

### Type a question about an app

Name the app in the chat, for example “Look at my Notes window and make me an outline”. If you only say “look at my screen”, she does not know which window you mean.

### Let her guide you step by step

Say “Walk me through changing the font size to 24”. She boxes the place to click and waits for **you to click it yourself**. When you get it right, she points to the next step. She does not click for you. To have her do it, use [Computer Control](../tasks/computer-use.en.md).

To stop, say or type “stop”.

## Let her look at screenshots

Some windows give no text or buttons to read, such as some games and videos. For these she needs a screenshot:

1. Turn on [Attach Screenshots](app:features/shot).
2. On a Mac, grant the “Screen Recording” permission.

Then press {key:hk_look} as usual. When there is no text to read, she looks at a screenshot instead. When the model you chose cannot see pictures, the model for background work looks at the screenshot first, which sends one more request.

To ask while she looks, press {key:hk_quick}, turn on “Attach Current Window” and ask. She reads the same window as with {key:hk_look}. When the window cannot be read, the message is not sent, the reason appears below the input box, and what you typed stays.

This switch covers every time you ask her to look: the hotkeys, asking her in chat to look at a window, and having her [control the computer](../tasks/computer-use.en.md). When it is off, she reads only text and buttons. Screenshots she takes by herself in the background are a separate switch, in [Screen Awareness](screen-awareness.en.md).

> [!WARNING]
> Turning off “Attach Screenshots” asks you first. Once you confirm, the activity summaries and memories made from screenshots are deleted, and all screen observation records and the daily and weekly reports that used them are deleted too. This cannot be undone.

A screenshot holds one window, not the whole screen. The limit is 1500 screenshots in 24 hours. With Screen Awareness on, its background screenshots count too. When text can be read, no screenshot is taken and nothing is counted. Screenshots for looking at a window in chat and for controlling the computer do not count.

Looking at screenshots needs a model that can see pictures. The model you chose looks at them itself when it can; otherwise the “Model for Background Work” does, and that one must see pictures. With a compatible API, “Image Input” under “Model › More” in [Settings › AI Engine](app:settings/kernel) must be on; with Ollama the app turns it on by itself.

## What she cannot read

| Case | Can she use it? |
| --- | --- |
| Buttons and page structure in a browser | No, and she cannot draw boxes there |
| Selected text and page screenshots in a browser | Only in Chrome (and Edge on Windows). Selected text needs Screen Awareness on; page screenshots need “Attach Screenshots” on. From other browsers, copy the text and paste it to her |
| Chat apps such as WeChat, QQ and Telegram, password managers, some banking and payment sites | On the Exclusion List by default |
| Private windows, password fields | Never read |

## When she looks

- She does not look by herself. She looks once only when you use one of the ways above. When you hold to talk, **she reads the front window only if what you say is about the screen**, even while she is hidden.
- Content copied from a password manager is not read.
- Email addresses, phone numbers and keys in the window are masked before they are sent to the model, and so are those in text you select and send yourself. **Text in screenshots is not masked.**
- Screenshots are stored on your computer. Pictures stay 2 hours, and the text recognized from them stays 24 hours.
- There is no extra charge. It counts as usage of the model you chose.

How it differs from the other features:

| Feature | When she looks | Does she act? |
| --- | --- | --- |
| **Read My Screen** | The one time you ask | No, she only draws boxes |
| [Screen Awareness](screen-awareness.en.md) | All the time, in the background | No |
| [Live Desktop Collaboration](screen-live.en.md) | From when you start sharing until you end it | Can |
| [Computer Control](../tasks/computer-use.en.md) | When you ask her to act | Yes |

## Common questions

**Nothing happens when I press {key:hk_look}**: check in [Features › Read My Screen](app:features/hk_look) whether the key was changed or is taken by another program.

**It says “Read My Screen didn’t finish”**: the reason follows.

| It says | What to do |
| --- | --- |
| No usable front window found | The front app has no open window. Click the window you want her to see and try again |
| Allow Accessibility, or turn on “Attach Screenshots” | Grant “Accessibility” as in step 3 of “Turn it on” above, or turn on [Attach Screenshots](app:features/shot) |
| A browser window needs “Attach Screenshots” on | Turn on [Attach Screenshots](app:features/shot) |
| The front window is on the exclusion list | This app is on the [Exclusion List](../privacy/filters.en.md) |
| The front window is a private browser window | Private windows are never read |
| The screen is locked or asleep, Read My Screen is off, or its settings just changed | Unlock the screen and turn on Read My Screen. If you just changed a setting, wait a few seconds and try again. While she is hidden, or in Do Not Disturb, the window you ask about is still read but not added to the screen records |
| Secure input is on | You are typing a password. Leave the password field and try again |
| Couldn’t tell whether this browser window is private | In Chrome (and Edge on Windows): on the Mac allow “Automation (Browser)” first, then bring the window you want read to the front, or right behind this app’s window, and try again. In other browsers, copy the text and paste it to her |

**She says she cannot see the window**: the window has no text she can read. Turn on [Attach Screenshots](app:features/shot) and try again.

**She cannot point to a place**: first check whether it is a browser, then whether “Accessibility” is granted on the Mac.

**It is on but does nothing**: right-click the app icon and choose “Restart Background Service and Operator”.

## Next

- [Quick Input](../her/quick-input.en.md): type a question to her and attach the window.
- [Exclusion List and Redaction](../privacy/filters.en.md): which apps she may not see.
- [Computer Control](../tasks/computer-use.en.md): let her click for you.

<!-- web -->

## Use a model you host yourself

Read My Screen needs no separate service. Reading text, looking at screenshots, drawing boxes and guiding step by step use the same model as chat. When it cannot see pictures, the [Model for Background Work](app:settings/kernel/background) looks at the screenshots.

- Reading text, drawing boxes and guiding step by step: a text model that supports tool calls is enough.
- Looking at screenshots: the chat model or the model for background work must be able to see pictures, and “Image Input” must be on.

For how to connect a local model, see [AI Chat › Host your own model service](../talk/ai-chat.en.md). To keep content on your computer, connect the AI engine to Ollama or LM Studio on this machine, and make sure “Model for Background Work” is “Same as AI Engine” or also points to this machine: window text and screenshots are then processed only here.
