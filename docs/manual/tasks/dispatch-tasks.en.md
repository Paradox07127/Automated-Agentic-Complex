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

1. **Connect a model**: no note under the engine cards in [Settings › AI Engine](app:settings/kernel) asks you to fix something. If you have not connected one yet, see [AI Chat](../talk/ai-chat.en.md).
2. **Turn on the feature**: in [Features › Tasks & Schedules](app:features/plugins.personal_agent), turn on its switch. Wait a few seconds. Then you can assign tasks in [Chat](app:chat).
3. **Give her material** (optional): drag files or folders onto her, or click “＋” on the Chat page. She can read it until you revoke the access or delete that chat.

Files go where you ask for them. When you name no place, they go into the app’s own folder, and no card appears. She tells you the file name and the folder. A task that does not deliver files gives you back some text. She can still read the files in the [Workspace](app:settings/kernel/workspace) folder. Whether she asks before she changes your other files, runs commands, or reads files elsewhere depends on [Whether the Operator Asks Before Acting](app:settings/kernel/approvalMode). It is “Automatic” at first: she asks about things like deleting or sending only when you did not ask for them.

## Give her a task

| From where | How |
| --- | --- |
| Chat | Just say: “Turn these three meeting notes into a one-page summary, take your time”. Work that takes a while she moves to the background |
| Any page of the main window | Press {key:hk_new}, or click “Assign Task” on the Tasks page. Chat opens, ready for you to type |
| Search | Press {key:hk_cmdk}, write what needs doing, and choose “Assign a task: …” |
| Drag files | Drag them onto her and choose “Analyze File” (“Analyze Folder” for a folder) or “Ask the Operator”. See [Drop Files on Her](../her/drop-file.en.md) |

Name a folder, or give its path, and she works there. Say “let Codex fix it” or “give it to Claude Code”, and they do the work. The first time a folder is used, she shows a card to ask you. For work by Claude Code or Codex you also choose whether it may only read or also change files. After you allow it, later work in that folder starts at once. If you chose read only, she asks again when the work has to change files. You approve this card on the [Tasks](app:tasks) page: on Home or beside her, click “Details” to get there. The card waits for you, and the work starts once you approve it. To be asked again, revoke the folder in [Folders with Access](app:features/scope). If you also allowed a folder around it, your choice for that one applies from then on: to be asked again, revoke that one too. Your whole home folder works too, but she asks every time, and your yes covers only that task.

Once assigned, the task appears under “In Progress”. At most four run at the same time, and the rest wait in line. A task that waits for your approval does not count, nor does one handed to Claude Code or Codex. When Claude Code has helpers at work, the task is done only once they are, however long that takes; a program it leaves running, such as a server, does not hold it up.

## Follow progress

| Tab | What is in it |
| --- | --- |
| [In Progress](app:tasks/run) | “Waiting on you” at the top, then “The Operator is on it” |
| [Sessions](app:tasks/sessions) | Claude Code and Codex sessions you start yourself in a terminal. It appears once [Agent Sessions](../sense/coding-sessions.en.md) is on |
| [Scheduled](app:tasks/sched) | [Reminders](../talk/reminders.en.md) first, then scheduled tasks under “On” and “Paused” |
| [History](app:tasks/done) | Past tasks by day. You can search by title or result |

A yellow mark on a tab means something is waiting for you. Click a task, and the right side shows which step it is on, the result and the delivered files. Until it is done, it also shows how she understood the task; if she got it wrong, just tell her.

![The Tasks page: “Waiting on you” and “The Operator is on it” on the left; the steps, questions for you and delivered files of the selected task on the right](../../images/tasks-running.webp)

### Answer and approve

- **Waiting for your answer**: click an option to answer, or write your own and click “Submit Answer”; she goes on at once, or after her current round when she is busy. You can also just say it in chat: when what you say answers the question, the card closes and she goes on; when it is about something else, she replies to that and the question keeps waiting for you. Questions do not expire. If you do not want her to show question cards, turn off [Allow the Operator to Ask You via Question Cards](app:settings/kernel/k_ask).
- **Waiting for your approval**: check the command to run or the files to change, then click “Approve” or “Deny”. She waits until you answer, and nothing runs before you do; when you stop the task, the card goes away. Risky actions take two presses to approve.

### Add notes, stop and continue

- **Done, but not right**: a finished task goes straight to “History” and needs no confirmation from you. When a file you asked for by name (such as “write it to report.md”) was not found, the result says so at its start. Open the task, click “Add Notes and Continue” and write what needs changing. She goes on with the next version. For work handed to Claude Code or Codex, the note goes to its own session, and she tells you again when it is done.
- **Change it halfway**: just say it in chat, such as “make the title of the weekly report blue”. She passes your words to the work under way. If the engine cannot take them at that moment, it finishes its current round first and then makes the change. When several tasks are open and she cannot tell which one you mean, she asks.
- **Add Notes**: while she is working, or when a task stops to wait for your answer, click “Add Notes” (or press F) to add a line. She goes on with that line in mind. You can also just say it in chat. For work handed to Claude Code or Codex, write it under “Message the agent session” in the details.
- **Stop Task**: say “stop that one” in chat, or click “Stop Task” in the details. Files already written are kept. To go on after a stop, click “Add Notes and Continue” in the details, or say “carry on” in chat. A note that Claude Code or Codex had not read before the stop goes along. Work you stopped before approving it cannot go on: ask for it again.
- **Add Notes and Continue**: a task that is done, failed, stopped or was interrupted goes on with the note you write, on the AI engine you have chosen now; so does one you tell to carry on in chat. A task she did on the spot in chat goes on as a new background task, and the page moves to it. If she was controlling the computer and one step was not confirmed, she looks at the screen before she goes on.
- **Manage sessions**: for work handed to Claude Code or Codex, click “⋯” to rename, archive or delete it. Deleting removes only the record in the app. Files in the working folder stay. A session that is running must be stopped first.

## Where the delivered files are

At the bottom of the task details is a strip, “What it delivered”. Click a file to open it. Right-click to show it in Finder (File Explorer on Windows) or copy its path. When a previous version was kept, the menu also has an item such as “Restore v1”. Restoring writes a new version, and the old version stays. For work you asked for in Chat, the files are also listed under her reply.

Material you dragged in is never changed. The files she writes are saved in the app’s own folder. Files of tasks without a chosen folder are there too. Files she redoes at your request go into a new subfolder, and the version number counts on from the last one.

## Scheduled tasks

Tell her “Prepare the weekly report every Friday afternoon”, or “Tidy up my Downloads folder at 8 tonight”. She saves it turned on, and starts on her own when the time comes. To change its time, turn it off, delete it or run it now, just tell her too: it applies at once, without a card. If one was deleted by mistake, ask her to set it up again. [Tasks › Scheduled](app:tasks/sched) shows them all, and you can change them there yourself.

To create one yourself:

1. On the “Scheduled” tab, click “New Scheduled Task”.
2. Write the “Title” and the “Instructions”. Each time it runs, she follows these words.
3. Choose a “Trigger”: “Once”, “On Specific Days”, or “After Agent Session”.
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
> Deleting a scheduled task cannot be undone. Tasks it already assigned are not deleted. They stay in “In Progress” and “History”. If you only want it off for now, turn off the switch.

A scheduled task with “Folder Access” pauses by itself when the access ends. Material you dragged in and folders added in [Folders with Access](app:features/scope) work until you revoke them. Material you dragged in and used in one chat only also ends when you delete that chat, and with History Retention at 7 or 30 days, material used only in chat expires with it.

## When she is not around

| Case | Result |
| --- | --- |
| She is hidden | Tasks go on, and scheduled tasks start as usual. When work is done she leaves a line in the chat, without a sound |
| The screen is locked | Tasks go on. When work is done she waits and tells you once you unlock. The sound follows your setting in “Notifications”. Cards and messages still arrive, and you see them after you unlock |
| You turn off “Tasks & Schedules” | At once, running tasks pause. They go on when you turn it on again, with any note they had not read yet. Cards that still ask you to start work go away and come back then |
| The app quits | Running tasks are marked “Interrupted”. She tells you in the chat the next time you open the app, and goes on when you say so. Tasks in line continue the next time you open the app, and cards that still ask you to start work come back |
| The computer is asleep when a scheduled task is due | If the app stays open, the task runs once when the computer wakes, however many runs fell in the sleep |
| The app is not open when a scheduled task is due | If you open it within 6 hours, the task runs once to catch up. After more than 6 hours, this run is skipped, and the list shows “Last Run Didn’t Finish” with the reason |
| “Tasks & Schedules” is off when a scheduled task is due | This run is skipped and is not done later when you turn it on again |

## Cost and limits

> [!WARNING]
> Tasks are billed by model usage. With an external AI engine, they use that engine’s own account. The [Daily Spending Limit](app:settings/kernel/capUsd) does not stop tasks you assigned or scheduled tasks. Before you set it, read [Costs and the Daily Limit](../basics/usage-cap.en.md).

- With the built-in Pi engine, [Spending Limit per Run](app:settings/kernel/maxCost) covers each run. The default is 10 US dollars. When a run reaches it, the run stops. It does not apply with a ChatGPT account.
- Turn off scheduled tasks you do not use. Each time one is due, it costs money.

## Common questions

**“Scheduled” shows only reminders and no way to create a scheduled task**: “Tasks & Schedules” is not on.

**There is no “Scheduled” on the Tasks page**: “AI Chat” is not on.

**What happens when I revoke a folder**: click “Revoke” in [Folders with Access](app:features/scope). Tasks and chats that use that folder stop at once. Others are not affected: work in an inner folder that you allowed separately, and work that you allowed just once, goes on. Work by Claude Code or Codex shows “Stopped” and does not go on by itself: ask for it again in chat, and she asks you first. The titles of those tasks stay, and what they delivered is hidden. Quotes from it in memory records are removed too.

**A scheduled task stopped by itself**: most likely its “Folder Access” was revoked, or its linked chat is gone. Click “Edit”, choose again, and turn the switch back on.

**Can she click buttons on my computer for me**: not in tasks she runs by herself in the background. Ask her in chat instead. Tasks handed to Claude Code or Codex can, with Computer Control on. See [Computer Control](computer-use.en.md).

**I stopped it but still want it done**: click “Add Notes and Continue” in the task’s details and write what to change, or tell her “carry on” in chat.
