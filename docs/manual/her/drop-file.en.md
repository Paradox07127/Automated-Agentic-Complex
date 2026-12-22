---
id: drop-file
group: her
title: Drop files, text or links on her
order: 8
related: quick-input, dispatch-tasks, import-pack, filters
---

To have the Operator look at a file, a piece of text or a web page, drag it onto her and let go.

1. Drag it onto her body and let go.
2. A **Handed to Operator** card appears beside her. Choose one option.

| What you drop | What you can choose |
| --- | --- |
| A file or folder | Ask the Operator…, Read File (Read Folder), Analyze File (Analyze Folder; writes a separate summary file) |
| A link | Ask the Operator…, Read Page |
| A piece of text | Ask the Operator…, Translate, Explain |

> [!WARNING]
> Only **Ask the Operator…** opens the input box so you can write a line before sending. The others send as soon as you click them. If you do not want to send, click ✕ at the top right.

Reading, analyzing and **Read Page** need [Tasks & Schedules](app:features/plugins.personal_agent) turned on first. It is off by default. Without it, there is only **Ask the Operator…**. When you drop several kinds of things together, the input box opens directly.

## Which files she can read

| Type | Size |
| --- | --- |
| Text, code, text tables (`.md`, `.txt`, `.csv`, `.json` and so on) | Up to 1 MB |
| PDF, Word, Excel, PowerPoint | Up to 50 MB; at most 100,000 characters are taken |
| Images (`.png`, `.jpg`, `.gif`, `.webp`) | The model must support images |

At most 16 at a time. A `.zip` cannot be read; she is only told where it is. Unzip it first, then drop it.

## Motion and dance files

- `.vmd`, optionally with one audio file: opens [Operator › Dance](app:character/mmd) to import it into the dance library. Turn on the [Dance](app:features/plugins.dance) feature first.
- `.bvh` or `.vrma`: imported directly as motions of the current Operator. Only the first one is imported at a time.

## Drop her on a window

To ask about something in a window, drag her there: drag her over that window, hold Option (Alt on Windows) and let go. The input box opens with that window attached.

This needs **Read Window Text** turned on first in [Features › Screen Awareness](app:features/wintext). On a Mac it also needs the Accessibility permission: go to [Settings › Privacy & Data › System Permissions](app:settings/privacy/perms), find **Accessibility**, click **Open System Settings**, allow Agentic Complex, then come back and click **Check Again**. On Windows, start dragging first, then press Alt; pressing Alt first turns the camera instead.

What you send her goes to the model you chose. The [Exclude List](../privacy/filters.md) covers what she looks at on the screen by herself, not files you hand to her.
