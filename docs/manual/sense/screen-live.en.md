---
id: screen-live
group: sense
title: Live Desktop Collaboration
order: 3
plugin: screen_live
target: {"page":"features","item":"plugins.screen_live"}
related: screen-reading, computer-use
---

When you start a collaboration, the Operator can watch your screen while she answers questions, show you the way on the screen, and click and fill in fields for you, until you end it. It is off by default. It needs a model that can view images and is charged by usage.

## Before you start

- An account. When this computer is signed in to Claude or ChatGPT (a sign-in in Claude Code or Codex counts), collaboration uses that account and its plan, whichever engine she chats with. When neither is signed in, it uses the key for OpenAI’s own service saved in [Settings › AI Engine](app:settings/kernel), billed by usage. Without a key, it uses the model she chats with, which must be able to view images. A model that reads text only does not work. Of the ACP agents, only OpenCode works.
- On a Mac, **both** “Screen Recording” and “Accessibility” must be allowed. Grant them in [Settings › Privacy & Data › System Permissions](app:settings/privacy/perms). Windows needs neither.
- To let her act, also turn on [Computer Control](app:features/plugins.computer_use). To only ask questions and let her show you the way, you do not need it.

## The first time

1. In [Features › Live Desktop Collaboration](app:features/plugins.screen_live), turn on the switch and wait a few seconds.
2. Leave “Collaboration Model” on “Automatic”. To connect with an API key instead, pick a model with “API Key” after its name; a row for the key then appears below. Enter the key and click “Save”. This is billed by usage.
3. Click “Test Connection”. When you see “Connected successfully. Collaboration not started.”, it is ready. The test sends no picture or sound; with an account or the chat model, it sends one very short sentence.
4. Put away anything on the screen you do not want her to see, and click “Start collaborating”.
5. The first time, it explains what she sees and how you are charged. Click “Start Collaborating” again.
6. A collaboration bar appears at the bottom of the screen. Type “Sum up the current screen in one sentence” in it and press Return. When she answers, you are set.

From then on, right-click her and choose “Play › Collaborate” to start; while it runs, the same slot is “Stop Collaborating”.

## How to ask, and how to have her act

| What you want | You can say |
| --- | --- |
| Ask about what is on the screen | “How far apart are forecast and actual in this table?” |
| Ask about text only, without the screen | “No need to look at the screen. Make this sentence shorter” |
| Have her show the way while you click | “How do I make this row bold?” |
| Have her do it | “Make the selected row bold, center it, then save” |
| Open an app or website | “Open Calculator”, “Open github.com” |
| Mark up the screen | “Draw a line under the total and put a to-check note next to it” |

You can keep talking while she works. Starting to speak cuts her voice. Ask a question and she answers aloud while she continues, even if you ask her to point. Say “Not that one, the one on the left” and she finishes the input already sent, drops the remaining steps and follows your correction. Your earlier restrictions still apply. You can switch tasks or queue up to 8 requests for later.

If a window opens, moves or changes size, she looks again and continues from the steps already taken. If she was about to answer a question about the screen, she checks the new picture first.

When a step does not work out, for example because a button has another name, several have the same one, or something covers it, she looks at the new picture and goes on another way. If she really cannot go on, she tells you why. You can stop her at any time.

> [!WARNING]
> Clicks, typing, formatting, saving, drags and shortcuts **do not ask you first**. Typing replaces what was in a single-line field. In a multi-line text area that already has text, she does not overwrite it this way.

She shows a card first only for a step that cannot be taken back and that you did not ask for: send, submit, publish, pay, delete, authorize, share, and “Yes” or “OK” in a dialog that asks about one of these. If you say “send it”, she sends it. If you only say “answer this email”, she writes the answer and then asks whether to send it. If you say “don’t send it yet”, she does not send it. What you say covers only what it names: after one send or payment she asks before the next one, unless you asked for more than one. She also asks before she repeats a step whose result never came back, and when she cannot tell right now whether a step can be taken back; the card says so.

The card says what she will do and to what: which file, to whom, dropped where. Addresses and numbers are masked, with a note that says whether it is the one you named. She does it only if you click “Confirm”. Clicking “Cancel” stops it. The card waits until you answer or tell her to stop.

To check every step first, say “ask me before each step”. This holds for the whole collaboration, until you say she need not ask.

A confirmation covers only that one step. You can edit the text on the card. After you edit it, she types it only this once and pauses the steps that follow.

## What is on the collaboration bar

| Control | What it does |
| --- | --- |
| Input box | Return sends. Shift+Return starts a new line |
| Microphone | Hold it to talk and release to finish, or click once and it finishes when you stop talking for a moment. Click again to finish right away, or press Esc to cancel. Up to 2 minutes. While a collaboration runs, what you say with {key:hk_ptt} also goes to the bar. The sentence normally goes out when you finish. To review it first, click the input box before speaking, then edit the text and press Return |
| “Cancel”, “Undo” | Drop this recording, or clear the text just recognized |
| Dark round key ■ | Stops what she is doing. The collaboration goes on |
| ✕ on the top right corner | Ends the whole collaboration |

While she acts, the bar shrinks to a small strip that says what she is doing. Click the strip to add something: it opens, keeps what you half typed, and shrinks again when you leave it empty. When the place she has to click is under the bar, the bar moves away first and comes back when she is done.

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

- **Stop just this step**: click “Stop”. While she is acting, you can also press Esc twice in any app. What she has done is not undone.
- **Take over**: move the mouse or type. She steps aside first, and continues once you have stopped for a second or two. If you keep working for more than 20 seconds, the task is yours. You can also say “I’ll do it myself”.
- **End everything**: click “End”, or right-click her and choose “Stop Collaborating”.

> [!NOTE]
> While the cursor is in the collaboration bar, Esc first cancels the card or recording in front of you. With nothing to cancel, it takes two presses within 2 seconds. While she is acting, the first shows “Esc again to stop” and the second stops just this step. When she is not, the first shows “Esc again to end” and the second ends the collaboration.

Hiding her, switching Operators, and connecting or unplugging a display also end the collaboration.

In DND and in a meeting, the collaboration goes on: she does not come to you on her own, but she answers what you ask aloud. If others in the meeting should not hear her, turn off [Operator Voice Output](app:features/mute) first.

## Standby and reconnecting

After a minute with nothing happening, she goes on standby: no more pictures are taken and the system’s screen recording mark goes off. Text you half typed stays. Typing, clicking the collaboration bar or holding to talk wakes her.

If the network drops, she reconnects once by herself and goes on with unfinished work. What she has done is not done again. If she cannot reconnect, it shows “Ended automatically”. Click “Start again” or “Close”. Words you had not sent are still there after you start again.

## Settings you can change

| Setting | Options |
| --- | --- |
| [Collaboration Scope](app:features/liveScope) | “Whole Screen” (default); “Current Window” sees only the front window. Takes effect the next time you start |
| [Collaboration Model](app:features/liveModel) | “Automatic” (default): Claude Sonnet when Claude is signed in, otherwise GPT-6.1 Terra. You can also pick a model from a signed-in account; GPT-6.1 Terra and GPT-6 Luna with “API Key” after the name run on an OpenAI key, billed by usage. If you sign out of the account of a picked model, collaboration does not switch by itself: sign in again or pick another |
| [Keep Listening While Collaborating](app:features/liveOpenMic) | Off (default). When on, she listens again after she speaks, without a key |
| [Desktop Annotation Style](app:features/liveAppearance) | “Match Page” (default) makes the font and colors close to the content around them; “Game” uses the look of the game. Choose before you start |
| [Pointing Style](app:features/actMarks) | “Brush” (default) draws one stroke under the place she works on; “Mouse Pointer” shows a yellow pointer that moves there and clicks. It is the same when she operates the computer from chat |

## Privacy and cost

> [!WARNING]
> The text you send and the screen pictures needed are sent to the company of the model in use: Anthropic for Claude, OpenAI for ChatGPT or an OpenAI key, and the chat model’s when there is neither. A key is charged by usage; an account uses its plan. Text in the pictures is **not masked**. The [daily limit](../basics/usage-cap.en.md) cannot stop a collaboration, so end it when you are done.

- While a collaboration runs, your computer keeps one picture ready and the system’s screen recording mark stays on until standby. While a draft is open or she works with the screen, pictures can be sent ahead, even before you finish speaking. Unchanged pictures are reused. She sends changing pictures ahead at most once a second and uses the latest one for a request. Saying “don’t look at the screen” excludes the picture from that request. It cannot recall a picture sent earlier.
- She is not in the picture she sees, so nothing is hidden behind her. On Windows, your own recordings do not show her during this time either; see [Show or hide her](../her/hide.en.md).
- While sharing, your words can go to the model with the current pointer position and up to six actions from the past minute, including clicks, context menus, shortcuts, submissions, control labels and the titles of windows you switched to.
- Speech is transcribed on your computer. The recording stays there. The bar can send recognized words as you speak. Before you finish, she may open an app or address you name, scroll, point, move, look, draw or click a control your computer recognizes as harmless. Other steps and spoken answers wait for the final words. Cancelling drops waiting steps. It leaves earlier actions in place.
- Apps and sites on the [Exclusion List](../privacy/filters.en.md) and recognized private windows are blacked out. Capture pauses when the system reports secure input. A browser may supply the site address without identifying a private window. Its contents can then reach the model. Close private windows before sharing.
- Changing or removing the key in use ends a running collaboration.

## Common questions

**I clicked start and nothing happened**: read the message. If a permission is missing, grant it in [System Permissions](app:settings/privacy/perms). If she is hidden, show her first.

**If she cannot click a button on a web page**, check whether the site is excluded or the browser marks the window as private. Wait for the page to load and try again in a regular window.

**It says “Blocked by privacy settings”**: this window or site is on the Exclusion List, or the browser marked it as private.

**It says “Target changed. Undo and retry.”**: you switched windows while talking, or the cursor moved while you dictated a whole form. Click “Undo”, select again and say it again.

**She says “I couldn't confirm the target while you spoke.”**: you asked her to type, and the cursor moved while you spoke. Click the place to write in and say it again. For a click, a moved cursor does not matter.

**Out of credit or invalid key**: check your limit and key with the account in use, OpenAI or the provider of the chat model, then click “Test Connection”.

<!-- web -->

## What she can do for you

Apart from showing the way, everything below needs [Computer Control](app:features/plugins.computer_use) turned on first.

### Format and save

In a supported document app, select the text first, then say what you want: bold, italic, underline, align left, center, align right, or save. She checks the selection and skips formatting that is already applied. When she cannot confirm that a file was saved, she tells you.

### Fill in and check

Give the field names, the values and the order of buttons in full, for example:

“Enter “AB-17” in Batch number, click Preview, then click Validate. It should end with “Passed”.”

When she can recognize these fields and buttons, the quoted values stay on your computer and are left out of the instructions sent to the model. Tasks that need the picture to find the place still send the picture. Do not have her fill in passwords or verification codes.

### Fill in a field across windows

1. Set “Collaboration Scope” to “Whole Screen”, and keep both windows fully visible on the same display.
2. Bring the window you want filled in to the front.
3. Say “Copy the title from the left window into the right one”, or “Put the left window’s title into the right window’s draft. Don’t send it”.

She reads the text from the picture and types it into a field of the front window. Any field in that window works. If the window has several fields, name the one you mean. If you say “don’t send it”, she does not press Send. She does not simply overwrite a multi-line field that already has text.

### Write into a code editor

In VS Code, VSCodium and Cursor, the editor easily changes text that has brackets, quotes or line breaks. She does not type it. She puts the original text in the collaboration bar and shows “Not inserted. Copy and paste.” Click “Copy” and paste it yourself.

### Open apps and websites

- She finds apps by their installed name, and knows common names such as “Calculator”, “Notes” and “Calendar”.
- Say an address and it opens in your default browser.
- If you only name an official website: with a search service set up, she searches first and then opens the site, and the collaboration bar shows the address with the note “Search result, not verified as official”. Without one, she opens the Google results page.
- Search words are sent to the search service or Google.

### Work in a web page

In a normal window of Chrome, Safari, Edge and other browsers she can click, fill in, scroll, go back and reload, as in any other app. For example, “Fill in this form, but don’t submit it yet” or “Go back a page”.

- Just say what you want. She does not ask before she types or clicks. She asks only before a step that cannot be taken back and that you did not ask for, such as send, pay or delete.
- She skips recognized private windows, sites on the Exclusion List and password fields.
- She steps aside when you move the mouse, and stops when you press Esc twice.

### Hand work to the background

Say “Please organize these meeting notes in the background” and add the material. She hands it over at once and says what she handed over: only this text, without the screen picture. To check first, add “ask me first” to the request. It needs [Tasks & Schedules](app:features/plugins.personal_agent) and Computer Control turned on. When it is done, she tells you the result in the current topic, as soon as the collaboration ends. Follow the progress on the [Tasks](app:tasks) page. The cost is that of the model used in the background.

## Read tables and charts

Ask a specific question, for example “Which month is highest?”, “What is the total?” or “How much did Shanghai sell in all?”. She reads the numbers from the picture and works out the answer.

She can misread small or covered text. Enlarge the table and show every row that counts before you ask, and check important numbers yourself.

## Look up current information

For example, “Check today’s weather in Shanghai”. She uses the same web search as in chat, answers in the collaboration bar with the source, and opens no browser. Sites on the Exclusion List are not used.

If web access is off, or the search service is missing or has no key, she tells you where to change it: turn on web access in [Settings › AI Engine](app:settings/kernel/webAccess), then choose a search service. To see the results yourself, say “search for … in the browser”, and she opens the browser.

## Notes and marks

- Notes and drawings stay on the screen until you close them, they are replaced, the screen changes, or the collaboration ends.
- Hold the pointer over one to close it alone.
- The stroke or the yellow pointer shown while she acts disappears after a while and never blocks your clicks.
- All of these float over the screen and are never written into your files.

## Collaboration scope in detail

| Scope | What she sees | Where she acts |
| --- | --- | --- |
| Whole Screen | The display with the pointer as a large picture, the others as small ones beside it. When your question is about another display, she turns that one into the large picture herself | The front window on the display shown large. After she turns to another display, she first brings the window there to the front |
| Current Window | Only the front window; the rest of the screen is black | That same window |

If you move the pointer to another display while she answers or acts, she stays with the one she was looking at.

When you share the whole screen, the app blacks out recognized private windows, sites on the Exclusion List and browser windows whose address it cannot read.
