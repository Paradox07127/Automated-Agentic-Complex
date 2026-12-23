---
id: screen-live
group: sense
title: Live Desktop Collaboration
order: 3
plugin: screen_live
target: {"page":"features","item":"plugins.screen_live"}
tour: teach-live
related: screen-reading, computer-use
---

When you start a collaboration, the Operator can watch your screen while she answers questions, show you the way on the screen, and click and fill in fields for you, until you end it. It is off by default. It needs a separate OpenAI API key and is charged by usage.

## Before you start

- An OpenAI API key. It is separate from the account that [AI Chat](../talk/ai-chat.md) uses.
- On a Mac, **both** “Screen Recording” and “Accessibility” must be allowed. Grant them in [Settings › Privacy & Data › System Permissions](app:settings/privacy/perms). Windows needs neither.
- To let her act, also turn on [Computer Control](app:features/plugins.computer_use). To only ask questions and let her show you the way, you do not need it.

## The first time

1. In [Features › Live Desktop Collaboration](app:features/plugins.screen_live), click “Turn On” and wait a few seconds.
2. Enter your key in the “OpenAI API Key” row and click “Save”.
3. Click “Test Connection”. When you see “Connected successfully. Collaboration not started.”, it is ready. The test sends no picture or sound.
4. Put away anything on the screen you do not want her to see, and click “Start collaborating”.
5. The first time, it explains which screen she sees and how you are charged. Click “Start collaborating” again.
6. A collaboration bar appears at the bottom of the screen. Type “Sum up the current screen in one sentence” in it and press Return. When she answers, you are set.

From then on, right-click her and choose “Play › Collaborate” to start.

## How to ask, and how to have her act

| What you want | You can say |
| --- | --- |
| Ask about what is on the screen | “How far apart are forecast and actual in this table?” |
| Ask about text only, without the screen | “No need to look at the screen. Make this sentence shorter” |
| Have her show the way while you click | “How do I make this row bold?” |
| Have her do it | “Make the selected row bold, center it, then save” |
| Open an app or website | “Open Calculator”, “Open github.com” |
| Mark up the screen | “Draw a line under the total and put a to-check note next to it” |

You can keep talking while she works. “Not that one, the one on the left” makes her change course. Another request waits in line, up to 8 of them.

> [!WARNING]
> Once you have said clearly what to do, ordinary clicks, typing, formatting and saving **do not ask you again**. Typing replaces what was in a single-line field. In a multi-line text area that already has text, she stops and does not overwrite it.

The actions below first show a card that says what she will do. She does it only if you click “Confirm”. Clicking “Cancel” stops it, and no click within 45 seconds also counts as Cancel:

- Buttons such as send, submit, publish, pay, delete and authorize
- Keys and shortcuts other than save and select all
- Text with line breaks, and most drags
- Buttons whose name she cannot read or that she cannot tell apart
- “OK” in dialogs for sending, deleting and the like
- Changing VS Code settings

A confirmation covers only that one step. You can edit the text on the card. After you edit it, she types it only this once and pauses the steps that follow.

## What is on the collaboration bar

| Control | What it does |
| --- | --- |
| Dot | Yellow means a collaboration is running. Hold the pointer over it to see the scope or “Standing by” |
| Input box | Return sends. Shift+Return starts a new line |
| Microphone | Hold to talk and release to finish, or click once to start and once more to finish, up to 60 seconds. The recognized text goes into the input box first and is sent only when you press Return |
| “Cancel”, “Undo” | Drop this recording, or clear the text just recognized |
| Keyboard icon | When pressed, what you say with {key:hk_ptt} also goes to the collaboration bar. Click again to switch back to chat. It switches back by itself when the collaboration ends |
| “Stop” | Stops what she is doing. The collaboration goes on |
| “End” | Ends the whole collaboration |

You can drag the collaboration bar away. It never appears in the picture she sees. If you cannot find it, hold the pointer over her and click “Collaboration bar”.

## How to stop and end

- **Stop just this step**: click “Stop”. While she is acting, you can also press Esc twice in any app. What she has done is not undone.
- **Take over**: move the mouse or type. She steps aside first, and continues once you have stopped for a second or two. If you keep working for more than 20 seconds, the task is yours. You can also say “I’ll do it myself”.
- **End everything**: click “End”, or right-click her and choose “Stop collaborating”.

> [!NOTE]
> While the cursor is in the collaboration bar, Esc first cancels the card or recording in front of you. With nothing to cancel, one press asks you and shows “Esc again to end”. Only a second press within 2 seconds ends it.

Hiding her, pausing observing, DND, a meeting, switching characters, and connecting or unplugging a display also end the collaboration.

## Standby and reconnecting

After a minute with nothing happening, she goes on standby and stops watching the screen. Text you half typed stays. Typing, clicking the collaboration bar or holding to talk wakes her.

If the network drops, she reconnects once by herself and goes on with unfinished work. What she has done is not done again. If she cannot reconnect, it shows “Ended automatically”. Click “Start again” or “Close”.

## Settings you can change

| Setting | Options |
| --- | --- |
| [Collaboration Scope](app:features/liveScope) | “Pointer display” (default); “Current window” sees only the front window; “All displays”. Takes effect the next time you start |
| [Collaboration Model](app:features/liveModel) | “Realtime 2.1” (default); “Realtime 2.1 Mini” costs less |
| [Desktop Annotation Style](app:features/liveAppearance) | “Game” (default); “Match page” makes the font and colors close to the content around them. Choose before you start |
| [Local picture transfer](app:features/liveTransfer) | “Images” (default); “Video”. The model always receives pictures. End the collaboration to change it |
| [Capture limit](app:features/liveRate) | “30 FPS” (default); “60 FPS” uses more of your computer. End the collaboration to change it |

## Privacy and cost

> [!WARNING]
> The text you send and the screen pictures needed are sent to OpenAI and charged by API usage. Text in the pictures is **not masked**. The [daily limit](../basics/usage-cap.md) cannot stop a collaboration, so end it when you are done.

- She looks at the screen only when needed. If you ask nothing, no picture is uploaded.
- What you say is turned into text on your computer. Sound is not uploaded.
- Apps on the [Exclude List](../privacy/filters.md) and private windows are blacked out. Capture stops while you type a password.
- Changing or removing the key ends a running collaboration.

## Common questions

**I clicked start and nothing happened**: read the message. If a permission is missing, grant it in [System Permissions](app:settings/privacy/perms). If she is hidden, or in DND, a meeting or paused observing, bring her back first.

**She will not click buttons on a web page**: in a browser window she can only point things out to you. She cannot click or fill in for you.

**It says “Blocked by privacy settings”**: this window is on the Exclude List, or the app cannot confirm whether the browser is in private mode.

**It says “Target changed. Undo and retry.”**: you switched windows or selection while talking. Click “Undo”, select again and say it again.

**It says “Video capture failed”**: set “Local picture transfer” to “Images” and start again.

**Out of credit or invalid key**: check your balance and key on the OpenAI website, then click “Test Connection”.

<!-- web -->

## What she can do for you

Apart from showing the way, everything below needs [Computer Control](app:features/plugins.computer_use) turned on first.

### Format and save

In a supported document app, select the text first, then say what you want: bold, italic, underline, align left, center, align right, or save. She checks the selection and skips formatting that is already applied. When she cannot confirm that a file was saved, she tells you.

To learn to do it yourself, ask “How do I make this bold?”. She boxes the button, waits for you to click it, and then checks that you clicked the right one.

### Fill in and check

Give the field names, the values and the order of buttons in full, for example:

“Enter “AB-17” in Batch number, click Preview, then click Validate. It should end with “Passed”.”

When she can recognize these fields and buttons, the quoted values stay on your computer and are left out of the instructions sent to the model. Tasks that need the picture to find the place still send the picture. Do not have her fill in passwords or verification codes.

### Fill in a field across windows

1. Set “Collaboration Scope” to “All displays” or “Pointer display”, so that both windows are fully visible.
2. Bring the window you want filled in to the front.
3. Say “Copy the title from the left window into the right one”, or “Put the left window’s title into the right window’s draft. Don’t send it”.

She reads the text from the picture and types it into a field of the front window. Any field in that window works. If the window has several fields, name the one you mean. If you say “don’t send it”, she does not press Send. She does not change a multi-line field that already has text. She stops instead.

### Write into a code editor

In VS Code, VSCodium and Cursor, the editor easily changes text that has brackets, quotes or line breaks. She does not type it. She puts the original text in the collaboration bar and shows “Not inserted. Copy and paste.” Click “Copy” and paste it yourself.

### Open apps and websites

- She finds apps by their installed name, and knows common names such as “Calculator”, “Notes” and “Calendar”.
- Say an address and it opens in your default browser.
- If you only name an official website, she searches first and then opens the site. The collaboration bar shows the address with the note “Search result, not verified as official”.
- Search words are sent to the search service or Google.

### Control a web page

On a web page she can only go back, go forward, reload and scroll, and only when four conditions are met:

1. [Screen Awareness](app:features/plugins.screen_awareness) and [Computer Control](app:features/plugins.computer_use) are on.
2. The [browser extension](../../guides/browser-extension.md) is installed in Chrome.
3. The target page is in front and is not in a private window.
4. You say “Go back a page”, “Reload the page” or “Scroll the page down”.

### Hand work to the background

Say “Please organize these meeting notes in the background” and add the material. She hands it over at once and says what she handed over: only this text, without the screen picture. To check first, add “ask me first” to the request. It needs [Tasks & Schedules](app:features/plugins.personal_agent) and Computer Control turned on. Follow the progress on the [Tasks](app:tasks) page. The cost is that of the model used in the background.

## Read tables and charts

To have her read a table accurately:

1. Turn on [Read My Screen](app:features/plugins.screen_reading) and allow [Read Window Text](app:features/wintext).
2. Enlarge the table so that only this table is on the screen.
3. Ask a specific question, for example “Which month is highest?” or “What is the total?”.

The text is recognized on your computer. Maximum, minimum, total and average are also computed here, then given to the model to answer. Small text, covered parts or misaligned columns lead to misreadings, so check important numbers yourself.

## Look up current information

For example, “Check today’s weather in Shanghai”. If a search service is set up, she uses it. If not, she opens a browser or an app to look it up, and the collaboration bar shows what she searches for or which app she opens. If you chose a search service but its key or address is missing, she tells you that search is unavailable and does not use the browser instead.

## Notes and marks

- Notes and drawings stay on the screen until you close them, they are replaced, the screen changes, or the collaboration ends.
- Hold the pointer over one to close it alone.
- Circles and check marks drawn while she acts disappear after a while.
- All of these float over the screen and are never written into your files.

## Change VS Code settings

She can change your VS Code user settings for you, and lists every change for you to confirm first. This needs an optional extension, “Agentic Complex Settings Review”, which you must package from source yourself:

1. Install Node.js, download this project’s source and go to `agent/editor`.
2. Run `npm ci`, then `npm test`.
3. Run `npx @vscode/vsce package` to get a `.vsix` file.
4. In the VS Code Extensions panel, choose “Install from VSIX...” and select it.
5. In a trusted window, run the command “Preferences: Open User Settings (JSON)” and keep the settings file in front.
6. Start a collaboration, say what you want to change, review the changes, then click “Confirm”.

Only user settings can be changed, not workspace settings. She stops if the file is unsaved or has duplicate settings. To stop using it, uninstall it in the Extensions panel.

## Collaboration scope in detail

| Scope | What she sees | Where she acts |
| --- | --- | --- |
| Pointer display | Whichever display the pointer is on | The front window on that display |
| Current window | Only the front window | That same window |
| All displays | The display with the pointer as a large picture, the others as thumbnails | The front window on the display with the pointer |

When she sees a whole display, every browser window except the one in use is blacked out.

## How the picture is sent

- **Images**: takes one picture when needed. The most reliable.
- **Video**: encodes with H.264 on your computer first, then picks pictures. The model still receives pictures, so it does not cost less.

The capture limit only sets how fast your computer notices that the screen changed. It is not the number of pictures uploaded per second.
