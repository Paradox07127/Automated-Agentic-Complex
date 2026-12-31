---
id: daily-brief
group: sense
title: Daily Report
order: 4
plugin: daily_brief
target: {"page":"features","item":"plugins.daily_brief"}
related: screen-awareness, coding-sessions, review, usage-cap
---

The Operator writes a daily report every day and a weekly report every week. They tell you what you did the day or week before, and what you could do next. Writing them is off by default. The same page also shows the statistics of your day with her: they are always there, without turning anything on, and cost nothing. Writing uses the AI engine, so [AI Chat](app:features/plugins.light_ai) must be on first.

## Turn it on

1. Click “Turn On Reports” at the lower right of the [Daily Report](app:overview) page, or turn on the switch in [Features › Daily Report](app:features/plugins.daily_brief), and wait a few seconds.
2. Under “Settings” in the feature’s details are “Enable Weekly Report” and “Report Time”. Set [Report Time](app:features/briefHour) to an hour when your computer is usually on. The default is 09:00.
3. Open [Daily Report](app:overview) in the main window. When the lower right says something like “Will be written at 09:00”, you are set.

> [!TIP]
> The daily report covers your conversations, background tasks and [agent sessions](coding-sessions.en.md). For it to also cover what you do on the computer, turn on [Screen Awareness](app:features/plugins.screen_awareness) as well, and any of the reading options under it, such as [Read Text on Screen](app:features/wintext). This content is sent to the model you chose. See [Screen Awareness](screen-awareness.en.md).

## When it writes

| Kind | Period covered | When |
| --- | --- | --- |
| Daily report | The day before | Every day at the set time |
| Weekly report | Last Monday to Sunday | At the set time in a new week |

The weekly report is on by default. If you do not want it, turn off [Enable Weekly Report](app:features/brief_weekly).

If the app is not open at the set time, it writes the report the next time you open the app, for up to 7 days back. A weekly report can still be written later in the same week.

She does not write at these times, and writes once they are over:

- She is hidden, or in Do Not Disturb
- She is busy with another task

While “Auto Record” on the [Memory](app:memory) page is off, she still writes, only without the chats of that time.

## Get one now

1. On the [Daily Report](app:overview) page, click “All Reports ›”.
2. Click “Write Now”.

It writes the daily report for **the day before**. It appears in the list once written. Today’s report has to wait until tomorrow.

## Read a daily report

The daily report is at the lower right of the page. Today’s page shows yesterday’s report. First comes one sentence about the day, then what you did in each project, then “Still Open” and “Suggested Next Steps”.

The suggestions are for reference only. She does not act on them by herself.

To stop seeing a report, click “Don’t Show Again”. It will not be written automatically again.

## What else is on this page

These statistics come straight from the records, without the model, and are kept and shown while reports are off too. The records stay on this computer; see [Local data](../privacy/local-data.en.md) for how long.

At the top, choose “Day”, “7 Days” or “30 Days”. The arrows next to it change the date.

| Area | What it shows |
| --- | --- |
| Numbers at the top | On Desktop time, how many things she said, tasks completed, errors, new memories, model cost. Some can be opened |
| By Hour | How long you used the computer each hour, split into Work, Communication, Fun and Other. The dashed line is the average of the same hour over the previous 7 days. With Screen Awareness off, it shows how long she sat, stood and walked each hour instead |
| Operator | How long she sat, stood and walked, how many things she said, how many times she was clicked |
| Motions | Which motions she played |
| Apps | Which apps you used. Needs [Screen Awareness](app:features/plugins.screen_awareness) on. To see websites, also turn on [Read My Screen](app:features/plugins.screen_reading) and [Read Text on Screen](app:features/wintext) |
| What Happened | Tasks, reminders, conversations, errors and more, in time order. Click one to open it |

When you choose “7 Days” or “30 Days”, the middle shows the “Chat Calendar” instead. The darker the color, the more you talked that day. Click a cell to open that day. Hatching means no record. With “7 Days”, the weekly report for those days is below the calendar.

App use records are kept only 7 days, so a 30-day view has app data only for the last 7 days.

## Cost and retention

Each report calls the model once. On a busy day she also writes a short summary of today a few times, for use in chat. All of this counts toward the [daily limit](../basics/usage-cap.en.md). With no material, the model is not called.

Daily and weekly reports are kept at most 30 days, or shorter when [History Retention](app:settings/privacy/archive) is set shorter. When you [clear observation records](screen-awareness.en.md), the daily and weekly reports that used those records are withdrawn, and you can write them again.

## Turn it off

In [Features › Daily Report](app:features/plugins.daily_brief), turn off the switch. It takes effect at once. She writes no more reports, and [Projects](review.en.md) stops working. The statistics still show.

## Common questions

**It says “No daily report for this day”**: that day had no material such as chats and tasks, or the app was not open. See “When it writes” above. Switching Operators does this too: each Operator writes only about the time she was there, and her reports show again when you change back.

**It says “Nothing to report for this period”**: she did not record enough to write a report. Talk with her a bit more, or turn on Screen Awareness.

**It says “Failed to write”**: the reason follows. She tries again by herself every 10 minutes, 3 times in all, or you can click “Retry This One”. Times when the AI engine is out of quota, offline or signed out don’t count: she writes the report once it works again.

**It says “Today’s use reached the limit you set”**: raise the [daily limit](../basics/usage-cap.en.md), or wait until tomorrow. Reports of the last 7 days are written later by themselves.

**A daily report suddenly disappeared**: you cleared observation records it used, turned off an option of Screen Awareness, or changed the Exclusion List. Once the material it used is gone, the report is withdrawn too.
