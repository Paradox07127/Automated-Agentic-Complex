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

1. In [Features › Agent Sessions](app:features/plugins.coding_sessions), turn on the switch and wait a few seconds.
2. Start Claude Code or Codex in a terminal as usual and give it something to do.

You do not need to change the settings of these two tools. She reads the session records they keep on your computer, and only the parts written after you turned the feature on.

## Where to see it

| Where | What you see |
| --- | --- |
| [Tasks › Sessions](app:tasks/sessions) | Every session you started in a terminal: how it stands, and what this turn did |
| The mark next to her | A session is at work, is waiting for your approval, or hit an error. Click it to open that session |
| “In Progress” on the [Tasks](app:tasks) page | Claude Code requests waiting for your approval |
| [Daily Report](app:overview) | Sessions that hit an error or waited for you that day |
| [Memory › Projects](app:memory/projects) | Sessions organized into projects. See [Recap and Projects](review.en.md) |
| [Tasks › Scheduled](app:tasks/sched) | When you create a scheduled task, you can choose “After Agent Session” as its start |

The last three need their own features turned on.

Under “Sessions”, those waiting on you come first. Click a session, and the right side shows what you said, its last reply, the files it changed, whether the tests passed and what is left; “What Happened” has every step. The keys at the bottom:

| Key | What it does |
| --- | --- |
| Go to Terminal | Brings the program the session runs in to the front |
| Tell Me When Done | Reminds you once when this turn is done. Click “Reminder Set” to cancel it |
| Ask the Operator | Opens Chat with the session already named in the input. Add what you want to ask |
| Have the Operator Continue | Opens Chat. Add what to do and send it, and she takes over. Needs Tasks & Schedules turned on |

You can also just ask her: “Where did the upload session stop?” or “Why did the Codex tests fail?” She reads that session and tells you. When she brings up a session herself, click the button on her bubble and she reads that same one. She knows sessions by title: the name you gave comes first, then the one Claude Code made; without either, she goes by the first thing you said in it when you ask, and by the project folder when she brings it up. She can only read, not reply in it for you.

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

If you do nothing for about 55 seconds, the request goes back to the terminal and you answer it there; “Messages” in the [Mailbox](app:inbox) keeps a line about it. The mark beside her stays until you answer, or until nothing new has happened there for half an hour. If you answer in the terminal first, the card goes away by itself. While the app is not open, Claude Code asks you in the terminal as usual.

### Undo the installation

In [Claude Code Desktop Approvals](app:features/hooks), click “Uninstall” and confirm once more. Only the added rule is removed. The session records stay.

## Turn it off

In [Features › Agent Sessions](app:features/plugins.coding_sessions), turn off the switch.

> [!WARNING]
> Clicking “Turn Off and Delete” deletes the sessions the app recorded, project updates and reports based on them, and all raw screen records and screenshots. This cannot be undone. [Recap](review.en.md) keeps segments based solely on screen activity. The app uninstalls desktop approvals and returns pending requests to your terminal. Claude Code and Codex keep their own records.

## Privacy

- What she reads is stored on your computer. Each step is one short line: at most 2,000 characters of what you send, the first 1,500 of a reply, and a tool call’s command or file path, with one more sentence for a test or a failure. This text stays 24 hours. Session titles, project folders and the names of tools used stay 50 hours. Projects organized from them stay until you delete them.
- When you ask about a session, or accept her offer to look, she reads Claude Code’s or Codex’s own record of it on the spot. It is fuller than the lines above and includes command output. She reads only what came after she began to follow the session, at most 50 hours back. Keys are masked, and what she reads is sent to the model you chose.
- The feature itself uses no model usage. But when you chat with her, or when she writes reports or organizes projects, session content is sent to the model you chose.
- Agent Sessions controls what the app records from your conversations with coding tools. Turning off [Read What I Type](app:features/typing) clears raw screen records and deletes summaries, memories and reports that used that option. Session records stay, including any that she has yet to organize.
- Exclude by window title in the [Exclusion List](../privacy/filters.en.md), and sessions whose title or project folder matches are not recorded.
- While Do Not Disturb is on, she does not read sessions either.

## Common questions

**A session is running but is not under “Sessions”**: while Do Not Disturb is on, she does not read sessions; they come back when it ends. Sessions on the [Exclusion List](../privacy/filters.en.md) are not listed either.

**It says “Couldn’t find the record of this session”**: Claude Code’s or Codex’s own record was deleted or moved.

**It says “Nothing new since you turned the feature on”**: she reads only what was written after you turned the feature on. Say something more in that session and it appears.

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
