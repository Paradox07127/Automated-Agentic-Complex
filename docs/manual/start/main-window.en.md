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

![Home: four large buttons on the left, a disc in the middle saying what she is doing, two columns of small buttons on the right, and Quick Input and Daily Report below](../../images/main-window-home.webp)

## The disc in the middle

The disc says what she is doing and how she feels. When something is waiting for you, the first item shows right here:

| Waiting for you | Buttons on the disc |
| --- | --- |
| Approve an action | **Details**, **Deny**, **Approve**. If it matches a dangerous rule, confirm it with one more press |
| Answer her question | With a single question of at most three options, click an option; otherwise click **Answer** |

The pending count below it says how many items there are in all; click it to see them all.

The banner near the disc takes turns showing the next reminder and today's latest delivery; click it to open that item.

## The four large buttons on the left

| Button | What it opens |
| --- | --- |
| Operator | Her motions, appearance, voice and profile |
| Chat | Typing with her, and earlier chats |
| Features | The [Features](app:features) page, where you turn every feature on and off. A red dot at its top right means you have not seen that page's introduction yet |
| Memory | What she remembers |

A lock on a button means its feature is off. Clicking it takes you to that feature's switch; once the feature is on, the lock goes away.

## The small buttons on the right

Only the features you use are here: turn a feature off on the [Features](app:features) page and its button disappears; turn it on and the button comes back. With many buttons, scroll, or drag while holding the mouse button, to see the ones below.

| Button | What happens |
| --- | --- |
| Search | Opens search, the same as pressing {key:hk_cmdk}. Places without a button are found here too, such as Profile, Privacy and Activity |
| Tasks | The [Tasks](app:tasks) page: the tasks and schedules you gave her |
| DND | Quiet for 30 minutes. While it is on, this button is **End DND** |
| Appearance, Motions, Voice, Dance | The matching part of the [Operator](app:character/look) page |
| Stop Voice | She stops talking at once |
| Scheduled | Your reminders and scheduled tasks on the [Tasks](app:tasks/sched) page |
| Recap | The activity record on the [Memory](app:memory/activity) page |
| Read My Screen | She takes one look at the window behind the main window; see [Read My Screen](../sense/screen-reading.en.md) |
| Collaborate | Starts using the computer together with her. While it runs, the button ends it |
| Cards | Starts a card game on the desktop |

With [Developer Mode](../basics/developer-mode.en.md) on, **Diagnostics** appears here as well.

## The top row

The three icons at the top left are **Settings**, **Notices** and **Mailbox**. A red dot means there is something you have not seen; see [Notices, manual, Mailbox and updates](../basics/news.en.md).

The labels in the middle tell you whether each part works:

| Label | What it is | Clicking it |
| --- | --- | --- |
| AI Engine | Appears only when AI Chat is on but the engine cannot answer right now, and says why | Goes to [Settings › AI Engine](app:settings/kernel) |
| Service | The Background Service; chats, memories and tasks all run on it | Opens Diagnostics: what runs, what was spent, recent errors |
| Operator | Her on your desktop | The same |
| Voice | Her voice | Goes to [Features › Voice](app:features/tts) |
| Motion Generation, Video Motion Capture | Appear only when that feature is on, and not while it uses the app's built-in service | Goes to that feature's service settings |
| Screen Awareness | Whether she is watching the window you use. It says **Off** when the feature is off, and pauses during Do Not Disturb | Goes to its switch |

A check mark means it works. **Starting** or **Waiting to Restart** goes away in a few seconds. On **Error** or **Not Running**, open **Troubleshooting** in the **Notices** window to see why.

The time and date are at the top right.

## The bottom row

- **Operator card**: shows her name, the current app (not while she is hidden) and her appearance; click it to open her **Persona**.
- **Quick Input**: opens the [input box](../her/quick-input.en.md) next to her.
- **Daily Report**: today's summary.
- **Red power button**: quits the whole app.

> [!WARNING]
> Clicking **Quit** in the power button's confirmation stops the Background Service and her on your desktop together, and unfinished tasks are interrupted. To only put the window away, click ✕ at the top right.

## Changing pages and going Home

- Click the round back button at the top left, or press Esc, to go up one level; keep going back to reach Home.
- Press {key:hk_page_home} to go straight Home.
- Click the page title to list every page, and pick one to go there.
- Press Q and E to switch between the tabs of a page.

## What search finds

Press {key:hk_cmdk} anywhere in the main window.

| Kind | Examples |
| --- | --- |
| Pages and places in them | Scheduled, Profile, Video Motion Capture |
| Your own content | Tasks, chats, memories, delivered files; up to 5 of each |
| Features | Turn On or Turn Off directly. Turn Off comes last, or first when you type “off” too |
| Settings and the manual | Type a name or a related word |
| Actions | Quick Input, Do Not Disturb for 30 Min (End Do Not Disturb while it is on), Assign Task, Stop Voice Output, Cards |
| Ask her directly | Sends what you typed to her, or assigns it as a task |

How to choose and run them, see [Search and restore defaults](../basics/settings-search.en.md).

## What closing the window does

Clicking ✕ only puts the main window away. She stays on your desktop, reminders and tasks go on as usual, and text you have not sent is kept. Open it again from the app's icon.
