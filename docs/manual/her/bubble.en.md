---
id: bubble
group: her
title: The bubbles and icons beside her
order: 11
target: {"page":"settings","group":"behavior","item":"beh.bubble"}
related: quick-input, notifications, reminders, dispatch-tasks, hide
---

What the Operator says, reminders and things waiting for your approval all appear in a bubble beside her. A column of small icons next to it tells you what she is doing and what is waiting for you. Both are on by default.

## Bubbles

A bubble shows one thing at a time; the rest wait in line. A short one stays 4 seconds, a long one at most 15 seconds, then it closes by itself. It does not close while the mouse is over it. While she is speaking, it also waits until she finishes.

Move the mouse over a bubble to show its buttons:

| Button | What it does |
| --- | --- |
| Reply | The bubble opens out into the chat panel, to go on from this line |
| Stop | Appears while she is thinking or speaking. Stops the answer and the voice |
| Helpful, Show fewer like this | Appear only on things she says on her own. Tell her whether you want to hear this kind of thing |
| ✕ | Closes it at once |

Sometimes her thought comes with a suggestion below it. Clicking it is the same as sending her that line.

When an answer fails, the bubble shows **Error**, the reason and a button for the next step. For a line you sent from Quick Input, **Retry** shows when sending it again can work. When it cannot, the button takes you to the fix, such as **Check API Key**. Click **View Details** to read the full explanation on the Chat page.

## Notices and cards

| What appears | What you can do |
| --- | --- |
| Reminder | Click ✕ and the reminder counts as done. Click **Snooze 15 Min** to be reminded again later |
| Completed | A task you gave to Claude Code or Codex is finished. Click **Open** to see the result. When she finished something in the background herself, she tells you, and the result is on the [Tasks](app:tasks/done) page |
| Error | Click **View Details** to see which task it was and why |
| Cost | Appears when you get close to the daily limit. Click **Adjust Limit** |
| Voice | Appears when there is no microphone permission or a voice model is missing. Use the button on it |
| Awaiting Approval | Read what she wants to do, then click **Approve** or **Deny** |

An approval card shows the action, where it runs and the time left. It does not close by itself like a bubble, but when the time runs out before you answer, the request expires. Click **Collapse** to put it into the icons; click the **Awaiting Approval** icon to open it again.

> [!WARNING]
> An action marked in red with **Matches a danger rule** can delete or change your files. Make sure you understand the command before you approve it. These take two presses.

When she has a question for you during a task, the icons show **A question waits for your answer**. Open the main window and answer on the dial on the [Home](app:home) page.

For approving tasks and their results, see [Dispatching tasks](../tasks/dispatch-tasks.md).

## The chat panel

One short line shows in the small bubble. When her text does not fit there, or she says another line while the last one still shows, the bubble opens out in place into the chat panel. It keeps your last few lines, 12 at most; scroll up for the earlier ones. Drag it by its title bar.

To go on, click **Reply** or press {key:hk_quick}: an input box takes the button's place. Click **End** or press Esc and the button comes back; the panel closes by itself a few seconds later. **End** also stops what she is saying, and the next chat panel starts empty.

Click ✕ to close it at once. While the input box is open and you are not typing or speaking, the mouse is not over it and she has finished answering, it closes by itself after 30 seconds. Closing it loses nothing: the whole conversation is on the [Chat](app:chat) page.

## The icons beside her

At the top is her mood. Below it come the things waiting for you, then the things she is doing. Hold the mouse over an icon to read what it means.

### Waiting for you

| Icon | Meaning | Click it to |
| --- | --- | --- |
| Plug | Offline: the connection to the background service is lost | Wait for it to come back by itself. If it doesn't, click to open Diagnostics |
| Diamond with an exclamation mark | Some items are awaiting approval | Open the cards |
| Diamond with an exclamation mark (collaboration) | A collaboration step waits for you to confirm | Open the collaboration bar |
| Triangle with an exclamation mark | A task or action failed | See it and mark it as seen |
| Bell | A reminder is due | Open the reminders |
| Speech box | There are lines she said that you did not see | Show them again |
| Report, sun, gift box | Today's Report, Good Morning, Birthday | Hear her say it |

### What she is doing

| Icon | Meaning | Click it to |
| --- | --- | --- |
| Moon | Do Not Disturb, in a meeting, or Observing Paused | End it |
| Crossed-out speaker | Muted | Turn the sound on |
| Microphone | Recording what you say | |
| Spinner | Thinking or working | Open the Tasks page |
| Eye | Observing the desktop. It flashes once right after she reads the screen | |
| Timer | Minutes left in the focus session | |
| Stack | How many tasks run in the background | |
| Spinner, microphone or eye (while collaborating) | [Live Desktop Collaboration](../sense/screen-live.md) is on: a spinner while she answers, a microphone while she listens to you, an eye while she watches your screen | Open the collaboration bar |
| Gauge | GPU load is high. The tooltip says whether another program uses it or the graphics quality is too high | |
| Check mark | She just finished something. It disappears after 8 seconds | Open the Tasks page |

When Tasks & Schedules is on, the icons also show **The Operator is on it** with the step the task has reached. Click it to see the details.

## Buttons on hover

Hold the mouse over her for a moment and three buttons appear. The icons move aside for a while:

| Button | What it does |
| --- | --- |
| Say something to the Operator | Opens the input box |
| Hold to talk | Hold it and speak, release to send. You can also click it once: it listens and sends when you stop talking for a moment. Click again to send right away, or press Esc to cancel. It is grey without microphone permission; click it to go and grant permission |
| Let the Operator see the screen | She reads the window in front of you once. It is grey while [Read My Screen](../sense/screen-reading.md) is off; click it to go and turn it on |

These buttons do not appear while she is walking, while the Quick Wheel is open, or while [click-through](click-through.md) is on. During Live Desktop Collaboration, the third button becomes **Collaboration bar**.

## When she is not on the desktop

When you hid her, or a full-screen app is in front, the icons hide too. Her answers to you become a line of captions at the top of the screen; when one is longer than five lines, click **Show All** to read all of it. Approval cards appear below the captions.

Completed tasks, errors and reminders then use system notifications. See [Notification delivery and Do Not Disturb](../basics/notifications.md).

## Make it the way you like

In **Desktop Overlays** in [Settings › Character & Desktop](app:settings/behavior/beh.rail):

| Setting | Default | What happens when you turn it off or change it |
| --- | --- | --- |
| Status Icon | On | Off hides the whole column of icons and **The Operator is on it** |
| Speech Bubble | On | Off hides what she says and her thoughts. Reminders, approvals, errors and results still appear |
| Bubble Opacity | 90% | 60% to 100%. The icons change with it |
| Shortcut Hints on Hover | On | Off: no buttons appear when the mouse rests on her |

## Common questions

**A bubble covers something**: Hold the bubble and drag it away; it stays in its new place. To put it back, right-click the app icon in the menu bar (on Windows, at the bottom right of the taskbar) and choose **Reset Desktop Panels**.

**It disappeared before I could read it**: Look on the [Chat](app:chat) page. For what she said while you were away from the computer, click the speech box icon to show it again.

**She spoke, but there was no bubble**: Check whether **Speech Bubble** is off.
