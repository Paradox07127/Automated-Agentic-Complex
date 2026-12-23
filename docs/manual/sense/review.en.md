---
id: review
group: sense
title: Recap and Projects: Her Record of Your Day
order: 6
plugin: screen_awareness
target: {"page":"memory"}
related: memory, screen-awareness, daily-brief, coding-sessions, local-data
---

Besides “Profile”, the [Memory](app:memory) page has two more tabs. “Recap” holds the segments the Operator organized from what she saw on your screen. “Projects” holds your work, sorted by her. Both stay empty until you turn on the features they need. For “Profile”, see [Memory](../talk/memory.md).

## Which features to turn on

| Tab | Turn on |
| --- | --- |
| [Recap](app:memory/activity) | [Screen Awareness](app:features/plugins.screen_awareness), and at least one option under it, such as [Read Window Text](app:features/wintext) |
| [Projects](app:memory/projects) | [Screen Awareness](app:features/plugins.screen_awareness), [Daily Report](app:features/plugins.daily_brief) and [Agent Sessions](app:features/plugins.coding_sessions), all three |

“Auto Record” at the top of the Memory page must be on too. While it is off, she organizes no new segments or projects.

Organizing uses the model you chose. It costs a little usage and is subject to the [daily limit](../basics/usage-cap.md).

## Recap

On the left, choose which kind to see:

| Kind | What it is |
| --- | --- |
| Segments | A short piece she organized, saying what you were doing and how far you got. Each is marked with a state such as “Working”, “Reading” or “Blocked” |
| Observations | The original text she read at the time, not yet organized |

The middle is in time order, in groups of 10 minutes.

- **Find something**: type a few words in the search box and press Return.
- **See older ones**: scroll to the bottom and click “Load Earlier Records”.
- **See the latest**: click “Refresh”. She organizes at most once every ten minutes, so what you just did takes a while to appear.

### See what she based it on

1. Click a segment.
2. Under “Original Evidence” on the right, click “View Evidence 1 ›”.
3. You see the text, window controls or screenshot from that time. If the text is long, click “Continue Reading”.
4. Click “Back to Segment” to return.

“This source has expired, been excluded or can’t be read” means the original has expired and was deleted. The segment itself is still there.

### If something is wrong

“Recap” can only be viewed. It cannot be edited, and a single entry cannot be deleted. To remove one, clear the records of that period. See “Delete” below. If a **memory** taken from the screen is wrong, edit it in [Profile](app:memory).

## Projects

She groups what you do with Claude Code and Codex, and the tasks you give her, into projects. When you come back to the same work days later, it stays in the same project.

The left side is split into “In Progress”, “On Hold”, “Done” and “Unsure”, and you can search it. A project with no new progress for three days moves to “On Hold” by itself.

Open a project to see its goal, progress, next step and every related session. Click “View in Report ›” to see that session in the [Daily Report](app:overview).

**The goal is wrong**: click “Edit Goal”, write it, and save. From then on she organizes by the new goal and does not change it back by herself. Nothing other than the goal can be edited, and a single project cannot be deleted.

## How long it is kept

| Content | Kept for |
| --- | --- |
| Segments | 30 days |
| Text in observations | 24 hours |
| Screenshots | 2 hours |
| Projects | Until you delete them |

For how long other records are kept, see [Local Data](../privacy/local-data.md).

## Delete

> [!WARNING]
> Nothing below can be restored once deleted.

| Where | What is deleted | Projects |
| --- | --- | --- |
| [Clear Recent Observations](app:features/delrecent), choosing 15 minutes, 1 hour or today | Segments and observations of that period, memories taken from them, and the daily and weekly reports that used them. Other daily and weekly reports stay | Kept |
| [Clear Activity Records](app:features/delact) | All segments and observations, memories taken from them, and every daily and weekly report | Kept |
| Turning off [Agent Sessions](app:features/plugins.coding_sessions) | Session content, all segments and observations, and the daily and weekly reports that used them | Those organized from sessions are deleted |
| Turning off a reading option of Screen Awareness, such as [Read Window Text](app:features/wintext) | All segments and observations, and the daily and weekly reports that used that content | Those that used that content are deleted |
| [Delete All Local Data](app:settings/privacy/delall) | Everything, conversations and memories included | Deleted |

Clearing activity records also takes back the replies that read observations. The words in the chat bubbles stay. But their step text on the Tasks and diagnostics pages, and the titles, instructions and results of the background tasks they sent, are emptied. Unfinished tasks stop, and what they delivered is marked “withdrawn”. Clearing recent observations takes back only replies of that period that are still running and read observations.

The left side of “Recap” shows what she takes you to be doing. Click “Correct” in the “Guess” row to set what you are really doing, for one hour; click “Deny” in the “Task” row to drop a task she guessed wrong; click “Clear” in the “Context” row to clear the window, window text, web page and selected text she holds. None of them deletes observation records or daily reports.

To stop her from recording an app, add it to the [Exclude List](../privacy/filters.md).

## Common questions

**It says “No work segments organized yet”**: first look in “Observations” for content. If there is some, wait a little longer. If there is none, check the options under Screen Awareness. With only Screen Awareness on and everything else off, this stays empty.

**It says “No readable screen observations right now”**: nothing was read in the last 24 hours. Check whether she is hidden or in DND, or whether the app is on the Exclude List.

**Projects is empty**: after all three features are on, do some work with Claude Code or Codex, then stop and wait for her to organize it. Work in ordinary apps does not become a project.

**I cleared activity records and the projects are still there**: projects are stored separately. To delete them, follow the table above.
