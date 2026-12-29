---
id: local-data
group: privacy
title: Local data, where it is kept and how to delete it
order: 2
target: {"page":"settings","group":"privacy","item":"delall"}
related: filters, memory, copy-diagnostics, install
---

Your chats with her, her memories and her activity records are all kept on your own computer. There is no copy in the cloud.

> [!NOTE]
> For her to answer, what you say to her has to be sent to the model service you chose. What is sent there is kept under that provider's rules and cannot be deleted from here. With a local model, your chats are not sent to a model provider. But if you connected a web search service, use an online voice service or turned on Live Desktop Collaboration, the search terms, the text to be spoken and the shared view still go to that service. See [Exclusion List and Redaction](filters.en.md).

## How long things are kept

Chats and memories are kept until you delete them. What she gets from watching the screen deletes itself when it expires:

| Content | Kept for |
| --- | --- |
| Screenshots | 2 hours |
| Text read from the screen, action timeline | 24 hours |
| Ten-minute summaries | 30 days (7 days when History Retention is 7 days) |
| How long each app was used | 7 days |
| Time per kind of app in each hour (kept while Screen Awareness is on) | 30 days (7 days when History Retention is 7 days) |
| How long she sat, stood and walked in each hour, and which motions she played | 30 days (7 days when History Retention is 7 days) |
| Her time on the desktop, how often you clicked or dragged her | As long as History Retention says |
| Daily and weekly reports | 30 days (7 days when History Retention is set to 7 days) |
| Run details of each chat turn and task | 30 days (7 days when History Retention is set to 7 days) |

Run records and logs are kept forever by default. You can change this to 7 or 30 days in [History Retention](app:settings/privacy/archive). Whatever it says, run details stay 30 days at most.

## Deleting

| What to delete | Where |
| --- | --- |
| Screen content she saw recently | [Features › Screen Awareness › Clear Recent Observations](app:features/delrecent). Choose 15 min, 1 hour or Today |
| All activity records | [Features › Screen Awareness › Clear Activity Records](app:features/delact). Sorted projects are not deleted. See [Recap and projects](../sense/review.en.md) |
| One memory, or all memories | The [Memory](app:memory) page |
| Everything | [Delete All Local Data](app:settings/privacy/delall) |

**Delete All Local Data**: read this before you click:

| Deleted | Kept |
| --- | --- |
| All chats and memories | Settings, lists, API Keys and sign-ins |
| Tasks, reminders, daily reports and activity records; cards on the desktop, unread and recent messages | Operators, appearance and dances |
| Generated and captured motions | Downloaded voice models |
| Folders you gave access to; you have to give access again | Files she already finished and handed to you |
| Run records and logs | |

Tasks that are running stop, and the background service restarts by itself.

> [!WARNING]
> Deleted data cannot be brought back. To keep a copy of your memories, export them first under **Manage** on the [Memory](app:memory) page.

## Where it is kept

| Content | Mac | Windows |
| --- | --- | --- |
| Chats, memories, activity records | `~/Library/Application Support/AgenticComplex/agentd/` | `%LOCALAPPDATA%\Agentic Complex\agentd\` |
| Settings, logs, Operators and dances | `~/Library/Application Support/local.agenticcomplex.companion/` | `%APPDATA%\local.agenticcomplex.companion\` |
| Page logs | `~/Library/Logs/AgenticComplex/` | `%LOCALAPPDATA%\Agentic Complex\Logs\` |
| Voice models | `~/Library/Application Support/AgenticComplex/` | `%LOCALAPPDATA%\Agentic Complex\` |
| API Keys and sign-ins | The system Keychain, under the name Agentic Complex | Stored encrypted; only your Windows account can read them |

**Open** next to [Data Folder](app:settings/privacy/datadir) opens the folder in the second row. Your chats and memories are not in it.

Apart from API Keys and sign-ins, the files are not encrypted. Anyone and any program using your account on this computer can read them, and backup software takes them along too.

When an app update changes how reminders and scheduled tasks are stored, it first saves a copy of the old ones in the same folder as your chats. The copy is deleted after 14 days.

Your chats, memories, reminders and tasks are backed up once a day in the same folder; only the latest backup is kept. When you delete any of them, the backup is deleted at once too, and a new one is made from what is left within a minute. If the file that holds them is damaged, the background service puts this backup in its place at its next start, and a message in the Mailbox says from what time on things are missing. The damaged file is kept for 14 days; if you delete a chat or a memory in that time, it is deleted as well. If you delete something after the file was damaged and before that next start, the backup is deleted too, and there is none left to put back.

## Where it connects when you are not chatting

- **Updates**: at startup and every 6 hours after that, it connects to GitHub. Turn this off in [Check for Updates Automatically](app:settings/about/update).
- **Mailbox and Notices**: when you open Home, the Mailbox or the Notices window, it fetches them from GitHub and the documentation site.
- **Model downloads**: they start only when you click download.
- **Component list**: after each start of the background service, the first time you open [About](app:settings/about) in Settings, or while voice or Video Motion Capture is on in the Features page, and when the GPT-SoVITS engine or card table art you use is not downloaded yet, it fetches the list of installable components and versions from GitHub once.

None of these carry your account or your content. The app has no usage statistics and does not report crashes.

When you switch the AI Engine to [Codex](../tasks/other-kernels.en.md), Codex makes its own connections, which do not go through this app: Codex uses your sign-in (a ChatGPT account or an OpenAI API Key) to connect to OpenAI, and also connects to GitHub to check for new versions.

## Removing everything

Uninstalling the app does not delete the data. First use **Delete All Local Data**, then [uninstall](../start/install.en.md), then delete the folders in the table above. On a Mac, search for Agentic Complex in Keychain Access and delete the entries it finds.
