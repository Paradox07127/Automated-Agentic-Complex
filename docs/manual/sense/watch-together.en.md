---
id: watch-together
group: sense
title: Watch Together
order: 7
plugin: watch_together
target: {"page":"features","item":"plugins.watch_together"}
related: behavior, bubble, wheel
---

Pick a game or video window, and she watches it with you: she follows the picture and the subtitles and remembers what happened before. Most of the time she watches quietly and only her face reacts; the best moments alone get a remark. Only her eyes and head turn: she does not walk over, and nothing she is doing is interrupted. It is off by default.

## Start

1. Turn on the switch in [Features › Watch Together](app:features/plugins.watch_together). It takes effect at once. [AI Chat](app:features/plugins.light_ai) must be on first.
2. Pick a window under “Window to Watch”, then click “Start Watching”.

You pick the window again each time, and she looks at that one only. While she watches, the card says “Watching together” with the name of the window, and a film icon appears beside her; click it to come back to the card.

With Proactive Interaction set to “Only When Asked” she still keeps you company, but does not react or speak by herself, and looks at the picture only when you ask.

## Talk while you watch

Talk to her at any time: “Who was that?”, “Why is he leaving?” She answers from what she saw and the subtitles she read, and looks at the picture again at the moment you ask. However long the film is, you can ask about its beginning: every few minutes she sums up the story and keeps it.

She may say a word during a full-screen film or game too, mostly with ten minutes or more between two. While it plays she brings up nothing else by herself; reminders and task results come as usual. She stays silent in a meeting, while your microphone is in use and while you focus. If she talks too much, click “Show fewer like this” on the bubble.

## How much she follows

| Situation | What she knows |
|---|---|
| The Model for Background Work can see images | The picture and the subtitles |
| It cannot | Subtitles and other writing on the picture only; she cannot follow parts without them |
| The picture is black, as with some protected videos | Nothing of it; she only looks toward the window |
| No “Screen Recording” permission, or the background model is not available | Nothing of it; she only looks toward the window |

In the last three cases the card says why. When no picture can be taken for a few seconds, for example while you type a password or when an excluded word appears in the window title, the card says “The picture can’t be seen right now” until one can. She hears no sound, so she does not know spoken lines without subtitles.

## Windows that are not listed

- Browser windows, which cannot be picked yet.
- Apps on the [Exclusion List](../privacy/filters.en.md), and windows with an excluded word in their title.
- Minimized windows and windows on another desktop.
- Windows whose program cannot be told.

On a Mac, seeing the picture and the window titles needs the “Screen Recording” permission; without it only the app names are shown, and when you exclude words in titles, windows whose title cannot be seen are not listed either. Allow it in [Settings › Privacy & Data › System Permissions](app:settings/privacy/perms).

## Pause and end

It pauses while the window is minimized or on another desktop, and goes on once it is back.

To end it, click “Stop Watching” on the card, or right-click her and choose “Features › Stop Watching”. These also end it at once:

- Closing that window or its program (the app waits a few seconds to be sure the window does not come back)
- Hiding her, or switching Operators
- Locking the screen, or turning on Do Not Disturb
- Turning off Watch Together or AI Chat

It does not start again by itself, not even when that window is opened again.

## What is read and sent

While she watches, the app takes a picture of that window once a second and, on this computer, reads the subtitles and tells whether the picture changed. Only when a scene has changed or new subtitles came does it put up to four reduced moments into one picture and send it with the new subtitles to the Model for Background Work, at most once every 20 seconds and at least every 45. Nothing is sent while the picture stands still. On a Mac it stops taking pictures for a few seconds each minute, so that the app can tell whether you are recording or sharing the screen. When you ask her something, one clear picture of the window at that moment and what she noted go to the chat model with your words.

In the writing it reads, passwords, keys and the like are masked before it is sent; in the picture they are not. While the window is excluded, a password is being typed or the screen is locked, no picture is taken, and none taken before is sent.

Pictures, subtitles and her notes stay in memory and are cleared at the end; what she said by herself while watching is then cleared from the record of her remarks too. Your chat with her is saved as usual.

What it uses is listed under “Watching together” in Usage. An hour takes at most about 180 calls of about 600 new tokens each; with an account billed by use you can pick a cheaper Model for Background Work.

To have her read the current window once, use [Read My Screen](screen-reading.en.md); to have her mark things on the picture or do them for you, use [Live Desktop Collaboration](screen-live.en.md).
