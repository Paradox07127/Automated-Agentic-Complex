---
id: copy-diagnostics
group: trouble
title: Copy Diagnostics
order: 1
target: {"page":"settings","group":"about","item":"copydiag"}
related: no-voice, model-offline, avatar-missing
---

When you ask for help, add the diagnostic info. It lets others see faster what went wrong.

1. Open [Settings › About](app:settings/about/copydiag) and click “Copy” next to “Copy Diagnostics”. The bottom of the Diagnostics page, behind “Service” at the top of Home, has it too.
2. When you see “Diagnostics copied (no chat content)”, paste it into your description of the problem.

Also write what you did, what you expected to see, and what you actually saw.

## What is in it

| Included | Not included |
| --- | --- |
| The app version and the system | Chats and memories |
| Whether the background service and the Operator are running; this also covers services you connect through “Local Command”, and the services in use. The app’s built-in voice is not listed separately | Window titles and file paths |
| Error codes, how often and when they happened | The log text itself |
| The file names of the dumps left by a crash of the app | What is in the dumps |

It only goes to the clipboard. It is never sent to anyone by itself.

## When logs are needed

If someone asks you for logs, first turn on “Developer Mode” in [Settings › About](app:settings/about/dev) ([what it can see](../basics/developer-mode.en.md)), then click “Open” next to “Log Folder”. Logs may contain file names and the original error text. Read them before you send them.

To look into it yourself, see all error codes in [Troubleshooting](../../troubleshooting.en.md#copying-diagnostics).
