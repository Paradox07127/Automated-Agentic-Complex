---
id: memory
group: talk
title: Memory: See What She Remembers
order: 6
plugin: light_ai
target: {"page":"memory"}
related: ai-chat, local-data, usage-cap
---

She can remember a promise you made even when you change topics. When you switch Operators, shared memories such as your name and birthday follow you. Each Operator keeps her own memories. You can view and edit both kinds on the [Memory](app:memory) page.

## Have her remember something

There are two ways:

- **Write it yourself**. Open [Memory](app:memory), click “Add” under “Profile”, write it down, choose a category and click “Save”. Entries added here are shared. For a memory only one Operator should know, open her own memories first as described under “Which Operators know” below.
- **Tell her**: “Remember, I have no meetings on Friday afternoons.” She decides whether to keep it. Afterwards, check “Profile”.

To have her call you by another name, tell her “Call me Kobayashi”. She uses that name from her next reply.

## Change your picture

On the [Memory](app:memory) page, click the circle beside your name at the top left. Upload a picture of your own (PNG, JPG or WebP) or pick one that is there. It takes effect at once, and it stands beside each of your messages in chat.

An uploaded picture stays on this computer, cut to the square in its middle. When you change to another, that copy is deleted; your original file is not touched.

The same window also has a "Frame" that goes round your picture in chat; pick "No Frame" to have none. Some builds have no ready-made pictures or frames; use an image of your own then.

## When she remembers by herself

| When | What she looks at | What is kept |
| --- | --- | --- |
| While chatting | What you say | Takes effect at once; what she inferred is marked as her own inference |
| Each day after 4 am | The previous day’s chats, and what you wrote to her on the [Tasks](app:tasks) page | The same |

With [Screen Awareness](app:features/plugins.screen_awareness) on, the early-morning pass also looks at what you did on screen. If the app is not running in the early morning, it catches up the next time you open it. While she is hidden, she does not do it.

Sorting this out uses the model and costs a little of your quota.

## Edit, delete, don’t mention

When there are many entries, use “Search memories” at the top. The newest come first.

Open a memory and click “Edit”, or choose one of the other two under “More”:

| Action | Afterwards |
| --- | --- |
| Edit | She goes by the new text from her next reply. Chats, tasks and reports that used the old one stay as they are |
| Don’t Mention | She does not bring it up herself, but it can still be found when you ask. Click “Mention Again” to undo |
| Delete | Only this one goes, and it cannot be restored. She also will not keep the same thing again by herself. Past chats, tasks and reports stay as they are; an unfinished task stops, and goes on without it when you tell her to continue |

When it is open, you can also see its **Source**: which line or which screen record she learned it from. That line is kept with the memory, up to 200 characters, with passwords and keys written in it masked. Once you edit the memory or delete that chat, only the date is left; the memory itself stays.

A memory you locked in an earlier version stays that way: she neither changes nor deletes it, not even when you ask her to in chat. Edit or delete it here.

> [!TIP]
> You can also say in chat “Forget that I like iced Americanos” or “I moved to Berlin, change that.” She does it at once and says so in a line. What she deletes cannot be restored.

## Which Operators know

- **For all Operators**. Open “Profile” directly from [Memory](app:memory). It shows shared memories and each Operator’s own memories. Anything you add here with “Add” is shared.
- **For one Operator**. Right-click her portrait at the top of [Chat](app:chat) and choose the “Own Memories” option with her name. Check that the note on the left says it’s showing only her memories, then click “Add”. Shared memories are hidden here. Use the main Profile to enter your name and birthday.

You can save the same memory in both places. Adding an Operator’s own copy leaves the shared entry available to everyone. To stop sharing it, handle the original separately. If the two entries are identical, reword the Operator’s own copy first. Then return to [Memory](app:memory), check which entry is shared and delete that one.

When you chat or she does a task, the app sends your name and the memories about you to the model you chose, newest first, up to about 6000 characters; she looks up older ones when she needs them, by meaning, so she finds them even when you word it differently. When what you say is close in meaning to a moment in Recap, the closest one goes to the model with your message, so she can recall it without you saying "last time". The lookup runs on your computer. A phone number or email address you told her goes as it is, so she can use it; one she noted from the screen is masked. Labeled passwords and keys are always masked. With a local model, they do not leave your computer.

## Bring memories over from another chat

The app can’t import another bot’s chat history or read back its own memory exports yet. To pick up where you left off, turn on [AI Chat](app:features/plugins.light_ai), choose a few details from your old records and add them by hand.

1. Select the Operator and open [Operator › Persona](app:character/persona). Under “Relationship”, describe how you know each other, such as “We’ve been close friends for three years.” Click another field’s label in the right pane to save.
2. Open her own memories from [Chat](app:chat). Click “Add” for each memory, write it down, choose a category and click “Save”. For example, file “We burnt the cake on the first birthday we spent together” under “Experiences” and “We agreed to bake a cake together every birthday” under “Agreements”.
3. Search her own memories for “cake” and check that both entries appear. Keep the original chat separately if you need the exact words, dates or speakers. Adding a memory saves only what you enter here. It won’t recreate the original topic.

The app may send persona details and memories to your chosen model. Only include what you’re comfortable sharing. Leave out passwords and other people’s private information.

## Projects and Recap

- **Projects**: sorts what you are working on into projects. It needs [Daily Report](app:features/plugins.daily_brief), [Screen Awareness](app:features/plugins.screen_awareness) and [Agent Sessions](app:features/plugins.coding_sessions) on, and “Auto Record” on.
- **Recap**: view the moments Screen Awareness recorded. View only. Screen Awareness must be on.

For how to view them, how long they are kept and how to delete them, see [Recap and Projects](../sense/review.en.md).

## Export and clear

Click “Manage” at the right of the bottom bar in “Profile”. Check whether the export option names an Operator. Searching or choosing a category does not narrow what you export or clear.

| Menu option | What the export includes | What “Clear Memories” removes |
| --- | --- | --- |
| Export All Memories | All currently visible shared and Operator-specific memories | All memories except your name and birthday |
| Export an Operator’s Memories | Only that Operator’s currently visible own memories | Only that Operator’s own memories |

Export is disabled when there’s nothing to export. “Clear Memories” appears only when there’s something to clear. Type “DELETE” to confirm. Clearing can’t be undone.

The JSON file is unencrypted and may include quotes and memories marked “Don’t Mention”. Keep it private. Deleting memories in the app leaves earlier exports intact. The file doesn’t include full conversations or the Operator’s persona. The app also keeps an [automatic local backup](../privacy/local-data.en.md) to recover from damage to the data file.

## Make her stop remembering

Turn off “Auto Record” at the top of the page. Existing memories are used as before, and what you say while it is off is not added later either. You can still “Add” things yourself.

If there is just one thing you do not want remembered, tell her, for example “I’m seeing a doctor next week, don’t remember this”, or add “don’t remember what I just said” afterwards. She and the later sorting leave that out as you asked, and the rest is remembered as usual. Any language works. She goes by her own understanding of what you said, so check “Profile” if you want to be sure.

## Common questions

**I said “remember” but it is not there**: check “Profile” first. If it is not there, check that “Auto Record” is on.

**It says “Paused by usage limit”**: today’s [daily limit](../basics/usage-cap.en.md) was reached. Raise it, or wait until tomorrow.

**She remembered something wrong**: correct it yourself.
