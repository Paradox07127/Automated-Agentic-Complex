---
id: reminders
group: talk
title: Reminders
order: 5
plugin: light_ai
target: {"page":"settings","group":"general","item":"n_remind"}
related: ai-chat, quick-input, focus, dispatch-tasks
---

She tells you when it is time. Just tell her. The ones you set are listed in [Tasks › Scheduled](app:tasks/sched).

## Set a reminder

1. In chat or Quick Input, say “Remind me to drink water in 25 minutes”.
2. She notes the time, confirms it in her reply, and reminds you then. When it is not clear, she asks you first.

Other ways to say it:

- “Remind me about the meeting at 9 tomorrow morning”
- “Remind me to take my medicine at 8 every morning”
- “Remind me to leave work at 6 pm on weekdays”
- “Remind me to water the plants at 9 on Mondays and Thursdays”
- “Remind me when Claude is done”

You can also fill one in yourself: in [Tasks › Scheduled](app:tasks/sched) click “New Reminder” (with “Tasks & Schedules” on, click “New Scheduled Task” and choose “Remind me”), write a title, and choose “Once”, “On Specific Days” or “After Agent Session”.

Select some text, press {key:hk_sel} and click “Remind”. You can choose in 10 minutes, in 1 hour, or 9 tomorrow.

A reminder can repeat every day, or only on the days of the week you choose. It cannot repeat by month; ask her to remind you once on that day next month. When she should do something herself at that time, and not only tell you, use a [scheduled task](../tasks/dispatch-tasks.en.md).

## See, change, cancel

Reminders that have not gone off yet are at the top of [Tasks › Scheduled](app:tasks/sched), each with a cancel button. Click one to see its next time, pause it with the switch, or click “Edit” to change its words and time. The next reminder on Home, and the system notification of a due one, open this list too.

You can also ask her “What reminders do I have?” and she lists them. To cancel or change a time, just say so: “Move the meeting one to 10”, “Cancel the water reminder”. A repeating one can rest for a while: “Pause the medicine reminder this week”. The list then shows it as “Paused”; tell her when to start it again.

To put off a reminder that is due, click “Snooze 15 Min” in the bubble, or say “Snooze 10 minutes”.

> [!NOTE]
> For a repeating reminder, this changes only this time. Later ones keep the original time. To change the time for all of them, say “From now on, make it 9”.

## When it is time

| At that moment | How she reminds you |
| --- | --- |
| Normally | The reminder appears in a bubble with a sound; with voice on, she also says it |
| Do Not Disturb is on, also during Do Not Disturb hours | Bubble only |
| You are in a meeting or sharing the screen | Bubble with a sound; she does not say it |
| You watch a video or play a game in full screen | A system notification with a sound; she does not say it. [Use System Notifications](app:settings/general/sysnotify) must be on |
| Another app is full screen | A system notification (“Use System Notifications” must be on); she says it as usual |
| She is hidden | You get a system notification if “Use System Notifications” is on. If no notification goes out for a repeating reminder, its card appears when you show her again |
| The screen is locked | She does not say it. The sound follows your “Notifications” settings. The bubble and “Messages” in the Mailbox show it as usual, and you see it after you unlock |
| She is dancing or following a video live | System notification with a sound; she does not say it. Needs “Use System Notifications”; with it off there is only a sound, and the bubble shows after the dance |
| You are talking to her by voice | Bubble with a sound; she says it when you have finished |
| The computer is asleep | The reminder does not wake your computer. If the app stays open, she reminds you as soon as the computer wakes, even if more than 10 minutes have passed |

> [!WARNING]
> When the app is not running, reminders do not go off. More than 10 minutes late counts as missed. The next time you open the app, the bubble shows “Missed reminder” and the time it was set for. Several missed ones come together, and she says them once. The buttons on the bubble act on all of them; to put off just one, tell her. You can also see it under “Messages” in the [Mailbox](app:inbox). For anything important, also set a system alarm.

## Change how reminders reach you

In “Notifications” under [Settings › General](app:settings/general/n_remind), the “Reminder” row can be set to “Card and Sound” or “Card Only”.

Choose “No Alert” for complete silence: at the time there is no bubble, no sound and no system notification, and she says nothing. Only an entry is left under “Messages” in the Mailbox. The reminder itself still exists. If you do not want a reminder, cancel it in [Tasks › Scheduled](app:tasks/sched) or ask her to.

## Common questions

**It did not go off**: look in [Tasks › Scheduled](app:tasks/sched) to see whether it was really set, then check whether the app was running at the time.

**AI Chat is off**: reminders already set still go off, but you cannot set new ones, and “Scheduled” is not shown.
