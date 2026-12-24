---
id: memory
group: talk
title: Memory: See What She Remembers
order: 6
plugin: light_ai
target: {"page":"memory"}
related: ai-chat, local-data, usage-cap
---

She remembers what you like to be called, your birthday, your preferences and the promises you made each other, even across topics and Operators. The [Memory](app:memory) page lays it all out for you, and you decide what stays.

## Have her remember something

There are two ways:

- **Write it yourself**, and it is sure to be kept: open [Memory](app:memory), click “Add” under “Profile”, write it down, choose a category, and click “Save”.
- **Tell her**: “Remember, I have no meetings on Friday afternoons.” She decides whether to keep it. Afterwards, check “Profile”.

To have her call you by another name, tell her “Call me Kobayashi”. She uses that name from her next reply.

## When she remembers by herself

| When | What she looks at | What is kept |
| --- | --- | --- |
| While chatting | What you say | Takes effect at once; what she inferred is marked as her own inference |
| Each day after 4 am | The previous day’s chats | The same |

With [Screen Awareness](app:features/plugins.screen_awareness) on, the early-morning pass also looks at what you did on screen. If the app is not running in the early morning, it catches up the next time you open it. While she is hidden, she does not do it.

Sorting this out uses the model and costs a little of your quota.

## To Confirm

This holds memories from earlier that were never confirmed, and those suggested by [external agents](../tasks/external-agents.en.md); what she remembers herself does not pass through here. Each one says where she learned it.

![“To Confirm”: categories on the left, three memories waiting in the middle, on the right the line she learned it from, and below “Don’t Keep” and “Confirm & Remember”](../../images/memory-confirm.webp)

- **Confirm & Remember**: she starts using it. If the wording is wrong, you can edit it first.
- **Don’t Keep**: it is dropped, and the same thing will not be kept again. If you clicked by mistake, you can undo within 4 seconds.

## Edit, delete, don’t mention

When there are many entries, use “Search memories” at the top, or sort by “Newest”, “Most Used” or “Unused Longest”.

Open a memory and click “Edit”, or choose under “More”:

| Action | Afterwards |
| --- | --- |
| Don’t Mention | She does not bring it up herself, but it can still be found when you ask. Click “Mention Again” to undo |
| Delete | Gone for good and cannot be restored. She also will not keep the same thing again by herself |

When it is open, you can also see its **Source**: which line or which screen record she learned it from. The original screen record is kept only 48 hours. After that, only the memory itself is left.

A memory you locked in an earlier version stays that way: she neither changes nor deletes it, not even when you ask her to in chat. Edit or delete it here.

> [!TIP]
> You can also say in chat “Forget that I like iced Americanos.” A “Forget memory” card pops up beside her. It is deleted only when you click “Approve”. If you do not click within 3 minutes, nothing is deleted.

## Which Operators know

All Operators know things about you. Things only between you and one Operator, such as nicknames and jokes, are known only to that Operator.

When you chat, the app sends your name, up to 12 memories about you, and a few memories related to your message to the model you chose. With a local model, they do not leave your computer.

## Projects and Recap

- **Projects**: sorts what you are working on into projects. It needs [Daily Report](app:features/plugins.daily_brief), [Screen Awareness](app:features/plugins.screen_awareness) and [Agent Sessions](app:features/plugins.coding_sessions) on, and “Auto Record” on.
- **Recap**: view the moments Screen Awareness recorded. View only. Screen Awareness must be on.

For how to view them, how long they are kept and how to delete them, see [Recap and Projects](../sense/review.en.md).

## Export and clear

Click “Manage” at the right of the bottom bar in “Profile”:

- **Export All Memories**: saves them as a JSON file. There is no matching import. It cannot be clicked when nothing is remembered (entries in “To Confirm” do not count).
- **Clear Memories…**: type the word shown in the dialog (“DELETE” in English) to confirm. This cannot be undone. Your name and birthday are kept. When there are no memories besides your name and birthday, this item is not in the menu.

## Make her stop remembering

Turn off “Auto Record” at the top of the page. Existing memories are used as before, and what you say while it is off is not added later either. You can still “Add” things yourself.

If you just do not want one message remembered, say “don’t remember this” or “don’t save this” in that message, for example “I’m seeing a doctor next week, don’t remember this.” She does not remember that message, later sorting skips it too, and what comes after is remembered as usual. It works the same in Chinese or Japanese.

## Common questions

**I said “remember” but it is not there**: check “Profile” first. If it is not there, check that “Auto Record” is on.

**It says “Paused by usage limit”**: today’s [daily limit](../basics/usage-cap.en.md) was reached. Raise it, or wait until tomorrow.

**She remembered something wrong**: correct it yourself.
