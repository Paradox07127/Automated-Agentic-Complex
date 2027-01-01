---
id: bubble
group: her
title: The bubbles and icons beside her
order: 12
target: {"page":"settings","group":"desktop","item":"beh.bubble"}
related: quick-input, notifications, reminders, dispatch-tasks, hide
---

What the Operator says, reminders and things waiting for your approval all appear in a bubble beside her. Next to it are her face, which tells her mood or that she is thinking or busy, and a column of small icons for what is waiting for you. Move the mouse onto her and it also lists what is going on. Both are on by default.

## Bubbles

A bubble shows one thing at a time; the rest wait in line. A short one stays 4 seconds, a long one at most 15 seconds, then it closes by itself: a line of colour runs round its edge, and its time is up when the lap is complete. It does not close while the mouse is over it. While she is speaking, it also waits until she finishes.

A line she says aloud has a row of bars under its words. While the bars move, she is speaking; while they are still, her voice has not started yet or has ended.

Move the mouse over a bubble to show its buttons:

| Button | What it does |
| --- | --- |
| Reply | The bubble opens out into the chat panel, to go on from this line |
| Stop | Appears while she is thinking or speaking. Stops the answer and the voice |
| Helpful, Show fewer like this | Appear only on things she says on her own. Tell her whether you want to hear this kind of thing |
| ✕ | Closes it at once |

Sometimes her thought comes with a suggestion below it. Clicking it is the same as sending her that line.

When an answer fails, the bubble shows **Error**, the reason and a button for the next step. For a line you sent from Quick Input, **Retry** shows when sending it again can work. When it cannot, the button takes you to the fix, such as **Check the API Key**. Click **View Details** to read the full explanation on the Chat page.

## Notices and cards

| What appears | What you can do |
| --- | --- |
| Reminder | Click ✕ and the reminder counts as done. Click **Snooze 15 Min** to be reminded again later |
| Completed | A task you gave to Claude Code or Codex is finished. Click **Open** to see the result. When she finished something in the background herself, she tells you, and the result is on the [Tasks](app:tasks/done) page |
| Error | Click **View Details** to see which task it was and why |
| Cost | Appears when you get close to the daily limit. Click **Adjust Limit** |
| Voice | Appears when there is no microphone permission or a voice model is missing. Use the button on it |
| Awaiting Approval | Read what she wants to do, then click **Approve** or **Deny** |

An approval card shows the action and where it runs. It does not close by itself like a bubble: for what she does herself it waits until you answer. Only a card from Claude Code in your own terminal shows the time left; when it runs out, the terminal asks you instead. Click **Collapse** to put it into the icons; click the **Awaiting Approval** icon to open it again.

> [!WARNING]
> An action marked in red with **Matches a danger rule** can delete or change your files. Make sure you understand the command before you approve it. These take two presses.

When she has a question for you during a task, she asks it in the chat, and an icon beside her shows that something waits for you. Answer in the chat, or open the main window and choose on the dial on the [Home](app:home) page.

For approving tasks and their results, see [Tasks & Schedules](../tasks/dispatch-tasks.en.md).

## The chat panel

One short line shows in the small bubble. When her text does not fit there, or she says another line while the last one still shows, the bubble opens out in place into the chat panel. It keeps your last few lines, 12 at most; scroll up for the earlier ones. Drag it by its title bar.

To go on, click **Reply** or press {key:hk_quick}: an input box takes the button's place. Press Esc and the button comes back; the panel closes by itself a few seconds later. Click **End** and it closes at once; this also stops what she is saying, and the next chat panel starts empty.

You can select what she said and copy it with ⌘C (Ctrl+C on Windows); while words are selected the panel does not close by itself. A file dropped on the panel does the same as one [dropped on her](drop-file.en.md).

Click ✕ to close it at once. While the input box is open and you are not typing or speaking, the mouse is not over it and she has finished answering, it closes by itself after 30 seconds. Closing it loses nothing: the whole conversation is on the [Chat](app:chat) page.

## The Mood Bubble

When her mood or what she is doing changes, a small bubble with a face pops up over her head and goes away by itself after a few seconds:

- As she speaks, it shows the mood of what she says, together with the look on her face.
- It pops up once when she starts thinking, starts working, finishes, or fails. The thinking bubble stays until she is done thinking.
- It pops up when she has a thought of her own, when something new waits for you, or when a reminder is due.
- It pops up once when her mood gets better or worse, and when she gets over a low mood. It does not when she only goes between calm, lively and lazy.
- When you play cards with her, it follows the game.

The Mood Bubble is only for you to see: it takes no clicks and never blocks the mouse. It does not appear while she is hidden, dancing or following a video live, or when there is no room over her head.

## Visiting Dragons

While an Operator who draws with a brush is on the desktop, one of the silly dragons she draws now and then hops in at a bottom corner of the screen, stays a little while and leaves by itself. Click it and it runs off at once.

They come hours apart, and not while she is hidden, busy, dancing or playing cards, nor during Do Not Disturb, a meeting or a full-screen app.

## The icons beside her

At the top is her face: her mood, or that she is thinking or busy. Hold the mouse over it to read what she is doing, whether Do Not Disturb or mute is on, the round and the minutes left in a focus session, the step her task has reached, the background tasks and the GPU load. When there is a task, click her face to open Tasks. Below it come, in this order, what waits for you, the microphone or a collaboration, and the eye while she looks at your screen. Hold the mouse over her for a moment and what is going on fades in beside her face; move it away and that fades out.

She has eight moods: low, a bit low, calm, pleased, happy, delighted, lively and lazy. Each has a face of its own; hold the mouse over it to read which one it is and, for half an hour, what brought it about when that was a pat, a gift, the end of a task or the like. When she is low, she herself looks sad for only about a minute; after that this icon tells you that she is not over it yet. The disc on Home says it too.

### What is going on

These show only while the mouse is on her or on this column; the eye alone always shows. There are at most three icons, the most important nearest to her. The rest are counted beside the last icon as “+” and a number; hold the mouse over it to read them all. There is no icon when nothing in particular goes on.

The order, from her outwards:

| Icon | Meaning |
| --- | --- |
| In blue: three dots, a file, a pencil, a globe, a hand, a gear and others | She is answering you: thinking, reading or editing files, searching the web, using the computer, changing a setting and so on. With a plan, the text names the task and its step, and a click opens Tasks |
| Speaker | She is speaking. It appears only while the [Chat Bubble](app:settings/desktop/beh.bubble) is off; otherwise the bars in the bubble show it |
| Task board | Her background tasks. The text names each task and what it does now; click it to open Tasks |
| The Claude Code or Codex logo | That agent has sessions at work; the text tells how many |
| Figure with a plus, film, shield, download arrow | Creating a motion, reading the motion in a video, checking that an action is safe, downloading components |
| White eye | She is looking at your window. Sitting, walking, having tea or playing cards has no icon: you see it on her |
| White stopwatch | The focus timer, with the minutes left and, with several rounds, which round it is or that a break runs. Click it to add 5 minutes |
| Bulb, newspaper, box, monitor, circling arrows | Thinking of something to tell you, preparing the Daily Brief, sorting memories, sorting screen notes, looking for repeated steps to save you |

When you ask her to look at the screen, the eye flashes. During Live Desktop Collaboration, its own icon tells what she does. While she dances or follows a video, the whole column is away. The eye does not tell whether [Screen Awareness](../sense/screen-awareness.en.md) is on; see the top of the home page for that.

### Waiting for you

| Icon | Meaning | Click it to |
| --- | --- | --- |
| Plug | Offline: the connection to the background service is lost | Wait for it to come back by itself. If it doesn't, click to open Diagnostics |
| Diamond with an exclamation mark | Some items wait for you; the menu bar shows the same number | Open the cards |
| Diamond with an exclamation mark (collaboration) | A collaboration step waits for you to confirm | Open the collaboration bar |
| Triangle with an exclamation mark | A task or action failed; rest the pointer on it to see why | Open the page that shows it and mark it as seen |
| Bell | A reminder is due and the bubble is not showing it | Open the reminders |
| Speech box | There are lines she said that you did not see | Show them again |

### Listening, collaborating or watching together

These always stay visible.

| Icon | Meaning | Click it to |
| --- | --- | --- |
| Microphone | Recording what you say | |
| Spinner, microphone or eye (while collaborating) | [Live Desktop Collaboration](../sense/screen-live.en.md) is on: a spinner while she answers, a microphone while she listens to you, an eye while she watches your screen | Open the collaboration bar |
| Film | She is [watching together](../sense/watch-together.en.md) the window you picked, or it is paused because the window is away | Open the Watch Together card, where you can end it |

## Buttons on hover

Hold the mouse over her for a moment and three buttons appear:

| Button | What it does |
| --- | --- |
| Chat | Opens the input box |
| Talk | Hold it and speak, release to send. You can also click it once: it listens and sends when you stop talking for a moment. Click again to send right away, or press Esc to cancel. It is grey without microphone permission; click it to go and grant permission |
| Show Screen | She reads the window in front of you once. It is grey while [Read My Screen](../sense/screen-reading.en.md) is off; click it to go and turn it on |

These buttons do not appear while she is walking, while the Quick Wheel is open, while [click-through](click-through.en.md) is on, or when they would cover the chat panel or a card beside her. During Live Desktop Collaboration, the third button becomes **Collaboration Bar**.

## When she is not on the desktop

When you hid her, or a full-screen app is in front, the icons hide too. Her answers to you become a line of captions at the top of the screen; when one is longer than five lines, click **Show All** to read all of it. Approval cards appear below the captions.

Completed tasks, errors and reminders then use system notifications. See [Notification delivery and Do Not Disturb](../basics/notifications.en.md).

## Make it the way you like

In **Desktop Overlays** in [Settings › Desktop](app:settings/desktop/beh.rail):

| Setting | Default | What happens when you turn it off or change it |
| --- | --- | --- |
| Status Icon | Always | **When Needed** puts her face away too, and shows icons only when something waits for you, failed, is due or unread, or while she records, looks at the screen or works with you; her face and what is going on fade in while the mouse is on her. **Off** hides the whole column |
| Mood Bubble | On | Off: no faces pop up over her head |
| Visiting Dragons | On | Off: the dragons no longer come |
| Speech Bubble | On | Off hides what she says and her thoughts. Reminders, approvals, errors and results still appear |
| Bubble Opacity | 90% | 60% to 100%. The icons change with it |
| Shortcut Hints on Hover | On | Off: no buttons appear when the mouse rests on her |

## Common questions

**A bubble covers something**: Hold the bubble and drag it away; it stays in its new place. To put it back, right-click the app icon in the menu bar (on Windows, at the bottom right of the taskbar) and choose **Reset Desktop Panels**.

**It disappeared before I could read it**: Look on the [Chat](app:chat) page. For what she said while you were away from the computer, click the speech box icon to show it again.

**She spoke, but there was no bubble**: Check whether **Speech Bubble** is off.
