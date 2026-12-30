---
id: window-play
group: look
title: Playing with windows
order: 2
target: {"page":"settings","group":"desktop","item":"beh.sit"}
related: move, behavior, camera, click-through
---

She treats your windows as furniture on the desktop: she sits on them, or holds their edge and peeks out from behind them. When she is in your way, she moves aside by herself. Everything except pushing and dodging windows is on by default.

## What she does

The switches are under **Window Interaction** in [Settings › Desktop](app:settings/desktop/beh.sit); Drag Inertia is in **Settings › Operator**. They apply to all Operators.

| What she does | Set by | Default |
| --- | --- | --- |
| Sits on top of a window by herself, and moves with it when the window moves | [Allow Sitting on Window Tops](app:settings/desktop/beh.sit) | On |
| Holds the edge of a window and leans out for a few seconds when she stops behind it, once each time she goes there | [Allow Peeking from Behind Windows](app:settings/desktop/beh.lean) | On |
| When you put her at the side of a window, she pushes the window a little | [Allow Operator to Nudge Windows](app:settings/desktop/beh.push) | Off |
| When you drag a window at her fast, she steps aside; when a window touches her, she sways | [Allow Operator to Nudge Windows](app:settings/desktop/beh.push) | Off |
| Her body swings while you drag her | [Drag Inertia](app:settings/behavior/beh.inertia) | On |

She also sits on the Dock (on Windows, the taskbar) if it is at the bottom of the screen and does not hide automatically.

## Let her sit on a window

Drag her and let go on the top edge of a window. She sits there until you drag her away, or until she wants to change her pose. Turning off **Allow Sitting on Window Tops** only stops her from sitting on windows by herself; if you put her there, she still sits.

When she sits on a window by herself, she fades out where she is, then fades in on top of the window. When she gets down, or when that window is closed or minimized, she drops back to the bottom edge of the screen.

When she went to a window top by herself and you ask her in the chat to come over or to do a motion, she first gets down, and then does it. From where you put her she does not come when asked; drag her away when you want her to leave.

## Let her push windows

1. Turn on [Allow Operator to Nudge Windows](app:settings/desktop/beh.push).
2. On a Mac, allow **Accessibility** in [System Permissions](app:settings/privacy/perms). Windows does not need this.
3. Drag her to the left or right side of a window and let go.

The window moves a small step to the other side. Maximized and full-screen windows, and windows already against the edge of the screen, cannot be pushed.

## When a window runs into her

With the same switch on, windows can touch her too. This does not need Accessibility:

- Drag a window at her fast, and she takes a step to the other side. If there is no room, she sways where she stands.
- Drag it less fast, and she sways where she stands when it touches her.
- Drag it slowly, and she does what she always does: she walks away once it covers her.

This happens at most once in a few seconds. It does not happen while she speaks, dances, sits, plays cards, walks or does a motion, or while you type, are in a meeting, use full screen or keep her quiet. An Operator without these motions behaves as before.

## When she is in your way

When [Movement Mode](app:settings/desktop/beh.stay) is **Free Roam**, she gets out of the way by herself:

| She covers | What she does |
| --- | --- |
| The window you are using | Walks to a free spot beside it, clear of your other windows. If there is no such spot, she walks to the nearest edge of the screen and stays there until a window moves or you use another one. While she sits, she gets up only when most of her is behind it |
| Buttons in a dialog, system notifications | Moves away after a second or two, even while you type |
| Input fields, the cursor, input method candidates | Waits until you stop typing for a moment, then moves away |
| Videos, game screens | Moves away; if there is no room, she stands at the edge of the screen |

On a Mac, she only knows where input fields and buttons are if you allow **Accessibility**.

With **Stay in Place** or [Upper Body](camera.en.md), she does not get out of the way. To click something behind her for a moment, press {key:hk_pass} to turn on [Click-through](../her/click-through.en.md), or just drag her away.

## Full screen, videos and meetings

| When | What she does |
| --- | --- |
| The app in front is full screen | Does not sit or wander around, and does not start conversations |
| You watch a video, or play a game in full screen | Goes to the edge of the screen and stays there, and does not start talking to you |
| The camera or microphone is on, for example in a meeting | The same; back to normal once both the camera and the microphone are off |
| You record or share the screen, or are in a meeting app’s call on a Mac | See [Show or hide her](../her/hide.en.md) |

All of this is automatic; there is no switch. Reminders during full screen use system notifications instead. This needs [Use System Notifications](app:settings/general/sysnotify) turned on.

## More than one screen

- To send her to another screen, just drag her there. See [Move her and change her size](../her/move.en.md).
- When the app in front goes full screen on any screen, she goes quiet, even if she stands on another screen.

## Common questions

**She never sits on windows or peeks out**: Check the switches of the two rows above, then whether [Movement Mode](app:settings/desktop/beh.stay) is **Stay in Place**, and whether Framing is **Upper Body**. She also does not get up on a window while you type.

**She cannot push windows**: First check the switch and, on a Mac, **Accessibility**. Then check whether the window is maximized. When you let go, she must stand at the side of the window, not in the middle.

**She gets up right after sitting down**: When another window covers her, she gets down.
