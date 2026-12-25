---
id: coding-sessions
group: sense
title: Agent Sessions
order: 5
plugin: coding_sessions
target: {"page":"features","item":"plugins.coding_sessions"}
related: review, daily-brief, dispatch-tasks, other-kernels
---

While you work with Claude Code or Codex in a terminal, the Operator keeps an eye on them for you. When one hits an error or waits for your approval, a mark appears next to her. You can also approve Claude Code’s requests right on the desktop. It is off by default.

If you have never used these two tools, you do not need this feature.

## Turn it on

1. In [Features › Agent Sessions](app:features/plugins.coding_sessions), click “Turn On” and wait a few seconds.
2. Start Claude Code or Codex in a terminal as usual and give it something to do.

You do not need to change the settings of these two tools. She reads the session records they keep on your computer, and only the parts written after you turned the feature on.

## Where to see it

| Where | What you see |
| --- | --- |
| The mark next to her | A session is waiting for your approval, or hit an error |
| “In Progress” on the [Tasks](app:tasks) page | Claude Code requests waiting for your approval |
| [Daily Report](app:overview) | Sessions that hit an error or waited for you that day |
| [Memory › Projects](app:memory/projects) | Sessions organized into projects. See [Recap and Projects](review.en.md) |
| [Tasks › Scheduled](app:tasks/sched) | When you create a scheduled task, you can choose “After Agent Session” as its start |

The last three need their own features turned on.

Tasks you have her send to Claude Code or Codex are also on the Tasks page. See [Tasks & Schedules](../tasks/dispatch-tasks.en.md).

## Approve Claude Code on the desktop

Claude Code asks you before it runs a command or changes a file. Once “Claude Code Desktop Approvals” is installed, this question becomes a card on the desktop, so you do not have to switch back to the terminal. Codex is not supported. You still approve it in its own interface.

### Install

1. Open [Claude Code Desktop Approvals](app:features/hooks).
2. Next to “Preview Changes”, click “Run in Terminal” to see what would change. This step writes nothing.
3. Next to “Confirm and Install”, click “Run in Terminal”, read the command shown, and click “OK”. It runs directly in the terminal, on Mac and Windows alike, with no pasting.
4. Come back and click “Check Again”. When it shows “Installed”, you are done.

> [!NOTE]
> Installing changes your Claude Code user settings file `~/.claude/settings.json`: it adds one rule, “ask Agentic Complex first when permission is needed”. Nothing else changes. It applies to all your projects.

### Approve or deny

The card shows what is about to run and how many seconds are left.

| Action | Effect |
| --- | --- |
| Approve | Allows this one time only |
| Deny | Does not allow it. On the Tasks page you can write a reason under “Details” |
| Allow similar actions for this session | Check it on the Tasks page and then approve. Similar actions in this session are not asked again. Deleting, pushing, publishing and actions marked dangerous do not offer it and ask every time |
| Collapse | Puts it aside to handle later on the [Tasks](app:tasks) page |

Dangerous actions, such as deleting a folder or a force push, are marked in red with the danger spelled out. To approve one, click “Approve” and then “Confirm”; the keyboard works the same way.

If you do nothing for about 55 seconds, the request goes back to the terminal and you answer it there; [Messages](app:inbox) keep a line about it. The mark beside her stays until you answer, or until nothing new has happened there for half an hour. If you answer in the terminal first, the card goes away by itself. While the app is not open, Claude Code asks you in the terminal as usual.

### Undo the installation

In [Claude Code Desktop Approvals](app:features/hooks), click “Uninstall” and confirm once more. Only the added rule is removed. The session records stay.

## Turn it off

In [Features › Agent Sessions](app:features/plugins.coding_sessions), click “Turn Off”.

> [!WARNING]
> Turning it off asks you first. It turns off only when you click “Turn Off and Delete”. The session content she recorded and the projects organized from it are deleted. All segments in [Recap](review.en.md) and the daily and weekly reports that used them are deleted too. This cannot be undone. An installed desktop approval is uninstalled by itself, and requests still waiting for approval go back to the terminal, where you answer them. Claude Code’s and Codex’s own records are not affected.

## Privacy

- What she reads is stored on your computer. Each step is one short line: at most 2,000 characters of what you send, the first 1,500 of a reply, and a tool call’s command or file path, with one more sentence for a test or a failure. This text stays 24 hours. Session titles, project folders and the names of tools used stay 50 hours. Projects organized from them stay until you delete them.
- The feature itself uses no model usage. But when you chat with her, or when she writes reports or organizes projects, session content is sent to the model you chose.
- What you type to a coding tool is session content, and only this switch governs it. [Read What I Type](app:features/typing) covers the text in input fields; turning it off leaves session records and projects as they are, and session content not organized yet too. Turning off that switch, or any other that shares what is on screen, deletes only the screen observations and the daily and weekly reports that used them.
- Exclude by window title in the [Exclusion List](../privacy/filters.en.md), and sessions whose title or project folder matches are not recorded.
- While DND is on, she does not read sessions either.

## Common questions

**A session is running but is not on the Tasks page**: sessions you start yourself in a terminal are not listed on the Tasks page. Only requests waiting for your approval appear there.

**Approval is installed but no card appears**: first click “Check Again” and see whether it says “Installed”. Then restart any Claude Code that is running. Actions Claude Code already allows do not ask you.

**It says “Can’t check”**: Claude Code’s settings file cannot be read. First make sure Claude Code starts normally, then click “Check Again”.

**“Go to Terminal ↗” does not show that session**: on a Mac it only brings the program the session runs in to the front. Switch to the right window or tab yourself.

<!-- web -->

## Which files she reads

| Tool | Default location | If you moved it |
| --- | --- | --- |
| Claude Code | `~/.claude/projects` | Found through the environment variable `CLAUDE_CONFIG_DIR` |
| Codex | `~/.codex/sessions` | Found through the environment variable `CODEX_HOME` |

She only reads these files and never changes them.

## What installing changes

Installing adds one `PermissionRequest` entry under `hooks` in your Claude Code user settings. Each time permission is needed, Claude Code waits up to 65 seconds for it. If it does not answer, Claude Code asks you in the terminal as usual.

To undo it by hand, open `~/.claude/settings.json` and, under `PermissionRequest` in `hooks`, delete the entry whose command points to Agentic Complex. Keep the other entries.
