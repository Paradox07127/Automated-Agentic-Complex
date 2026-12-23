---
id: main-window
group: start
title: The main window
order: 5
target: {"page":"home"}
related: first-steps, menu-icon, settings-search, hotkeys, bubble
---

The main window holds every page and setting. It opens on [Home](app:home): in the middle is what she is doing now, and the buttons around it lead to each page.

Left-click the app's icon in the menu bar (on Windows, at the bottom right of the taskbar), then click **Open App** to open it.

![Home: four large buttons on the left, a disc in the middle saying what she is doing, two columns of small buttons on the right, and Chat and Daily Report below](../../images/main-window-home.webp)

## The disc in the middle

The disc says what she is doing and how she feels. When something is waiting for you, the first item shows right here:

| Waiting for you | Buttons on the disc |
| --- | --- |
| Approve an action | **Details**, **Deny**, **Approve**. If it matches a dangerous rule, confirm it with one more mouse click |
| Answer her question | With a single question of at most three options, click an option; otherwise click **Go to Answer** |
| Review a result | **Go to Review** |

The pending count below it says how many items there are in all; click it to see them all.

The banner near the disc takes turns showing the next reminder and today's latest delivery; click it to open that item.

## The four large buttons on the left

| Button | What it opens |
| --- | --- |
| Operator | Her motions, appearance, voice and profile |
| Chat | Typing with her, and earlier chats |
| Memory | What she remembers |
| Tasks | The tasks and schedules you gave her |

A lock on a button means its feature is off. Clicking it takes you to that feature's switch; once the feature is on, the lock goes away.

While Tasks & Schedules is off and Daily Report is on, the **Tasks** button opens Daily Report.

## The small buttons on the right

Scroll, or drag while holding the mouse button, to see the further buttons below. Locked ones come last; clicking one takes you to turn its feature on as well. A grey button cannot be used right now; rest the mouse on it to see why.

| Button | What happens |
| --- | --- |
| Search | Opens search, the same as pressing {key:hk_cmdk} |
| Quick Input | Opens the [input box](../her/quick-input.md) next to her |
| Read My Screen | She takes one look at the window behind the main window; see [Read My Screen](../sense/screen-reading.md) |
| Stop Voice | She stops talking at once |
| Scheduled | The schedule list on the [Tasks](app:tasks/sched) page |
| Profile | What she knows about you, on the [Memory](app:memory/about) page. A red dot means something is waiting for your confirmation |
| Recap | The activity record on the [Memory](app:memory/activity) page |
| Appearance, Motions, Dance | The matching part of the [Operator](app:character/look) page |
| Activity, Time | The matching part of Daily Report |
| Features | The [Features](app:features) page, where you turn every feature on and off |
| Privacy | [Settings › Privacy & Data](app:settings/privacy) |

With [Developer Mode](../basics/developer-mode.md) on, **Diagnostics**, **Chat Turns**, **Logs** and **Pipeline** appear here as well.

## The top row

The three icons at the top left are **Settings**, **Notices** and **Mailbox**. A red dot means there is something you have not seen; see [Notices, manual, Mailbox and updates](../basics/news.md).

The labels in the middle tell you whether each part works:

| Label | What it is | Clicking it |
| --- | --- | --- |
| Service | The Background Service; chats, memories and tasks all run on it | Opens Diagnostics, only in Developer Mode |
| Operator | Her on your desktop | The same |
| Voice | Her voice | Goes to [Features › Voice](app:features/tts) |
| Motion Generation, Video Motion Capture | Appear only when that feature is on | Goes to that feature's service settings |

A check mark means it works. **Starting** or **Waiting to Restart** goes away in a few seconds. On **Error** or **Not Running**, open **Troubleshooting** in the **Notices** window to see why.

The time and date are at the top right.

## The bottom row

- **Operator card**: shows her name, the current app and her appearance; click it to open the **Operator** page.
- **Open Chat**: goes to the Chat page.
- **Daily Report**: today's summary. Locked while the feature is off; click it to turn it on.
- **Red power button**: quits the whole app.

> [!WARNING]
> Clicking **Quit** in the power button's confirmation stops the Background Service and her on your desktop together, and unfinished tasks are interrupted. To only put the window away, click ✕ at the top right.

## Changing pages and going Home

- Click the round back button at the top left, or press Esc, to go up one level; keep going back to reach Home.
- Press ⌘0 (on Windows, Ctrl+0) to go straight Home.
- Click the page title to list every page, and pick one to go there.
- Press Q and E to switch between the tabs of a page.

## What search finds

Press {key:hk_cmdk} anywhere in the main window.

| Kind | Examples |
| --- | --- |
| Pages and places in them | Scheduled, Profile, Video Motion Capture |
| Your own content | Tasks, chats, memories, delivered files; up to 5 of each |
| Features | Turn On or Turn Off directly |
| Settings and the manual | Type a name or a related word |
| Actions | Quick Input, Do Not Disturb for 30 Min (End DND while it is on), Assign Task, Stop Voice Output |
| Ask her directly | Sends what you typed to her, or assigns it as a task |

How to choose and run them, see [Search and restore defaults](../basics/settings-search.md).

## What closing the window does

Clicking ✕ only puts the main window away. She stays on your desktop, reminders and tasks go on as usual, and text you have not sent is kept. Open it again from the app's icon.
