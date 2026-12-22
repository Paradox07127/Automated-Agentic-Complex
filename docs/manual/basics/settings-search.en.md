---
id: settings-search
group: basics
title: Search and Restore Defaults
order: 1
target: {"page":"settings"}
related: hotkeys, launch-at-login
---

You don't need to remember where things are: search, and you get there. If you've changed too much, you can go back to the defaults.

## Search for anything

In the main window, press {key:hk_cmdk}. With nothing typed, it lists every page and common action. Once you type a few letters, you can also:

- Jump to a page, setting, task, memory or manual page.
- "Turn On" or "Turn Off" a feature directly.
- Do something right away, such as Do Not Disturb for 30 minutes or stopping voice output.
- Send what you typed to her as a question, or assign it as a task.

Use the up and down keys to choose, and press Enter to run it. Press ⌘↩ (Ctrl+Enter on Windows) to ask her what you typed.

## Search settings only

On the [Settings](app:settings) page, press ⌘F (Ctrl+F on Windows) and type what you want to change, such as "Screenshots", "Shortcuts" or "Outbound". Press Enter to open the first result.

Settings of a feature that is off don't show up. Turn the feature on first on the [Features](app:features) page.

## Restore defaults

There are two ways, and they cover different things.

**Restore This Page’s Defaults**: at the bottom left of the Settings page. It only changes the page in front of you. "AI Engine" has no such button.

> [!WARNING]
> On [Character & Desktop](app:settings/behavior) and [Graphics](app:settings/render), it first lists what will change and runs only after you click “Reset to default”. On the "General" page, it also turns on Open at Login.

**Restore Default Settings**: in [Settings › About](app:settings/about/reset). Before it runs, it lists what will change. It does not cover every setting:

| Restored | Not touched |
| --- | --- |
| On/off switches of all features | Operators, chats and memories |
| All 8 global shortcuts | Character & Desktop, Graphics |
| Voice output, volume, Proactive Interaction | Voice services and voice models |
| Privacy options such as screenshots and masking | AI Engine, accounts and API keys |
| Appearance, Interface Scale | Language, notifications, updates, Open at Login |

If turning off a feature would also delete what it collected, you are warned first.
