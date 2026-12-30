---
id: news
group: basics
title: Notices, Manual, Mailbox and Updates
order: 6
target: {"page":"inbox"}
related: install, main-window, copy-diagnostics, settings-search
---

News, how-to guides and troubleshooting are in the "Notices" window. Recent messages and what changed in each version are in the "Mailbox". When there is something you haven't seen, the icon at the top left of [Home](app:home) has a red dot.

## The Notices window

Click "Notices" at the top left of Home, or press {key:hk_cmdk} and search for "Notices". It has three tabs:

| Tab | What's in it |
| --- | --- |
| Notices | News about the app. Opening one marks it as seen |
| Manual | How each feature works: the pages you are reading now |
| Troubleshooting | Errors that just happened, and fixes for common problems |

Press the left and right keys to switch tabs, the up and down keys to switch items, and Esc to close.

New notices are fetched from the internet, at most once every 6 hours. With "Check for Updates Automatically" off, they are fetched only when you open the Notices window. Without a network, you can still read the notices and manual you already have.

## Act right from the manual

First type what you're looking for in "Search the manual". A page about a feature you can turn on or off (such as voice or Screen Awareness) says whether it is on or off now. Each page has a few buttons below it:

| Button | What it does |
| --- | --- |
| Let the Operator set it up | Opens a chat and asks her to read this page and your current settings, then walk you through the setup step by step |
| Open settings | Closes the window and goes straight to the setting this page is about |
| Show me how | Points things out on screen step by step. Only some pages have it |
| Read the rest on the website | Opens a fuller version in your browser. Only some pages have it |

"Let the Operator set it up" answers with your model and is billed like a normal chat. When you ask her to change a setting, she changes it at once, and an "Undo" button appears under her reply. When no chat engine is available ("AI Chat" is off), this button first takes you to connect a model.

The whole manual is also on the [docs website](https://paradox07127.github.io/Automated-Agentic-Complex), which you can read on your phone too.

## Troubleshooting

"Recent errors" lists errors from the last 24 hours, only the latest of each kind, up to 5. Click one to see:

- What went wrong, and what to do next.
- A fix button, for problems that can be fixed directly.
- "Ask the Operator" opens Chat with the error already written; send it and she answers. Use "Copy Diagnostics" when you [ask for help](../trouble/copy-diagnostics.en.md).

"No recent errors" means everything is fine. Below it, "Common problems" has fixes sorted by symptom, such as no sound or her disappearing.

## Mailbox

Click the envelope icon at the top left of Home, or open the [Mailbox](app:inbox). It has two tabs, "Messages" and "Updates".

"Messages" holds the last 20 notifications, newest first: finished tasks, due reminders and so on, including reminders set to show no alert. Click one to show it on the right, which marks it as read; click "View Task" to open the session it is about, if any. "View all" in the menu bar icon's panel leads here too. Notifications start over each time the app is opened; the birthday letter below stays.

On your birthday she writes you a letter, which waits under "Messages". For this, Memory has to hold a birthday you confirmed, and she has to be on the desktop that day. The "Model for Background Work" writes it, once a year, and it uses a little of your quota. It is written only from the memories you told her or confirmed; your chats, what she saw on the screen and what you asked her not to mention stay out of it. The letter stays when the app is opened again and when you clear memories. It is deleted when you uninstall her together with her memories, or delete all local data.

"Updates" has one letter per version, listing new features, changes, fixes and known issues.

1. Choose a version on the left.
2. Its content is on the right. Opening it marks it as read.
3. Versions newer than yours have "Download Update". Click it to start downloading.

"Current version" on a letter is the one you are using; a newer one says "Newer than yours; updating installs the latest version". To clear all red dots of the tab at once, click "Mark All as Read".

The letters come from the release notes on GitHub, fetched at most once an hour. Letters you've read are saved on your computer, so you can read them offline; then the top says GitHub can't be reached. To fetch again right away, click "Check for Updates".

## Check for and install updates

[Check for Updates Automatically](app:settings/about/update) is on by default: it checks once at startup, then every 6 hours. It tells you of each new version once, in Recent Messages, and doesn't download anything by itself.

1. Click that message, or open [Settings › About](app:settings/about/update), then click "Download". A small window at the bottom right of the screen shows the progress and speed, and so does the row.
2. When the download finishes, click "Restart and Update" in the window or the row. If you don't, it installs the next time you open the app.

Components and voice models download in the same window, where you can cancel them. ✕ only puts the window away: the download goes on, and the window comes back with the reason if it fails. It stays away while an app is full screen.

> [!WARNING]
> "Restart and Update" restarts the app at once, and running tasks are interrupted. If a task is running, leave it for the next time you open the app.

To check yourself, click "Check now" in [Settings › About](app:settings/about/update), or right-click the app icon and choose "Check for Updates".

"Update Channel" is "Stable" by default. If you installed from a development installer, it is "Development" by default. "Development" gets new features sooner and is more likely to have problems. This row is hidden when automatic checks are off.

For first-time and manual installation steps, see [Install, Update and Uninstall](../start/install.en.md).

## Common problems

**A message says "Only the installed app can check for updates"**: you are not using an app installed from an installer. Download the installer from the releases page and install again.

**No letters for development versions in the Mailbox**: they are hidden when the update channel is "Stable", unless you are using that very version.
