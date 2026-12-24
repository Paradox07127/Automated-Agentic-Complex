---
id: screen-awareness
group: sense
title: Screen Awareness
order: 1
plugin: screen_awareness
target: {"page":"features","item":"plugins.screen_awareness"}
related: filters, daily-brief, screen-reading, local-data
---

Screen Awareness lets the Operator know which app you are using and how long you have been busy. She can then pick a good moment to talk, and she can write the Daily Report. It is off by default.

It is not the same as [Read My Screen](screen-reading.en.md). Screen Awareness keeps a record in the background of what you use. Read My Screen takes one look only at the moment you ask.

## Turn it on

1. Open [Features › Screen Awareness](app:features/plugins.screen_awareness) and click “Turn On”.
2. A card asks what she may read: the text on screen (already on), what you type, and background screenshots. Set them and click “Turn On”. “Cancel” changes nothing, and Screen Awareness stays off.
3. Grant the permissions it asks for. A Mac needs Screen Recording, Accessibility and Automation (Browser). Windows needs none.
4. Wait a few seconds for the background service to restart.

## What goes to the model once it is on

> [!WARNING]
> While Screen Awareness is on, each time you talk to her the app tells the model roughly what you are doing, how long you have used the computer today, and **the names and times of the 5 apps you used most today**. This happens even with all three switches below turned off. To keep an app out of it, add the app to the [Exclusion List](../privacy/filters.en.md).

These three switches decide what else she knows. You were asked once when you turned it on; change them any time, and it takes effect at once:

| Setting | What it adds |
| --- | --- |
| [Read Text on Screen](app:features/wintext) | Text in the front window and web page, window titles, addresses, and the order of actions such as clicks and window switches |
| [Read What I Type](app:features/typing) | The text you type and select. Password fields are skipped |
| [Background Screenshots](app:features/bgshot) | What is in a window with too little text; with “Read Text on Screen” off, what is in every front window. See below |

> [!WARNING]
> When you turn off one of them, the app asks you first. Once you confirm, what that option collected is deleted. All segments in [Recap](review.en.md) and the daily and weekly reports that used it are deleted too. This cannot be undone. Turning off “Read Text on Screen” also deletes the memories made from text on screen.

“Read Window Text”, “Allow Reading Web Page Text” and “Record Action Timeline” are now one switch, “Read Text on Screen”. If only some of them were on, it is off after the update and the app asks you once whether to turn it on. If “Background Screenshots” was on and those three were not all on, background screenshots stop too, and the same card asks about them. Until you answer, nothing new is read or captured. What was collected is kept: you can still see it in Review, she no longer uses it, and it stays until you turn that option off or it expires. “Cancel” leaves it that way. For each one still off when you click “OK”, the app asks before it deletes what that one collected.

Among browsers, she looks only at Chrome (and Edge on Windows) on her own, because only they let the app tell a private window. Other browsers are recorded by app name and time only; copy what is in them and paste it to her.

On Windows, apps installed from the Microsoft Store (such as Notepad) are read like any other app. Only a window whose program is unknown is not read, and is recorded by app name and time.

### Let her look at screenshots in the background

[Background Screenshots](app:features/bgshot) is off by default. When it is on and the front window has too little text (a canvas, a picture, a video), she captures that window and sends it to the model to recognize. **With “Read Text on Screen” off, she captures every front window.**

- It adds model usage. Together with the screenshots of Read My Screen, the limit is 1500 screenshots in 24 hours.
- Screenshots stay on your computer for 2 hours. **Text in screenshots is not masked.**
- Turning it off asks you first. Once you confirm, the summaries and memories made from these screenshots are deleted, and all segments and the daily and weekly reports that used them are deleted too.

It does not affect “Attach Screenshots” of Read My Screen, which only covers the times you ask her to look.

### Masking before sending

Before anything is sent, keys, email addresses and phone numbers are masked. See [Exclusion List and Redaction](../privacy/filters.en.md). With a local model, none of this leaves your computer.

## Pause for a while

Right-click her, choose “DND” and a length. It resumes when the time is up; until then she also does not start conversations. Hiding her also stops observing.

To stop her watching the screen while she still talks, turn off [Screen Awareness](app:features/plugins.screen_awareness).

## Delete what is already recorded

- [Clear Recent Observations](app:features/delrecent): deletes the last 15 minutes, the last hour, or today.
- [Clear Activity Records](app:features/delact): deletes everything, including every daily and weekly report already written.

Memories made from these records are deleted with them, and the daily and weekly reports that used them are withdrawn. When you clear only a recent period, the other daily and weekly reports stay. Your conversations with her are not affected. For what each way of deleting removes, see [Recap and Projects](review.en.md).

While Screen Awareness is on and you delete nothing, screenshots stay 2 hours, text in raw observations stays 24 hours, and work segments stay up to 30 days (shorter when [History Retention](app:settings/privacy/archive) is set shorter).

## After you turn it off

She no longer knows what you are doing and does not talk about it. She still welcomes you back when you return, and still tells you when an agent session has a result. The Daily Report then covers only conversations and tasks, without computer and app time. The [Exclusion List](../privacy/filters.en.md) still applies to Read My Screen.

Turning it off does not delete what is already recorded. They are still deleted at the end of their retention time, and you can clear them yourself. The two buttons above are still in [Features › Screen Awareness](app:features/plugins.screen_awareness) after you turn it off, and they still work.
