---
id: developer-mode
group: basics
title: Developer Mode
order: 7
target: {"page":"settings","group":"about","item":"dev"}
related: copy-diagnostics, model-offline, usage-cap, memory, local-data
---

Developer Mode shows extra diagnostics pages and some advanced settings, to help you find out why she is slow or why something failed. It is off by default, and you won't need it in everyday use.

## Turn it on and off

1. Open [Settings › About](app:settings/about/dev).
2. Under "Troubleshooting", turn on "Developer Mode".

It takes effect at once, with no restart. When a "Diagnostics" button appears on the right of Home, it is on.

Turning it off only hides these pages and settings; nothing is deleted. Settings you changed there stay in effect. To undo them, change them back before you turn it off.

## The Diagnostics page

Click the "Service" or "Operator" tag at the top of Home; with Developer Mode on, Home also has a "Diagnostics" button. Without Developer Mode this page has three tabs, "Overview", "Remarks & Usage" and "Errors": which parts are running, what was spent today, and what went wrong. You can copy the diagnostic info and restart. Each error says its reason and what to do.

With it on you also get "Chat Turns", "Logs" and the internal numbers. Press Q, E or the number keys to switch tabs:

| Tab | What you can see | When to use it |
| --- | --- | --- |
| Overview | Whether each service and feature works. What doesn't work shows the reason and a button to fix it; services also show processor and memory curves. Features that are off are at the end | Something doesn't work, or your computer gets slow |
| Remarks & Usage | Why she isn't starting conversations, the chat turns of the last hour, today's model usage, and her mood with its last changes | She has been silent for a long time, or you want to know what was spent |
| Errors | Errors grouped by service, with when each happened and what to do. The tab has a mark when there were errors in the last 24 hours | Something went wrong and you want to know why |
| Chat Turns | The full course of every answer | An answer was slow or failed |
| Logs | Run logs of each part, which you can filter by source and level and search | Someone asks you for logs |

Press Space to pause updates so you can read the numbers.

> [!WARNING]
> "Restart Background Service" and "Restart All" at the bottom of the page interrupt running tasks, and those tasks are not redone by themselves.

## Find out why an answer was slow or failed

1. Open "Chat Turns" on the Diagnostics page.
2. Search for the first few words of that message, or filter the results to "Failed".
3. Click it and look at "Steps". The step marked "Longest" is where the most time went.
4. The failed step shows an error code, with the related logs below it.

| Longest or failed step | Usually means |
| --- | --- |
| Model | The model or the network is slow. Switch to a faster model, or see [Model Won't Connect](../trouble/model-offline.en.md) |
| Voice | Speech synthesis is slow; see [Voice](../talk/voice.en.md) |
| Tool | She is looking something up or working with something else |

It also shows how long this answer took, what it cost and which model it used. The list only covers the last 24 hours.

## Check memory and processor use

1. Open "Overview" on the Diagnostics page. Every service with its own process shows its processor and memory use in the list.
2. Find the row with the largest numbers, and see whether its curve keeps rising. Switch between processor and memory at the top right.
3. Click "Logs" to see what it is busy with. You can restart the Background Service and the Operator view here; while the Operator is hidden, the Operator view's row has "Show Operator" instead.

## Extra settings

### Settings › About

| Setting | What it does |
| --- | --- |
| [Log Folder](app:settings/about/logdir) | Opens the folder where logs are kept |
| [Background Service](app:settings/about/agentd) | Shows whether it is running. If it isn't working normally, click "Go to Diagnostics" |
| [Launch Parameters](app:settings/about/devparams) | Read only. To change them, click "Open Config File". Leave them alone if you're not sure what they mean: a mistake there can keep the app from opening |

### Settings › AI Engine

Some rows only appear when the matching AI Engine is selected.

| Setting | What it does |
| --- | --- |
| API URL | That service's API address. Only change it when you connect your own service |
| Runtime Source | Use the Pi that comes with the app, or the Pi installed on your computer |
| Pi Built-in Tools | Read only: whether each Pi tool can be used |
| Executable | Where the AI Engine program is on your computer |

## Other extras

- "Diagnostics" on the right of Home, and "Chat Turns" and "Logs" in search.
- The frame rate on the Operator card.
- The menu of each chat message gets "View This Turn in Diagnostics".
- "Chat Turns" in task details.
- The view cube on the Operator page, and the time taken by voice previews.
- A dance's expression count, camera cuts and field of view; the frame rate and latency of motion capture; the AI Engine, model and time in an episode's source.
- "Logs" next to each service on the Features page.
- Right-click the app icon: the menu has "Diagnostics" and "Chat Turns".

## Where the logs are

The most complete view is the "Logs" tab on the Diagnostics page. If you want the files, click "Open" next to "Log Folder" in [Settings › About](app:settings/about/logdir). To find them yourself:

| System | Location |
| --- | --- |
| Mac | `~/Library/Application Support/local.agenticcomplex.companion/logs/` |
| Windows | `%APPDATA%\local.agenticcomplex.companion\logs\` |

> [!WARNING]
> Logs may contain file names and the original error text. Look through them before you send them to anyone. When asking for help, [Copy Diagnostics](../trouble/copy-diagnostics.en.md) is usually all that's needed.
