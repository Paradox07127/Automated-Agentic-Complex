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

**Reset to Default at the bottom right of a page**: on [Operator](app:settings/behavior), [Desktop](app:settings/desktop) and [Graphics](app:settings/render) only. It changes just the page in front of you: it first lists what will change and runs only after you click **Reset to Default** again.

**Restore All Default Settings**: in [Settings › About](app:settings/about/reset). It first lists what will change and runs only after you confirm. All ordinary settings are restored, the Operator, Desktop and Graphics pages included; those on the right stay:

| Restored | Not touched |
| --- | --- |
| On/off switches of all features, all 8 global shortcuts | The chosen Operator, chats and memories |
| Settings on the Operator, Desktop and Graphics pages | Operator Size and Ground Height |
| Voice service choice, volume, Proactive Interaction, Do Not Disturb Hours | Display language, start at login |
| Privacy options such as screenshots and masking, except the Exclusion List | AI Engine, accounts, API Keys and usage limits |
| Notifications, reports, updates, motion generation parameters | Service addresses, folders with access, Exclusion List |
| Appearance, Interface Scale, her reply language | Interface language, Open at Login, desktop shortcut |

While the background service is not running, Proactive Interaction, Do Not Disturb Hours, questions and approvals, and reports are not restored; the confirmation says so.

If turning off a feature would also delete what it collected, you are warned first.
