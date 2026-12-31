---
id: review
group: sense
title: Recap and Projects: Her Record of Your Day
order: 6
plugin: screen_awareness
target: {"page":"memory"}
related: memory, screen-awareness, daily-brief, coding-sessions, local-data
---

Besides “Profile”, the [Memory](app:memory) page has two more tabs. “Recap” holds the segments the Operator organized from what she saw on your screen. “Projects” holds your work, sorted by her. Both stay empty until you turn on the features they need. For “Profile”, see [Memory](../talk/memory.en.md).

## Which features to turn on

| Tab | Turn on |
| --- | --- |
| [Recap](app:memory/activity) | [Screen Awareness](app:features/plugins.screen_awareness), and at least one option under it, such as [Read Text on Screen](app:features/wintext) |
| [Projects](app:memory/projects) | Turn on “Auto Record” at the top of Memory and [Daily Report](app:features/plugins.daily_brief). To organize new agent sessions, also turn on [Screen Awareness](app:features/plugins.screen_awareness) and [Agent Sessions](app:features/plugins.coding_sessions) |

Turning off “Auto Record” pauses automatic memory and project updates. **Screen Awareness still records activity and writes segments.** To stop background observation, turn off [Screen Awareness](app:features/plugins.screen_awareness). Both switches leave existing records in place.

Organizing uses the model you chose. It costs a little usage and is subject to the [daily limit](../basics/usage-cap.en.md).

## Recap

On the left, choose which kind to see:

| Kind | What it is |
| --- | --- |
| Segments | One piece she writes every ten minutes, saying what you were doing and how far you got |
| Observations | The original text she read at the time, not yet organized |

The middle is in time order, in groups of 10 minutes.

- **Find something**: type a few words in the search box and press Return.
- **See older ones**: scroll to the bottom and click “Load Earlier Records”.
- **See the latest**: click “Refresh”. She organizes once every ten minutes, so what you just did takes a while to appear.

### Read the whole text

Click a segment to read all of it on the right. To see the text or screenshots she read at the time, switch to “Observations” on the left and find the entries of the same time. If the text is long, click “Continue Reading”.

If you see “This source has expired, been excluded or can’t be read”, the original may have expired or your exclusion list or permissions may block access. A segment can remain available after the original expires.

### If something is wrong

“Recap” can only be viewed. It cannot be edited, and a single entry cannot be deleted. To remove one, clear the records of that period. See “Delete” below. If a **memory** taken from the screen is wrong, edit it in [Profile](app:memory).

## Projects

The left side lists your work by project, the latest first, and you can search it. It comes from your Claude Code and Codex sessions and from the daily reports.

Open a project to see how far each day got, the next step and every related session. Click “View in Daily Report ›” to see that session in the [Daily Report](app:overview).

This page can only be viewed. It cannot be edited, and a single project cannot be deleted.

## How long it is kept

| Content | Kept for |
| --- | --- |
| Segments | Up to 30 days, or shorter when [History Retention](app:settings/privacy/archive) is set shorter |
| Text in observations | 24 hours |
| Screenshots | 2 hours |
| Sessions in Projects | Until you delete them |
| Daily progress in Projects | The same as segments |

For how long other records are kept, see [Local Data](../privacy/local-data.en.md).

## Delete

> [!WARNING]
> Nothing below can be restored once deleted.

| Where | What is deleted | Projects |
| --- | --- | --- |
| [Clear Recent Observations](app:features/delrecent), choosing 15 minutes, 1 hour or today | Segments and observations of that period, memories taken from them, and the daily and weekly reports that used them. Other daily and weekly reports stay | Sessions are kept; the daily progress goes with its reports |
| [Clear Activity Records](app:features/delact) | All segments and observations, memories taken from them, every daily and weekly report, and the steps of all chat turns | Sessions are kept; the daily progress is deleted |
| Turning off [Agent Sessions](app:features/plugins.coding_sessions) | Session content recorded by the app, reports that used it, and all raw screen records and screenshots. Segments based solely on screen activity stay available | Sessions and progress based on them are deleted |
| Turning off a Screen Awareness option such as [Read Text on Screen](app:features/wintext) | All raw screen records and screenshots, plus segments, derived memories, daily reports and weekly reports that used that option | Sessions stay. Progress based on that option is deleted |
| [Delete All Local Data](app:settings/privacy/delall) | Everything, conversations and memories included | Deleted |

Clearing activity records also takes back the replies that read observations. The words in the chat bubbles stay. But their step text on the Tasks and diagnostics pages, and the titles, instructions and results of the background tasks they sent, are emptied. Unfinished tasks stop, and what they delivered is hidden and says “This version was withdrawn”. Clearing recent observations takes back only replies of that period that are still running and read observations.

The left side of “Recap” shows what she takes you to be doing. Click the icon in the “Activity” row to pick what you are really doing in the window you used before this app, for one hour; click “Deny” in the “Task” row to drop a task she guessed wrong; click “Clear” in the “Context” row to clear the window, window text, web page and selected text she holds. None of them deletes observation records or daily reports.

To stop her from recording an app, add it to the [Exclusion List](../privacy/filters.en.md).

## Common questions

**It says “No work segments organized yet”**: first look in “Observations” for content. If there is some, wait a little longer. If there is none, check the options under Screen Awareness. With only Screen Awareness on and everything else off, this stays empty.

**It says “No readable screen observations right now”**: nothing was read in the last 24 hours. Check whether she is hidden or in Do Not Disturb, or whether the app is on the Exclusion List.

**Projects is empty**: after all three features are on, do some work with Claude Code or Codex, then stop and wait for her to organize it. Work done only in ordinary apps appears once that day’s report is written.

**I cleared activity records and the projects are still there**: coding-session records are stored separately. To delete them, follow the table above.
