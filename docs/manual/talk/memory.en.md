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

All Operators know things about you. Things only between you and one Operator, such as nicknames and jokes, are known only to that Operator.

When you chat or she does a task, the app sends your name and the memories about you to the model you chose, newest first, up to about 6000 characters; she looks up older ones when she needs them, by meaning, so she finds them even when you word it differently. When what you say is close in meaning to a moment in Recap, the closest one goes to the model with your message, so she can recall it without you saying "last time". The lookup runs on your computer. A phone number or email address you told her goes as it is, so she can use it; one she noted from the screen is masked. Labeled passwords and keys are always masked. With a local model, they do not leave your computer.

## Projects and Recap

- **Projects**: sorts what you are working on into projects. It needs [Daily Report](app:features/plugins.daily_brief), [Screen Awareness](app:features/plugins.screen_awareness) and [Agent Sessions](app:features/plugins.coding_sessions) on, and “Auto Record” on.
- **Recap**: view the moments Screen Awareness recorded. View only. Screen Awareness must be on.

For how to view them, how long they are kept and how to delete them, see [Recap and Projects](../sense/review.en.md).

## Export and clear

Click “Manage” at the right of the bottom bar in “Profile”:

- **Export All Memories**: saves them as a JSON file. There is no matching import. It cannot be clicked when nothing is remembered.
- **Clear Memories**: type the word shown in the dialog (“DELETE” in English) to confirm. This cannot be undone. Your name and birthday are kept. When there are no memories besides your name and birthday, this item is not in the menu.

## Make her stop remembering

Turn off “Auto Record” at the top of the page. Existing memories are used as before, and what you say while it is off is not added later either. You can still “Add” things yourself.

If there is just one thing you do not want remembered, tell her, for example “I’m seeing a doctor next week, don’t remember this”, or add “don’t remember what I just said” afterwards. She and the later sorting leave that out as you asked, and the rest is remembered as usual. Any language works. She goes by her own understanding of what you said, so check “Profile” if you want to be sure.

## Common questions

**I said “remember” but it is not there**: check “Profile” first. If it is not there, check that “Auto Record” is on.

**It says “Paused by usage limit”**: today’s [daily limit](../basics/usage-cap.en.md) was reached. Raise it, or wait until tomorrow.

**She remembered something wrong**: correct it yourself.
