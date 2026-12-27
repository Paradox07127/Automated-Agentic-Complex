---
id: computer-use
group: tasks
title: Computer Control
order: 2
plugin: computer_use
target: {"page":"features","item":"plugins.computer_use"}
related: dispatch-tasks, screen-reading, screen-live, filters, permissions
---

Let the Operator click, type and scroll in app windows for you. The switch is in [Features › Computer Control](app:features/plugins.computer_use). It is off by default.

> [!WARNING]
> Turning on this switch counts as your consent. After that, when you ask her in chat to do something, she reads windows, clicks and types right away. She does not ask you for each window. A card asks first only for a step that cannot be undone and that you did not ask for. Add apps you do not want her to touch to the [Exclusion List](../privacy/filters.en.md) first.

**How to stop her**: click “Stop” on the “Computer Control in Progress” banner, and this run is dropped. You can also type or say “stop”. If you say something else while she is at work in a window, she answers you separately and the work goes on; when you change your mind or want to do it yourself, she adjusts or stops once she has read it. If you use the keyboard or mouse yourself, she also stops what she is doing.

## Turn it on

1. First turn on either of these two: [AI Chat](app:features/plugins.light_ai) or [Live Desktop Collaboration](app:features/plugins.screen_live).
2. In [Features › Computer Control](app:features/plugins.computer_use), turn on the switch and wait a few seconds. If “Attach Screenshots” is still off, a card asks whether to turn it on too.
3. On a Mac, go to [System Permissions](app:settings/privacy/perms) and grant two permissions. For the steps, see [Features and System Permissions](../start/permissions.en.md). Windows does not need them.

| Permission | What it is for |
| --- | --- |
| Accessibility | Reads controls and text in the window, and clicks and types for you |
| Screen Recording | Captures the target window as a picture |

To let her see the picture, also turn on [Attach Screenshots](app:features/shot). It is the same switch as for Read My Screen. When it is off, she reads only buttons and text.

## Ask her to do something

Open the app you want her to use first, then say in chat:

- “Create a new note in Notes titled ‘Weekly Meeting’”
- “Make the selected line bold in TextEdit”
- On Windows: “Start a new line in Notepad and type ‘Weekly Meeting’”
- “Walk me through it step by step, don’t do it yourself”: she only points, and waits for you to click

Say which app, and what counts as done. If there are two windows that look the same, also say which one.

Once she starts, “Computer Control in Progress” appears at the top of the main window.

## How she works

1. She reads the buttons and text in the window. Only when that is not enough does she take a screenshot (“Attach Screenshots” must be on).
2. She does one action.
3. She reads the window again, checks the result, and then decides the next step.

She can press buttons, fill in text, select text, click, right-click, double-click, drag, scroll and press shortcuts. There is no limit on steps or time: she goes on until the job is done. To end it early, click “Stop”. Only one job at a time can control the computer.

Before a step that sends, pays, deletes or gives someone access, when you did not ask for it, a card shows the app and the button. She goes on only if you allow it. If you already asked for it, such as “fill it in and click Send”, she does not ask again. That covers one time: if you say “go on” after she sent it, she asks before she sends once more. She also asks before she repeats a step whose result never came back. If the amount, the recipient or the text to send changes after you allowed a step, she does not do it and asks you again. Things that change by themselves, such as a clock or an unread count, do not matter. When she cannot tell right now whether a step can be taken back, she also asks first, and the card says so.

The card says what it is done to: which file, to whom, dropped where. Addresses and numbers are masked, with a note that says whether it is the one you named.

To check every step, say “ask me before each step”. She then asks you in the chat before each step and waits for your answer, until you say she need not ask.

> [!NOTE]
> She scrolls, types and selects right away. Before she clicks another button, she judges from it and the words around it what it will do, which takes a second or two more the first time. She may not recognize a button that is only a picture, so make the last click yourself when it matters.

## What she does not touch

| Not touched | Details |
| --- | --- |
| Browsers | She skips recognized private windows, sites on the Exclusion List and pages whose address she cannot read. If she can read the address but cannot tell whether the window is private, she may read and act on that page |
| Apps and titles on the Exclusion List | See [Exclusion List and Redaction](../privacy/filters.en.md) |
| Password fields | Not read and not filled in. While you are typing a password, she stops completely |
| System permission, sign-in and password dialogs | You handle these yourself |
| Her own windows | Including the main window and settings |
| A locked screen | Ask her again after you unlock |

Shortcuts that quit or switch apps or open system search are also blocked, such as ⌘Q and ⌘Tab, and on Windows Alt+F4, Alt+Tab and the Windows key.

## When you move the mouse or use the keyboard

She stops the current action right away and waits until you stop. Then she looks at the window again and decides whether to go on. If you interrupt her three times in a row, the job ends and the window is yours.

Some actions give no sign of whether they worked, such as clicking save on a slow network. She **does not repeat these by herself**, so nothing is sent twice. Check the result first, and tell her again if it needs to be redone.

## How it differs from other features

| What you want | What to use |
| --- | --- |
| Let her look at a window without acting | [Read My Screen](../sense/screen-reading.en.md) |
| Let her click for you in chat | Computer Control |
| Talk while she watches the screen, and do a series of steps | [Live Desktop Collaboration](../sense/screen-live.en.md), with OpenAI’s real-time model or the chat model, billed by usage. For her to act there, this switch must also be on |
| Sort files or write a report in the background | [Tasks & Schedules](dispatch-tasks.en.md). Tasks she runs by herself in the background cannot control your desktop. Tasks handed to Claude Code or Codex can, with Computer Control on; no card asks before a step you did not ask for, such as send or pay: that agent judges it itself |

## Data and cost

> [!WARNING]
> Text and screenshots from the window are sent to the model you use. Keys, email addresses and phone numbers in the text are masked, **but screenshots are not**. Before she acts, put away anything you do not want the model to see.

Each step asks the model once, and screenshots cost more than text, so this costs more than chatting. A text-only model also works, but she stops on screens that offer no button information and only a picture. The same happens when “Attach Screenshots” is off. She tells you which switch to turn on.

## Common questions

| Message | What to do |
| --- | --- |
| Computer Control is off, so nothing can be done for you | Turn on the switch, wait a few seconds and ask again |
| Accessibility permission is not granted | Allow it in System Settings. See [Features and System Permissions](../start/permissions.en.md) |
| Input monitoring is not ready, so nothing was done | Check the Accessibility or Input Monitoring permission. She acts only when she can notice that you use the keyboard or mouse |
| More than one app matches, or it is not running | Open that app first, and say its full name |
| This app is excluded | Remove it from the Exclusion List, or use another app |
| Another window covers the target, or it cannot be checked | Move the window that covers it |
| The screen is locked; windows are not read or acted on | Unlock, then ask again |
| Finish composing your text first | Finish choosing in the input method, or press Esc to cancel |
| Wait for the other desktop task to finish | Wait for it to finish, or click “Stop” |

**Does she go on after I click “Stop”**: no, not unless you ask her again. Steps already done are not undone.

**She says it is done, but it is not**: tell her what is wrong. When the app gives no result, she can also misread it.

**Using an external AI engine**: Claude Code, Codex and ACP agents can all act. One that cannot see images works from the buttons and text only.
