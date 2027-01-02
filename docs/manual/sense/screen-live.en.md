---
id: screen-live
group: sense
title: Live Desktop Collaboration
order: 3
plugin: screen_live
target: {"page":"features","item":"plugins.screen_live"}
related: screen-reading, computer-use
---

When you start a collaboration, the Operator can watch your screen while she answers questions, show you the way on the screen, and click and fill in fields for you, until you end it. It is off by default. It needs a Claude or ChatGPT account, or a model that can view images.

## Before you start

- An account. When this computer is signed in to Claude or ChatGPT (a sign-in in Claude Code or Codex counts), collaboration uses that account and its plan, whichever engine she chats with. When you [put Claude Code on an API key](../tasks/other-kernels.en.md#account-and-model), Claude in a collaboration uses that key too, billed by usage. When neither is signed in, it uses the key for OpenAI’s own service saved in [Settings › AI Engine](app:settings/kernel), billed by usage. Without a key, it uses the model she chats with, which must be able to view images. A model that reads text only does not work. Of the ACP agents, only OpenCode works.
- On a Mac, **both** “Screen Recording” and “Accessibility” must be allowed. Grant them in [Settings › Privacy & Data › System Permissions](app:settings/privacy/perms). Windows needs neither.
- To let her act, also turn on [Computer Control](app:features/plugins.computer_use). To only ask questions and let her show you the way, you do not need it.

## The first time

1. In [Features › Live Desktop Collaboration](app:features/plugins.screen_live), turn on the switch and wait a few seconds.
2. Leave “Collaboration Model” on “Automatic”. To connect with an API key instead, pick a model with “API Key” after its name; a row for the key then appears below. Enter the key and click “Save”. This is billed by usage.
3. Click “Test Connection”. When you see “Connected successfully. Collaboration not started.”, it is ready. The test sends no picture or sound; with an account or the chat model, it sends one very short sentence.
4. Put away anything on the screen you do not want her to see, and click “Start collaborating”.
5. The first time, it explains what she sees and how you are charged. Click “Start Collaborating” again.
6. A collaboration bar appears at the bottom of the screen. Type “Sum up the current screen in one sentence” in it and press Return. When she answers, you are set.

From then on, right-click her and choose “Features › Collaborate” to start; while it runs, the same slot is “Stop Collaborating”.
## Adjust thinking and waiting

In **Features › Live Desktop Collaboration**, end the current session before changing these settings.

- **Reasoning effort** uses the engine default. If the model offers levels, you can choose one. Changing models resets this choice.
- **Reply timeout in seconds** applies to each reply. The default of 0 leaves the time limit to the service.
- **Rounds without progress** stops the request after 3 consecutive rounds without an action or mark by default. Set 0 to keep trying. A completed step still counts when the rest of the reply is cut off.

Long waits or repeated attempts can use more credits. You can always stop. Connection errors, screen locks and taking over still interrupt work.

## How to ask, and how to have her act

| What you want | You can say |
| --- | --- |
| Ask about what is on the screen | “How far apart are forecast and actual in this table?” |
| Ask about text only, without the screen | “No need to look at the screen. Make this sentence shorter” |
| Have her show the way while you click | “How do I make this row bold?” |
| Have her explain beside it | “Which month in this table cost the most? Walk me through it” |
| Have her do it | “Make the selected row bold, center it, then save” |
| Open an app or website | “Open Calculator”, “Open github.com” |
| Mark up the screen | “Draw a line under the total and put a to-check note next to it” |

When she translates, explains a table or a passage, or tells you where to do something, she writes the main points in the free space beside it on the screen and says one sentence. What she wrote or drew stays there for you to read; a few seconds after her last word she looks away from it and goes on with her day. Move the pointer onto the text and click ✕ to close it. Other answers are only spoken and shown in the collaboration bar. She judges herself where to write and can be wrong.

You can keep talking while she works. When you start talking, she stops speaking. Once the bar sends her the first words, she waits to hear the rest before acting, even for a simple acknowledgement. Discard the dictation and she continues. Recognition takes time and a click that already went through cannot be recalled. For an immediate stop, press Stop. Ask a question and she answers it, then goes on with what she was doing. Say “Not that one, the one on the left” and she drops the remaining steps and follows your correction. Say “Never mind, do … instead” and she does the new thing.

She uses the mouse and the keyboard as you do, and can click whatever is visible on the screen: any app, menus, the Dock or the taskbar, dialogs. After a few steps she looks at the new picture. If she notices a layout change where she was about to click while filling out a form, she looks for the button again. If she has not seen the screen after her action, she tells you she cannot yet confirm the result. When a step does not work out, she goes on another way. If she really cannot go on, she tells you why. You can stop her at any time. Her eyes tell what she is at, too: she looks at the window while she works out a step, at the place she last clicked while she acts, and at you when you take over or she asks you something. Her voice and face carry the feeling of what she says. She is glad once when something that took more than one step is done, and sorry when it did not work out, with a motion if the character has one for it.

> [!WARNING]
> Clicks, typing, formatting, saving, drags and shortcuts **do not ask you first**. When you have her change a field, what was in it is replaced.

Before she pays, orders or enters a password, and before she sends, publishes, deletes for good or authorizes something you did not ask for, she counts down 5 seconds: the pointer rests on the button she is about to press, a ring fills beside it, and the collaboration bar says what she is about to do. Leave it alone and she does it when the time is up. To stop her, move the mouse, press any key, say something or click Stop. She then leaves it, and does not try again unless you ask. If that window moves, gets covered, or she notices a major layout change around the button during the countdown, she looks again before acting and counts down again if needed. She can miss small changes.

If you say “send it”, she sends it without a countdown. She judges herself when to count down and can be wrong, so say “don’t send it yet” or “don’t pay yet” when it matters.

> [!NOTE]
> While the caret is in a password field, the system does not let apps see your keys. To stop her then, move the mouse.

To be able to stop every step, say “count down before each step”.

## What is on the collaboration bar

| Control | What it does |
| --- | --- |
| Input box | Return sends. Shift+Return starts a new line |
| Microphone | Hold it to talk and release to finish, or click once and it finishes when you stop talking for a moment. Click again to finish right away, or press Esc to cancel. Up to 2 minutes. While a collaboration runs, what you say with {key:hk_ptt} also goes to the bar. The sentence normally goes out when you finish. To review it first, click the input box before speaking, then edit the text and press Return |
| “Cancel”, “Undo” | Drop this recording, or clear the text just recognized |
| Dark round key ■ | Stops what she is doing. The collaboration goes on |
| ✕ on the top right corner | Ends the whole collaboration |

While she acts, the bar shrinks to a small strip that says whether she is thinking, what she is clicking, whether she is checking the result or waiting for you. When one step takes more than 5 seconds, it says what she is waiting for and for how long. Click the strip to add something: it opens, keeps what you half typed, and shrinks again when you leave it empty. She can click what is under the bar, too.

When she stops because a permission is missing or Computer Control is off, the bar says why, with “Open Settings” beside it. Turn it on, then tell her again what to do.

Hold the pointer over the bar to see the scope or “Standing by”. You can drag it away, and it opens there next time. It never appears in the picture she sees. If you cannot find it, hold the pointer over her and click “Collaboration Bar”.

## Talk without pressing a key

Turn on [Keep Listening While Collaborating](app:features/liveOpenMic) and you need no key during a collaboration: when she finishes speaking, the microphone opens by itself, and when you stop talking for a moment, your sentence is sent by itself. It is off by default.

- The bar shows the microphone: yellow means it is listening, dim means it is not listening right now, and a red line means it is muted. Click it to mute, and again to go on.
- While she speaks it keeps listening if your system can take her voice out, so just talk to interrupt her. If it cannot, the microphone is closed until she is done: hold {key:hk_ptt} and talk.
- Changed your mind? Say “never mind” or “stop”: she stops as soon as she hears it, also in the middle of a step.
- The microphone is closed on standby, on the lock screen, in a meeting, while another app uses the microphone, when she or the whole app is hidden and while a card waits for you. It also closes when the collaboration ends.
- If the screen locks, a meeting starts, another app uses the microphone or the whole app is hidden while you are talking, the words heard so far stay in the input box and are not sent by themselves.
- It is closed too while the cursor is in the input box, and while words you wrote or kept are there. Send or clear them and she listens again.
- It can pick up people near you. Mute it when she should not hear them.

## How to stop and end

- **Stop just this step**: click “Stop”. While she is acting, you can also press Esc twice in any app. What she has done is not undone. Unsent dictation stays in the bar for you to edit and send.
- **Take over**: click, drag, scroll or type. She steps aside first; once you have stopped, she looks at the screen again and continues. Just moving the mouse does not interrupt her, except during a countdown. If you keep working for more than 20 seconds, the task is yours. You can also say “I’ll do it myself”.
- **End everything**: click “End”, or right-click her and choose “Stop Collaborating”.

> [!NOTE]
> While the cursor is in the collaboration bar, Esc first cancels the recording in front of you. With nothing to cancel, it takes two presses within 2 seconds. While she is acting, the first shows “Esc again to stop” and the second stops just this step. When she is not, the first shows “Esc again to end” and the second ends the collaboration.

Hiding her, switching Operators, and connecting or unplugging a display also end the collaboration.

In Do Not Disturb and in a meeting, the collaboration goes on: she does not come to you on her own, but she answers what you ask aloud. If others in the meeting should not hear her, turn off [Operator Voice Output](app:features/mute) first.

## Standby and reconnecting

After a minute with nothing happening, she goes on standby: no more pictures are taken and the system’s screen recording mark goes off. Text you half typed stays. Typing, clicking the collaboration bar or holding to talk wakes her.

If the network drops, she reconnects once by herself and goes on with unfinished work. What she has done is not done again. If she cannot reconnect, it shows “Ended automatically”. Click “Start again” or “Close”. Words you had not sent are still there after you start again.

## Settings you can change

| Setting | Options |
| --- | --- |
| [Collaboration Scope](app:features/liveScope) | “Whole Screen” (default); “Current Window” sees only the front window. Takes effect the next time you start |
| [Collaboration Model](app:features/liveModel) | “Automatic” (default): Claude Sonnet when Claude is signed in, otherwise GPT-6.1 Terra. You can also pick a model from a signed-in account. A grayed-out account can’t be used yet, and says why: for example not signed in, not signed in with a subscription, or not installed. When nothing can be used, the row gives the reasons and “Go to AI Engine” takes you there. GPT-6.1 Terra and GPT-6 Luna with “API Key” after the name run on an OpenAI key, billed by usage. If you sign out of the account of a picked model, collaboration does not switch by itself: sign in again or pick another |
| [Keep Listening While Collaborating](app:features/liveOpenMic) | Off (default). When on, she listens again after she speaks, without a key |
| [Desktop Annotation Style](app:features/liveAppearance) | “Match Page” (default) makes the font and colors close to the content around them; “Game” uses the look of the game. Choose before you start |
| [Pointing Style](app:features/actMarks) | “Brush” (default) draws one stroke under the place she works on; “Mouse Pointer” shows a yellow pointer that moves there and clicks. It is the same when she operates the computer from chat |

## Privacy and cost

> [!WARNING]
> Your text and any screenshots needed go to Anthropic if you use a Claude account, to OpenAI if you use ChatGPT or an OpenAI key, or to your chat model’s service if it handles the collaboration. With an Anthropic API key, check the destination next to “Start collaborating” in [Features › Live Desktop Collaboration](app:features/plugins.screen_live) before sharing, since a custom Anthropic address can send both to a third-party relay. A key is charged by usage; an account uses its plan. Text in the pictures is **not masked**. The [daily limit](../basics/usage-cap.en.md) cannot stop a collaboration, so end it when you are done.

- While a collaboration runs, your computer keeps one picture ready and the system’s screen recording mark stays on until standby. While a draft is open or she works with the screen, pictures can be sent ahead, even before you finish speaking. Unchanged pictures are reused. She sends changing pictures ahead at most once a second and uses the latest one for a request. Saying “don’t look at the screen” excludes the picture from that request. It cannot recall a picture sent earlier.
- The picture is as large as the text on your screen needs, so that she can read small text. The larger the display and the lower the system’s display scaling, the larger the picture and the more usage each one takes. A higher display scaling saves some of it.
- She is not in the picture she sees, so nothing is hidden behind her. On Windows, your own recordings do not show her during this time either; see [Show or hide her](../her/hide.en.md).
- While sharing, your words can go to the model with the current pointer position and up to six actions from the past minute, including clicks, context menus, shortcuts, submissions, control labels and the titles of windows you switched to.
- Speech is transcribed on your computer. The recording stays there. The bar can send recognized words as you speak, so that she can think ahead. She acts and answers only once you have finished.
- Everything visible on the screen is in the picture, chats, password managers, bank sites and private windows included. Only the apps, sites and titles you added to the [Exclusion List](../privacy/filters.en.md) yourself are blacked out; its preset entries are not. Close what the model should not see before you share.
- Changing or removing the key in use ends a running collaboration.

## Common questions

**I clicked start and nothing happened**: read the message. If a permission is missing, grant it in [System Permissions](app:settings/privacy/perms). If she is hidden, show her first.

**Part of the picture is black**: you added that app, site or title to the Exclusion List yourself. To let her see it, remove it from the list.

**Out of credit or invalid key**: check your limit and key with the account in use, OpenAI or the provider of the chat model, then click “Test Connection”.

**With a ChatGPT account, some answers take 10 to 30 seconds**: many questions in a short time meet OpenAI’s rate limit. She tries again by herself; you need not ask again.

<!-- web -->

## What she can do for you

Apart from showing the way, everything below needs [Computer Control](app:features/plugins.computer_use) turned on first.

### Format and save

Say what to change and how, for example “Make the title bold, center it, then save”. You need not select the text first. She does it herself.

### Fill in a form

Say what goes in each field, for example “Name Lin Xiao, phone 555-0142, pick Saturday, don’t submit it yet”. What you say is sent to the model. So are passwords, card numbers and verification codes. To keep them from it, fill them in yourself, or have her use the autofill of your browser or password manager.

### Move content across windows

Set “Collaboration Scope” to “Whole Screen”, keep both windows visible, and say “Copy the address on the left into the note on the right”. If a window has several fields, name the one you mean.

### Open apps and websites

- She finds apps by their installed name, and knows common names such as “Calculator”, “Notes” and “Calendar”.
- Say an address and it opens in your default browser.
- If you only name an official website: with a search service set up, she searches first and then opens the site, and the collaboration bar shows the address with the note “Search result, not verified as official”. Without one, she opens the Google results page.
- Search words are sent to the search service or Google.

### Work in a web page

In Chrome, Safari, Edge and other browsers she can click, fill in, scroll, go back and reload, as in any other app. For example, “Fill in this form, but don’t submit it yet” or “Go back a page”.

- Just say what you want. She does not ask before she types or clicks.
- She steps aside when you click, scroll or type, and stops when you press Esc twice.

### Hand work to the background

Say “Please organize these meeting notes in the background” and add the material. She hands it over at once and says what she handed over: only this text, without the screen picture. To check first, add “ask me first” to the request. It needs [Tasks & Schedules](app:features/plugins.personal_agent) and Computer Control turned on. When it is done, she tells you the result in the current topic, as soon as the collaboration ends. Follow the progress on the [Tasks](app:tasks) page. The cost is that of the model used in the background.

## Read tables and charts

Ask a specific question, for example “Which month is highest?”, “What is the total?” or “How much did Shanghai sell in all?”. She reads the numbers from the picture and works out the answer.

She can misread small or covered text. Enlarge the table and show every row that counts before you ask, and check important numbers yourself.

## Look up current information

For example, “Check today’s weather in Shanghai”. She uses the same web search as in chat, answers in the collaboration bar with the source, and opens no browser.

If web access is off, or the search service is missing or has no key, she tells you where to change it: turn on web access in [Settings › AI Engine](app:settings/kernel/webAccess), then choose a search service. To see the results yourself, say “search for … in the browser”, and she opens the browser.

## Notes and marks

- Notes and drawings stay on the screen until you close them, they are replaced, the screen changes, or the collaboration ends.
- Hold the pointer over one to close it alone.
- The stroke or the yellow pointer shown while she acts disappears after a while and never blocks your clicks.
- All of these float over the screen and are never written into your files.

## Collaboration scope in detail

| Scope | What she sees | Where she acts |
| --- | --- | --- |
| Whole Screen | The display with the pointer as a large picture, the others as small ones beside it. When your question is about another display, she turns that one into the large picture herself | Anything visible in the large picture, menus and the Dock included |
| Current Window | Only the front window; the rest of the screen is black | Only what she can see, so that window. Nothing locks her input to it |

If you move the pointer to another display while she answers or acts, she stays with the one she was looking at.

When you share the whole screen, the app blacks out only the windows and sites you added to the Exclusion List yourself.
