---
id: touch
group: her
title: Clicking, head pats and other touches
order: 2
target: {"page":"settings","group":"behavior","item":"beh.touch"}
related: move, quick-input, usage-cap
---

When you click the Operator or pat her head, she moves and also says something.

| What you do | What she does |
| --- | --- |
| Click once | Reacts at once, and says a line a moment later. Her head, face, hands and other spots each get a different reaction |
| Move the mouse back and forth over the top of her head | A head pat. No need to hold the button. A single click on top of her head does not count |
| Double-click | Opens your [Chat](app:chat) with her |
| Hold her cheek and drag | Pinches her cheek. Needs **Cheek Pinch Interaction** turned on first |
| Right-click | Opens the [Quick Wheel](wheel.en.md) |
| Rest the mouse on her | Buttons such as **Say something to the Operator** appear beside her |

The exact motions and lines come from the Operator Pack. Some Operators have many reactions, some have few.

## What she says when you click her

She first checks whether there is something she should say. If not, she answers you with a casual line:

1. Birthday wishes for you. Needs a birthday you confirmed in her [Memory](../talk/memory.en.md).
2. Good morning. Said the first time you click her each day between 5:00 and 17:30. On holidays she mentions the holiday.
3. A summary of the day. After 17:30, only when there is something recorded.

Several clicks in a row count as one.

> [!NOTE]
> With a model connected, each time she speaks after a click sends one request to the model and uses a little of your quota. While she dances, during live collaboration, or while [AI Chat](app:features/plugins.light_ai) is off, clicking her only makes her move; she does not speak.

## Settings

All in [Settings › Operator & Desktop](app:settings/behavior/beh.touch).

| Setting | What it does | Default |
| --- | --- | --- |
| [Touch Interaction](app:settings/behavior/beh.touch) | Head pats, and different reactions for different body parts. When it is off, clicking her still gets a general reaction | On |
| [Cheek Pinch Interaction](app:settings/behavior/beh.pinch) | Hold her cheek and drag | Off |
| [Look at the Mouse Pointer](app:settings/behavior/beh.mouse) | Her eyes follow the mouse | On |
| [Greet on Wake or Unlock](app:settings/behavior/beh.greet) | When you come back after a while away, she glances at you or says hello. See [What she does on her own](behavior.en.md) | On |
| [Clicking the Operator](app:settings/behavior/avatar_click) | With **Open Quick Input** chosen, clicking her opens the input box at once and she says nothing. A double-click still opens the chat | Operator Interaction |
| [Shortcut Hints on Hover](app:settings/behavior/beh.hint) | Buttons appear when the mouse rests on her | On |

## Common questions

**Nothing happens when I click her**: Look for a small down arrow to the right of the app icon in the menu bar (on Windows, at the bottom right of the taskbar). If it is there, [click-through](click-through.en.md) is on. Press {key:hk_pass} to turn it off.

**No buttons appear when I rest the mouse on her**: They do not appear while she walks; wait until she stops. If they still do not appear, check whether **Shortcut Hints on Hover** is on.
