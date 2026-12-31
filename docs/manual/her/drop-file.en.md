---
id: drop-file
group: her
title: Drop files, text or links on her
order: 8
related: quick-input, dispatch-tasks, import-pack, filters
---

To have the Operator look at a file, a piece of text or a web page, drag it onto her and let go.

1. Drag it onto her body and let go. Files and folders can also go on her [chat panel](bubble.en.md).
2. A **Handed to Operator** card appears beside her. Choose one option.

| What you drop | What you can choose |
| --- | --- |
| A file or folder | Ask the Operator, Read File (Read Folder), Analyze File (Analyze Folder; writes a separate summary file) |
| A link | Ask the Operator, Read Page |
| A piece of text | Ask the Operator, Translate, Explain |

> [!WARNING]
> Only **Ask the Operator** opens the input box so you can write a line before sending. The others send as soon as you click them. If you do not want to send, click ✕ at the top right.

**Read Page** needs [Allow the Operator Online](app:settings/kernel/webAccess). When the AI engine is Pi, reading, analyzing and **Read Page** also need [Tasks & Schedules](app:features/plugins.personal_agent), which is off by default. Without it, files and links have only **Ask the Operator**; text still has **Translate** and **Explain**; a file dropped on the chat panel then gets a note there that files can’t be attached, while character, dance and motion files are still imported. When you drop several kinds of things together, the input box opens directly.

## Which files she can read

| Type | Size |
| --- | --- |
| Text, code, text tables (`.md`, `.txt`, `.csv`, `.json` and so on) | Up to 1 MB |
| PDF, Word, Excel, PowerPoint | Up to 50 MB. A long one is read in parts of at most 32,000 characters, to its end |
| Images (`.png`, `.jpg`, `.gif`, `.webp`) | The model must support images |

At most 16 at a time. She can read the files and folders you drop on her until you [revoke the access](app:features/scope) or delete that chat. With History Retention at 7 or 30 days, those used only in chat expire together with that part of the chat; those you gave her a task with do not. To have her read files in a zip, unzip it first, then drop them: a `.zip` counts as an Operator Pack, see the next section.

## Operator, motion and dance files

- `.acchar`, `.zip`, `.vrm`, `.pmx`, `.glb`, `.gltf` or `.fbx`: opens the [Operator](app:character) page to import it as an Operator; she does not read what is inside. See [Import and Manage Operator Packs](../character/import-pack.en.md).
- `.vmd`, optionally with one audio file: opens [Operator › Dance](app:character/mmd) to import it into the dance library. Turn on the [Dance](app:features/plugins.dance) feature first.
- `.bvh` or `.vrma`: imported directly as motions of the current Operator. Only the first one is imported at a time.

## Drop her on a window

To ask about something in a window, drag her there: drag her over that window, hold {key:hk_ask} and let go (you can change the key in [Settings › Shortcuts](app:settings/keys/hk_ask)). The input box opens with that window attached.

This needs [Read My Screen](app:features/plugins.screen_reading) turned on, and **Read Text on Screen** turned on in [Features › Screen Awareness](app:features/wintext). Both are off by default. On a Mac it also needs the Accessibility permission: go to [Settings › Privacy & Data › System Permissions](app:settings/privacy/perms), find **Accessibility**, click **Open System Settings**, allow Agentic Complex, then come back and click **Check Again**. On Windows this key and the one that turns the camera are both Alt at first: start dragging, then press Alt; pressing Alt first turns the camera instead.

What you send her goes to the model you chose. The [Exclusion List](../privacy/filters.en.md) covers what she looks at on the screen by herself, not files you hand to her.
