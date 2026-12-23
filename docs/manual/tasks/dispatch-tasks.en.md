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
2. **Turn on the switch**: [Features › Tasks & Schedules](app:features/plugins.personal_agent). Wait a few seconds. Then you can assign tasks on the [Tasks](app:tasks) page of the main window.
3. **Give her material** (optional): drag files or folders onto her, or click “＋” on the Chat page. This access expires after 24 hours.

Without material, a task that has to deliver files writes them into the app’s own folder, and no card appears. A task that does not deliver files gives you back some text. She can still read the files in the [Workspace](app:settings/kernel/workspace) folder. To change your other files, run commands, or read files elsewhere, she first shows a card and waits for your approval. If you turned off [Ask Before Writing Files or Running Commands](app:settings/kernel/piApproval), she no longer asks.

## Give her a task

| From where | How |
| --- | --- |
| Chat | Just say: “Turn these three meeting notes into a one-page summary, take your time”. Work that takes a while she moves to the background |
| Tasks page | Click “Assign Task”, or press ⌘N (Ctrl+N on Windows) |
| Search | Press {key:hk_cmdk}, write what needs doing, and choose “Assign a task: …” |
| Drag files | Drag them onto her and choose “Analyze File” or “Ask the Operator…”. See [Drop Files on Her](../her/drop-file.md) |

When you ask her in chat to hand work to Claude Code or Codex, she first shows a confirmation card. The work starts only after you approve. If nobody answers the card within 10 minutes, it is dropped and the task does not run.

### Fill in a form on the Tasks page

1. Click “Assign Task”.
2. Under “Assign To”, choose her. To hand the work to Claude Code or Codex, choose “Agent Session”. For this, turn on [Agent Sessions](../sense/coding-sessions.md) first.
3. Write the “Title” and “Task Details”. Say clearly what counts as done.
4. Fill in the options below as needed, and click “Assign Now”.

| Option | What it does |
| --- | --- |
| When | “Now”, or “On a Schedule” |
| Folder Access | Which material she may read for this task. Click “Add Folder” to choose a folder for her to read, then a folder for her output. The access lasts until you revoke it |
| Goal | Puts the task under a goal |
| Expected Output | Under “Acceptance Criteria”. Write the file name you want. `.md`, `.txt`, `.csv` and `.json` are supported |
| Required Sections | Also under “Acceptance Criteria”. Separate them with commas |

When you hand work to Claude Code or Codex, you fill in “Folder” and “Permissions”:

| Permissions | Claude Code | Codex |
| --- | --- | --- |
| Read Only (default) | You approve every change | Cannot change files |
| Can Edit Files in Folder | Accepts changes by itself | Can change files in this folder |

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

- **Waiting for your answer**: click an option, or write your own, then click “Submit Answer”. Questions do not expire. If you do not want her to show question cards, turn off [Allow the Operator to Ask You via Question Cards](app:settings/kernel/k_ask).
- **Waiting for your approval**: check the command to run or the files to change, then click “Approve” or “Deny”. Her own requests are dropped if nobody answers within 3 minutes, and they do not run. Risky actions can be approved only with the mouse.
- **Waiting for your review**: look over the delivered files, then click “Accept version 1”, or click “Reject” and write what needs changing. She goes on with the next version.

### Add notes, stop and continue

- **Add Notes**: when a task stops to wait for your answer or review, click “Add Notes” (or press F) to add a line. She goes on with that line in mind. While she is working, the button is not there. To change direction, wait until she stops, then tell her.
- **Stop Task**: files already written are kept. A task she does on the spot in chat, not moved to the background, can still go on after you stop it: click “Add Notes and Continue” in its details. Tasks run in the background (moved there by her in chat, assigned on the Tasks page, or started by a schedule) and tasks handed to Claude Code or Codex cannot go on after you stop them.
- **Add Notes and Continue**: a task that failed, was interrupted or was rejected goes on from where it stopped.
- **Manage sessions**: for work handed to Claude Code or Codex, click “⋯” to rename, archive or delete it. Deleting removes only the record in the app. Files in the working folder stay. A session that is running must be stopped first.

## Where the delivered files are

At the bottom of the task details is a strip, “What it delivered”. Click a file to open it. Right-click to show it in Finder (File Explorer on Windows), copy its path, or restore the previous version. Restoring writes a new version, and the old version stays.

Material you dragged in is never changed. The files she writes are saved in the app’s own folder. Files of tasks without a chosen folder are there too. Files redone after a rejection go into a new subfolder, and the version number counts on from the last one.

## Scheduled tasks

Tell her “Prepare the weekly report every Friday afternoon”, and she makes a suggestion. A suggestion does not run by itself. Go to [Tasks › Scheduled](app:tasks/sched) and click “Turn On”, or click “Edit Before Turning On” first.

To create one yourself:

1. On the “Scheduled” tab, click “New Scheduled Task”.
2. Write the “Title” and the “Instructions”. Each time it runs, she follows these words.
3. Choose a “Trigger”: “On Specific Days”, “Once a Week”, or “After Agent Session”.
4. Choose a “Linked Chat” if needed: the chat topic the results are added to. Without one, it is a scheduled task on its own.
5. Click “Save Schedule”.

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

**I stopped it but still want it done**: for a task she did on the spot in chat, not moved to the background, open its details and click “Add Notes and Continue”. Tasks run in the background (including those assigned on the Tasks page and those started by a schedule) and tasks handed to Claude Code or Codex cannot go on. Assign a new one.
