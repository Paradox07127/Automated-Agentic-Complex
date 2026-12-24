---
id: dispatch-tasks
group: tasks
title: Tasks & Schedules
order: 1
plugin: personal_agent
target: {"page":"features","item":"plugins.personal_agent"}
related: computer-use, coding-sessions, other-kernels, drop-file, usage-cap
---

Hand the Operator work that takes time. She does it in the background and tells you when it is done. For work you need done regularly, let her start on her own when the time comes. It is off by default.

## Before you start

1. **Connect a model**: every step in [Settings › AI Engine](app:settings/kernel) shows “Done”. If you have not connected one yet, see [AI Chat](../talk/ai-chat.md).
2. **Turn on the switch**: [Features › Tasks & Schedules](app:features/plugins.personal_agent). Wait a few seconds. Then you can assign tasks in [Chat](app:chat).
3. **Give her material** (optional): drag files or folders onto her, or click “＋” on the Chat page. This access expires after 24 hours.

Without material, a task that has to deliver files writes them into the app’s own folder, and no card appears. A task that does not deliver files gives you back some text. She can still read the files in the [Workspace](app:settings/kernel/workspace) folder. To change your other files, run commands, or read files elsewhere, she first shows a card and waits for your approval. If you turned off [Ask Before Writing Files or Running Commands](app:settings/kernel/piApproval), she no longer asks.

## Give her a task

| From where | How |
| --- | --- |
| Chat | Just say: “Turn these three meeting notes into a one-page summary, take your time”. Work that takes a while she moves to the background |
| Any page of the main window | Press ⌘N (Ctrl+N on Windows), or click “Assign Task” on the Tasks page. Chat opens, ready for you to type |
| Search | Press {key:hk_cmdk}, write what needs doing, and choose “Assign a task: …” |
| Drag files | Drag them onto her and choose “Analyze File” or “Ask the Operator…”. See [Drop Files on Her](../her/drop-file.md) |

When you ask her in chat to hand work to Claude Code or Codex, she first shows a confirmation card. The work starts only after you approve. If nobody answers the card within 10 minutes, it is dropped and the task does not run.

Once assigned, the task appears under “In Progress”. At most two run at the same time. The rest wait in line.

## Follow progress

| Tab | What is in it |
| --- | --- |
| [In Progress](app:tasks/run) | “Waiting on you” at the top, then “The Operator is on it” |
| [Scheduled](app:tasks/sched) | Scheduled tasks under “Suggested”, “On” and “Paused” |
| [History](app:tasks/done) | Past tasks by day. You can search by title or result |

A yellow mark on a tab means something is waiting for you. Click a task, and the right side shows which step it is on, the result and the delivered files. Claude Code and Codex sessions you start yourself in a terminal are not listed here. See [Agent Sessions](../sense/coding-sessions.md).

![The Tasks page: “Waiting on you” and “The Operator is on it” on the left; the steps, questions for you and delivered files of the selected task on the right](../../images/tasks-running.webp)

### Answer and approve

- **Waiting for your answer**: click an option to answer, and she goes on at once; or write your own, then click “Submit Answer”. Questions do not expire. If you do not want her to show question cards, turn off [Allow the Operator to Ask You via Question Cards](app:settings/kernel/k_ask).
- **Waiting for your approval**: check the command to run or the files to change, then click “Approve” or “Deny”. Her own requests are dropped if nobody answers within 3 minutes, and they do not run. Risky actions take two presses to approve.

### Add notes, stop and continue

- **Done, but not right**: a finished task goes straight to “History” and needs no confirmation from you. Open it, click “Add Notes and Continue” and write what needs changing. She goes on with the next version. For work handed to Claude Code or Codex, the note goes to its own session, and she tells you again when it is done.
- **Add Notes**: when a task stops to wait for your answer, click “Add Notes” (or press F) to add a line. She goes on with that line in mind. While she is working, the button is not there. To change direction, wait until she stops, then tell her.
- **Stop Task**: files already written are kept. A task she does on the spot in chat, not moved to the background, can still go on after you stop it: click “Add Notes and Continue” in its details. Tasks run in the background (moved there by her in chat, assigned from Search, or started by a schedule) and tasks handed to Claude Code or Codex cannot go on after you stop them.
- **Add Notes and Continue**: a task that is done, failed or was interrupted goes on with the note you write. If she was controlling the computer and one step was not confirmed, she looks at the screen before she goes on. When a file you asked for by its file name, such as report.md, was not written, the task counts as failed.
- **Manage sessions**: for work handed to Claude Code or Codex, click “⋯” to rename, archive or delete it. Deleting removes only the record in the app. Files in the working folder stay. A session that is running must be stopped first.

## Where the delivered files are

At the bottom of the task details is a strip, “What it delivered”. Click a file to open it. Right-click to show it in Finder (File Explorer on Windows), copy its path, or restore the previous version. Restoring writes a new version, and the old version stays.

Material you dragged in is never changed. The files she writes are saved in the app’s own folder. Files of tasks without a chosen folder are there too. Files she redoes at your request go into a new subfolder, and the version number counts on from the last one.

## Scheduled tasks

Tell her “Prepare the weekly report every Friday afternoon”, and she makes a suggestion. A suggestion does not run by itself. Go to [Tasks › Scheduled](app:tasks/sched) and click “Turn On”, or click “Edit Before Turning On” first.

To create one yourself:

1. On the “Scheduled” tab, click “New Scheduled Task”.
2. Write the “Title” and the “Instructions”. Each time it runs, she follows these words.
3. Choose a “Trigger”: “On Specific Days”, “Once a Week”, or “After Agent Session”.
4. Choose “Folder Access” if needed: which material she may read. Click “Add Folder” to choose a folder for her to read, then a folder for her output.
5. Choose a “Linked Chat” if needed: the chat topic the results are added to. Without one, it is a scheduled task on its own.
6. Click “Save Schedule”.

With “After Agent Session”, only Claude Code and Codex sessions that she started count. Sessions you start yourself in a terminal do not. You can also limit it to after Claude Code or Codex only, or to one project. Leave the project empty for all.

After you change the time, press Enter or click somewhere else, and “Next” shows when it starts next.

| What you want | How |
| --- | --- |
| Try it once now | Click “Run Now” |
| Change the time or instructions | Click “Edit” |
| Stop it for now | Turn off the switch next to the title |
| Delete it | Click “Delete Scheduled Task” |

> [!WARNING]
> Deleting a scheduled task also deletes its run records, and this cannot be undone. Tasks it already assigned are not deleted. They stay in “In Progress” and “History”. If you only want it off for now, turn off the switch.

A scheduled task with “Folder Access” pauses by itself when the access expires. Material you dragged in lasts only 24 hours. Folders added in [Folders with Access](app:features/scope) do not expire and work until you revoke them. For long-running repeated tasks, use an added folder, or make the task not depend on material.

## When she is not around

| Case | Result |
| --- | --- |
| She is hidden | Tasks go on, and scheduled tasks start as usual. She reports finished work when she comes back |
| The screen is locked | Tasks go on. She does not speak the report of finished work. The sound follows your setting in “Notifications”. Cards and messages still arrive, and you see them after you unlock |
| You turn off “Tasks & Schedules” | Running tasks pause, and go on when you turn it on again |
| The app quits | Running tasks are marked “Interrupted” and can go on. Tasks in line continue the next time you open the app |
| The app is not open, or the computer is asleep, when a scheduled task is due | If you open it within 6 hours, the task runs once to catch up. After more than 6 hours, this run is skipped |

## Cost and limits

> [!WARNING]
> Tasks are billed by model usage. With an external AI engine, they use that engine’s own account. The [Daily Spending Limit](app:settings/kernel/capUsd) does not stop tasks you assigned or scheduled tasks. Before you set it, read [Costs and the Daily Limit](../basics/usage-cap.md).

- With the built-in Pi engine, [Spending Limit per Run](app:settings/kernel/maxCost) covers each run. The default is 10 US dollars. When a run reaches it, the run stops.
- Turn off scheduled tasks you do not use. Each time one is due, it costs money.

## Common questions

**There is no “Scheduled” on the Tasks page**: “Tasks & Schedules” is not on.

**What happens when I revoke a folder**: click “Revoke” in [Folders with Access](app:features/scope). Tasks and chats that use that folder stop at once. Others are not affected. The titles of those tasks stay, and what they delivered is hidden. Quotes from it in memory records are removed too.

**A scheduled task stopped by itself**: most likely its “Folder Access” expired, or its linked chat is gone. Click “Edit”, choose again, and turn the switch back on.

**Can she click buttons on my computer for me**: not in tasks she runs by herself in the background. Ask her in chat instead. Tasks handed to Claude Code or Codex can, with Computer Control on. See [Computer Control](computer-use.md).

**I stopped it but still want it done**: for a task she did on the spot in chat, not moved to the background, open its details and click “Add Notes and Continue”. Tasks run in the background (including those assigned from Search and those started by a schedule) and tasks handed to Claude Code or Codex cannot go on. Assign a new one.
