---
id: notifications
group: basics
title: Notifications and Do Not Disturb
order: 5
target: {"page":"settings","group":"general","item":"n_done"}
related: reminders, ai-chat, wheel, bubble, focus
---

You decide which events she tells you about with a card and whether it makes a sound. You can also have her stay quiet for a while. Notifications are on by default; Do Not Disturb is off by default.

## How each type of notification is delivered

Open [Settings › General](app:settings/general/n_done) and choose row by row under "Notifications":

| Type | When it appears | Default |
| --- | --- | --- |
| Completed | A focus timer ends, or a task given to Claude Code or Codex is done | Card Only |
| Awaiting Approval | An action waits for your approval | Card and Sound |
| Error | A task fails | Card and Sound |
| Usage Alerts | Today's usage goes over 80% of the daily limit, once a day; progress of tasks follows this row too | Card Only |
| Reminder | A reminder you set is due | Card and Sound |

If you don't see "Awaiting Approval" or "Error", the features that use them are not on yet. Below the list it says "N more types can be set once their features are on".

The three options:

| Option | Effect |
| --- | --- |
| Card and Sound | A card appears next to her, with a sound |
| Card Only | Only the card, no sound. While you are in a meeting, share the screen, or watch a video or play a game in full screen, she does not say Completed, Error and Reminder; they sound once instead |
| No Alert | Completed, Error and Usage Alerts show no card and make no sound. Awaiting Approval makes no sound, but its card still shows, so nothing gets stuck |

When a task she does in the background, or one given to Claude Code or Codex, is done, fails or stops because the app restarted, she says so in the chat you gave it in, once each time. While she is muted or hidden, during Do Not Disturb and in a meeting, the line is only written in the chat and not spoken. While you are away, the screen is locked, or you watch a video or play a game in full screen, she waits and says it when you are back or done. What she finished herself also leaves a card: whether it makes a sound follows the "Completed" row, and with "No Alert" the card still shows. A failed one follows the "Error" row. All results are on the [Tasks](app:tasks/done) page, so nothing is lost. Reminders have their own delivery rules; see [Reminders](../talk/reminders.en.md).

When she does not read out a note from a [connected outside program](../tasks/external-agents.en.md), it stays as a card without a sound; the rows above do not control it.

## Use System Notifications

"Use System Notifications" is on by default. When you have hidden her, or a full-screen app is in front, Completed, Error and Reminder are delivered as Mac or Windows notifications instead. Clicking a notification opens what it is about. Something you ask her on the desktop that then fails is told the same way.

On a Mac, the first time you turn this switch on, the system asks whether to allow notifications. If you choose not to allow them, you have to turn them on again in System Settings; see [Permissions](../start/permissions.en.md).

Windows doesn't ask; notifications are allowed by default. To turn them off or on again, find Agentic Complex in Windows "Settings › System › Notifications".

> [!NOTE]
> While only she is hidden, approvals and questions still show as cards on the desktop, without a system notification. When you hide the whole app on a Mac, they come as system notifications. Usage Alerts never use system notifications. If a task is running while she is hidden, remember to check "Pending" on the Home page.

With "Use System Notifications" off, you may not be told about Completed and Error while she is hidden. The results are still on the Tasks page.

## Quiet for a while

1. Right-click her, or press {key:hk_wheel}, to open the Quick Wheel.
2. Click "DND" and choose how long.

When the menu bar icon changes to its Do Not Disturb look, it is on. Hold the mouse over the face beside her and it says so too.

| Option | Until | Effect |
| --- | --- | --- |
| 30 min, 1 hour | Ends by itself when the time is up | She doesn't start conversations, notifications show a card without sound, and she doesn't observe the screen |
| Until 7 AM | 7 in the morning | Same as above |
| Custom | 1 to 1440 minutes | Same as above |
| Until I End It | Until you click "End DND" | Same as above |

To end it early, click "End DND" on the wheel, or press {key:hk_cmdk} in the main window and choose "End DND".

After the app restarts, Do Not Disturb continues until its planned end, or until you end it.

To stop her watching the screen while she still talks, turn off [Screen Awareness](../sense/screen-awareness.en.md).

Do Not Disturb only covers her coming to you. When you ask her something, she answers as usual.

Reminders you set, and tasks you gave to Claude Code or Codex that are done or failed, also show only as cards during Do Not Disturb; she does not say them.

## Turn Do Not Disturb on by itself every day

1. Turn on the "Do Not Disturb Hours" switch in [Features › AI Chat](app:features/quiet_hours). Once on, it already has a range of 22:00–08:00; you can change its start and end times directly.
2. To add another range, click "Add Time Range" (up to 8 ranges). A range can cross midnight.

When a range starts, Do Not Disturb turns on by itself: she doesn't start conversations, reminders show only as cards, and she doesn't observe the screen. When the range ends, it turns off by itself. The switch is off by default.

- If you end it early, it stays off until the next range starts.
- If you change the times during a range, the end moves with them. If you turn the switch off, the Do Not Disturb that a range turned on ends at once.
- During screen collaboration it waits, and turns on when the collaboration ends.

How often she starts a conversation is set in [AI Chat](../talk/ai-chat.en.md).

## What happens in each case

With the default settings:

| Situation | Completed, Error | She says Completed, Error and Reminder | Awaiting Approval | She starts a chat with you |
| --- | --- | --- | --- | --- |
| Normal | Card; sound on Error | Yes | Card, with sound | Yes |
| You are typing | Card; sound on Error | Yes | Card, with sound | As text only, without her voice |
| In a meeting, sharing the screen | Card, all with sound | No | Card, with sound | No |
| A full-screen video or game | System notification, all with sound | No | Card at the top of the screen | No |
| Another full-screen app is in front | System notification | Yes | Card at the top of the screen | No |
| Do Not Disturb | Card, no sound | No | Card, no sound | No |
| She is hidden | System notification | No | Card at the top of the screen | No |

On a Mac, by default she hides while you record or share the screen or are in a meeting app’s call. Then the row for a hidden Operator applies; see [Show or hide her](../her/hide.en.md).

## Common problems

**No system notifications at all**: check that "Use System Notifications" is on, then check in your system settings that Agentic Complex is allowed to send notifications. When she is on the desktop and no full-screen app is in front, only cards are used anyway.

**Cards still pop up during Do Not Disturb**: Do Not Disturb only removes the sound. If you don't want to see the cards, set that type to "No Alert".

**She never starts a conversation**: check whether the menu bar icon shows Do Not Disturb. If it does, click "End DND" on the quick wheel.
