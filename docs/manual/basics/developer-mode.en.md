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

Click "Diagnostics" on Home. Press Q, E or the number keys to switch tabs:

| Tab | What you can see | When to use it |
| --- | --- | --- |
| Overview | Whether the background service, AI Engine, desktop Operator and voice are working, and recent errors | Something doesn't work: look here first |
| Processes | How much processor and memory each process uses, with curves for the last 30 minutes | Your computer gets slow or hot |
| Frames & Load | Frame rate, graphics card and graphics memory use over the last 60 seconds | She doesn't move smoothly |
| Pipeline | Where each chat in the last hour got to and where it failed, and how many model calls were made today. Bar charts for 24 hours or 7 days are also available | It keeps failing at the same place, or usage seems high |
| State | Why she isn't starting conversations right now, and what she is doing | She has been silent for a long time |
| Chat Turns | The full course of every answer | An answer was slow or failed |
| Events | What happened, in time order | You want to know what came first |
| Behavior | Her energy and mood curves, and the reason behind each decision about what to do | You want to know why she made a certain move |
| Logs | Run logs of each part, which you can filter by source and level and search | Someone asks you for logs |

Press Space to pause updates so you can read the numbers.

> [!WARNING]
> "Restart Background Service" and "Restart All" at the bottom of the page interrupt running tasks, and those tasks are not redone by themselves. "Reset State…" in "Behavior" clears her energy, mood and history. This can't be undone; memories are not affected.

## Find out why an answer was slow or failed

1. Open "Chat Turns" on the Diagnostics page.
2. Search for the first few words of that message, or filter the results to "Failed".
3. Click it and look at "Steps". The step marked "Longest" is where the most time went.
4. The failed step shows an error code, with the related logs below it.

| Longest or failed step | Usually means |
| --- | --- |
| Model | The model or the network is slow. Switch to a faster model, or see [Model Won't Connect](../trouble/model-offline.md) |
| Voice | Speech synthesis is slow; see [Voice](../talk/voice.md) |
| Tool | She is looking something up or working with something else |

It also shows how long this answer took, what it cost and which model it used. The list only covers the last 24 hours.

## Check memory and processor use

1. Open "Processes" on the Diagnostics page.
2. Find the row with the largest numbers, and see whether its curve keeps rising.
3. Click "Logs" in that row to see what it is busy with, or click "Restart" to start it over.

## The memory pipeline

The [Memory](app:memory/about) page gets an extra "Pipeline" tab. It shows how what she sees turns into memories, step by step: Observe, Interpret, Consolidate, and finally the Memory Store.

When you think she should have remembered something but didn't, see which step it stopped at, and whether the screenshot quota for the last 24 hours has run out.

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
| Service Provider | Which service is used to call the model |
| API URL | That service's API address. Only change it when you connect your own service |
| AI Engine by Purpose | Use different models for chat, background work, judgments and so on |
| Runtime Source | Use the Pi that comes with the app, or the Pi installed on your computer |
| Pi Built-in Tools | Read only: whether each Pi tool can be used, and whether it needs your approval |
| Executable | Where the AI Engine program is on your computer |
| Input Price and Output Price for Unpriced Models | When a model has no public price, costs are estimated at these prices |

## Other extras

- "Diagnostics", "Chat Turns", "Logs" and "Pipeline" on the right of Home. The "Service" and "Operator" tags at the top can also be clicked.
- The frame rate on the Operator card.
- The menu of each chat message gets "View This Turn in Diagnostics".
- "Chat Turns" and "Assign Again" in task details.
- The view cube on the Operator page, and the time taken by voice previews. Changes to motion switches only take effect after you click "Save".
- A dance's expression count, camera cuts and field of view; the frame rate, latency and quality figures of motion capture; the AI Engine, model and time in an episode's source.
- "Logs" next to each service on the Features page.
- Right-click the app icon: the menu has "Diagnostics" and "Chat Turns".
- "Collaborate" is always in "Play" on the Quick Wheel.

## Where the logs are

The most complete view is the "Logs" tab on the Diagnostics page. If you want the files, click "Open" next to "Log Folder" in [Settings › About](app:settings/about/logdir). To find them yourself:

| System | Location |
| --- | --- |
| Mac | `~/Library/Application Support/local.agenticcomplex.companion/logs/` |
| Windows | `%APPDATA%\local.agenticcomplex.companion\logs\` |

> [!WARNING]
> Logs may contain file names and the original error text. Look through them before you send them to anyone. When asking for help, [Copy Diagnostics](../trouble/copy-diagnostics.md) is usually all that's needed.
