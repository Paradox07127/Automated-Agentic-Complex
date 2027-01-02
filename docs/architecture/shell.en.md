# Electron shell and platform helper

[简体中文](shell.md) · [Documentation index](../README.en.md)

`app/electron` is the product's only shell. It reads the config.json that `--config` names, supervises agentd, the renderer, the platform helper and the external services, and hosts the `web/` UI in its windows. See [repository and runtime architecture](overview.en.md) for how the processes talk, and [web UI](web-ui.en.md) for the page side.

## What the shell does

- Pages are served over the custom scheme `agentic-complex-ui://app/`; the CSP is in `src/common/ui.ts`. The main window loads `main.html` and the desktop panels load `stack.html`. When the page files are missing, the main window shows the Startup Preparation Failed page in a packaged app and the Interface Files Missing page in a repo launch; the tray stays.
- The main window is at least 900 × 600; an “Interface Scale” over 100% makes that larger in proportion, up to the screen's work area, and a change of it grows an open window that is smaller (`src/main/main-window.ts`).
- The main window is made on its first open. A close only hides it, and 2 minutes later it is released; while its page holds unsent text, an open dialog or a running import (`web/src/shell/pageInUse.ts`), it is asked again every 2 minutes.
- The console that opens from the menu bar icon lists the states of the background service, the Operator and voice, plus a System Access cell while the platform helper is in trouble; what the interface shows when a component is missing is in [release components §3](../components.en.md#3-missing-components).
- `window.agenticComplex` in a page sends each op to the main process over IPC. The main process checks the surface and op name against `protocol/ui-bridge/ops.json` and hands the op to its handler in `src/main/ops/`. An op the surface may not use answers `op_not_allowed`; an op without a handler answers `not_implemented`. The page's bridge type (`web/src/bridge/protocol.ts`, through `src/common/op-types.ts`) says what each handler answers, and the compiler checks it.

## Source layout

| Directory | Contents |
|---|---|
| `src/common/` | Pure logic both ends share: op checks and dispatch, the in-page bridge, C3 framing, placement, settings and hot keys, the card source, the desktop panel layout rules |
| `src/main/` | The main process: `index.ts` (windows, tray, scheme, IPC), plus agentd and renderer supervision, the C3 end, placement and component resolution |
| `src/main/ops/` | One file per op namespace; handlers touch Electron only through `OpsContext` in `context.ts`, which tests replace with fakes |
| `src/main/desktop/` | The desktop panel windows and their assembly |
| `src/main/preview/` | The Operator page preview: session, clip choice and the window side |
| `src/main/agentd/`, `helper/`, `renderer/`, `services/` | Supervision and clients of the child processes: agentd (C6), the platform helper (C12), the renderer (C3), and external voice, motion, capture and model services |
| `src/main/placement/`, `give-way/`, `interaction/`, `camera/`, `surfaces/` | Where she stands, when she makes way, what a click on her does, camera and photo, the windows that cover her |
| `src/main/attention/`, `context/`, `timeline/` | Screen awareness: samples the front window, reads a window's text, writes the timeline |
| `src/main/control/` | Computer control: checks agentd's `control.request` and hands it to the helper |
| `src/main/stream/` | The pictures of live desktop collaboration and live motion capture |
| `src/main/*-overlay.ts`, `overlays.ts`, `title/`, `grant/` | The panel windows that are there only when needed; see [Desktop panels](#desktop-panels) |
| `src/main/commands/`, `hotkeys/`, `menus/`, `notify/`, `handover/`, `onboarding/` | Commands, hot keys, menus and the tray, system notifications, files dropped on her, the first-time setup window |
| `src/main/platform/` | Platform differences: default directories, overlay window options, coordinate maps, helper paths |
| `native/mac/` | The macOS Node-API addon `preview.m`: the Operator page preview client, `setPreventsActivation`, and the message boxes of no window (`showAlert`: Electron's own holds the main process until it is answered) |
| `native/win/` | The Windows addon of the Operator page preview, `preview.cpp` |
| `src/preload/` | Installs the bridge in the page world; in the main window it also receives preview frames |
| `test/` | `node --test` unit tests; `e2e-headless.test.ts` runs only with `AAC_ELECTRON_E2E=1` |

`tools/qa/layer_guard.py` checks the layers: `src/common/` imports none of `electron`, `node:*`, `src/main/` and `src/preload/`; `src/preload/` does not import `src/main/`; only `src/main/platform/` names a platform, and only its `index.ts` reads the current one. It also checks which way agentd's packages import each other.

## Build output

`npm --prefix app/electron run build` runs `tsc --noEmit`, then `build.mjs` bundles `dist/main.mjs` (ESM) and `dist/preload.cjs` (a sandboxed preload must be one CommonJS file) with esbuild. It also compiles the current system's preview addon, `dist/native/preview.node`.

`build.mjs` writes the values of the build into `dist/main.mjs`: the checkout's commit (`git rev-parse --short=10 HEAD`), the release profile's `ui_art` and `game_ui` directories, the repository that updates come from, the address error reports go to, and the names of agentd's files, exceptions, routes and models that a report may hold. C3 `hello.build.git` takes the commit, or `unknown` without one. `agentic-complex-ui://app/art/` reads from `ui_art`. `agentic-complex-ui://app/game-ui/` reads the game's UI art (the parts' sprites, the card table's cards, shop icons and HUD pieces) from `game_ui` in a repo launch, and from the pages' `game-ui/` in the app; without it the parts are flat boxes and the card table shows no cards. The public profile has only `ui_art`.

The card table's 3D props that every character shares (the table, the chairs) are in one props package `cardtable.acchar`, which is in neither the character packages nor the installer. In a packaged app it is `cardtable.acchar` in the payload of the downloadable component `props.cardtable`; in a repo launch it is the file the `AAC_PROPS` environment variable names, else `<checkout>/.local/props/cardtable.acchar`. While that file is there, the shell launches the renderer with `--agentic-complex-props <absolute path>` each time, and when agentd opens the card table the shell sends C3 `room` with `open: true`, which opens the table of that package; the table's overlay shows at the same time, and its page starts no game until she sits. Without the file the argument is left out and the table's open is answered as failed.

## Development mode

`--dev-web-server <url>` takes the pages from the vite dev server:

- It works only for a launch from the repository (the app has no `distribution.json`). A packaged app logs `DEV_WEB ignored` and keeps reading the web-ui component.
- It accepts only an http origin with a port on `127.0.0.1` or `localhost`.
- Pages stay on `agentic-complex-ui://app/`, so the real bridge, origin checks and navigation guard do not change. The scheme forwards requests to vite through `net.fetch`; `art/`, `game-ui/` and `characters/` still come from the shell.
- Vite's answers carry a dev CSP: scripts and styles allow `'unsafe-inline'`, and `connect-src` admits vite's HMR websocket. Start vite with `EF_DEV_HMR_PORT=<port>` (`web/vite.config.ts`), because the scheme URL has no port.
- Each page document logs one line `DEV_WEB <page> <- <vite url> <status>` in `companion.log`.

`--quit-after <seconds>` (1–600) logs a `QUIT_AFTER …` line when the time is up, then quits as the tray's **Quit Agentic Complex** does. `--no-push-to-talk` builds no push-to-talk; `--no-attention` samples none of the user's windows, registers no global hot key and builds no computer control; with `--control` beside it computer control is still built (it reads only the window agentd names), and with `--windows-of <process id>` beside it she steps out of the way of, and sits on, the windows of that process alone. The Dev Console passes both by default; see [Development](../development.en.md#local-development-dev-console).

## Launch from the app bundle

A `Contents/Resources/distribution.json` means a launch from the app bundle (`src/main/packaged.ts`); without it the shell runs as from the repository. From the app bundle:

1. config.json is in the support directory.
2. The first launch writes an empty character library, `character-libraries/seed-<build>/current.json`, the build being `buildVersion` in `distribution.json`. On every launch agentd, once ready, deletes in the background the library's files no character uses; when an import was stopped midway, the shell first puts that right with `character_tool.py prune`, before it starts anything else.
3. A new config.json has every setting at its default; an existing one keeps the user's settings. The paths of the app's own parts are not in it: `src/main/components.ts` gives them at each launch, and those an earlier version wrote are dropped. The launch checks the whole file with `parseConfig`, and replaces it atomically (mode 0600) only when it changed. An old file that is not JSON is first copied to `config.json.unreadable`, and a new one with the defaults takes its place.
4. Pages come from the web-ui component's `ui/`, and the helper is `Contents/MacOS/ac-helper`.

## Desktop panels

The desktop layer is made of transparent, frameless, shadowless windows, each loading one route of `stack.html`. Six go with her (`src/main/desktop/assembly.ts`):

| Panel | Route | Level (above the character window) | Contents |
|---|---|---|---|
| Bubble | `#/bubble` | 1 | Her lines and quick input; a subtitle strip under the menu bar while she is hidden or covered by a full-screen app |
| Hover buttons | `#/dock` | 2 | The buttons beside her while the pointer rests on her |
| Command layer | `#/cmd` | Pop-up menu level | The Quick Wheel (command ring), or camera and motion, one layer at a time |
| Console | `#/console` | Pop-up menu level | The card under the menu bar icon |
| Mood bubble | `#/mood` | 1 | The face a feed `mood` event names (agentd `character/mood_bubble.py`), on her head; it takes no pointer and is not shown without room over her head; not built while **Mood Bubble** is off |
| Status chip | `#/chip` | 1 | The dot beside the bubble; it lists what goes on only while the pointer is on her or on the column (`dock.over` in the state); not built while she is hidden or **Status Icon** is off |

The others are there only when needed:

| Route | Window | There while |
|---|---|---|
| `#/camera`, `#/photo` | `camera/overlay.ts`, `camera/photo-overlay.ts` | the user adjusts full or upper body, or takes a photo |
| `#/annotate` | `annotation-overlay.ts` | she marks another app's window |
| `#/cards` | `cards-overlay.ts` | the card table is open |
| `#/dance` | `dance-overlay.ts` | she dances on the desktop |
| `#/downloads` | `downloads-overlay.ts` | a download runs, at the bottom right of the main display |
| `#/water` | `water-overlay.ts` | the user sprays water at her with the drone; it covers the screen she is on |
| `#/collab` | `stream/panel.ts` | live desktop collaboration runs; it has a bridge of its own, which reaches nothing else |
| `#/grant` | `grant/guide.ts` | the user is guided to a system permission, on macOS |
| `#/title` | `title/overlay.ts` | the character switches; it has no bridge, and the names come in its URL |
| `#/visitor` | `visitor-overlay.ts` | a feed `visitor` event (agentd `character/visitor.py`) has called the small dragon, in the bottom corner of her display away from her; a press sends it off, and it takes no keyboard; none comes while **Visiting Dragons** is off, she is hidden or a full-screen app is in front |

- On macOS the panels are `type: 'panel'` with `setPreventsActivation`, above every Space and full-screen app (`overlayOptions` and `makeOverlay` in `platform/index.ts`).
- Panels pass clicks through by default. While one shows, it does so with `forward` (`setIgnoreMouseEvents(true, {forward: true})`) and the system forwards it the mouse moves too; a hidden one goes without. On Windows a single window with `forward` sends every mouse move of the computer through the main process's main thread first, and the pointer stalls in other programs while that thread is busy. So there a panel that shows has it only while the pointer is within 200 points of its interactive regions, until it is more than 240 away, and never while it takes no clicks (click-through for everything, the mood over her head). Panels take clicks only inside the interactive regions the page reports: the main process checks the pointer at each tick of the follow clock (at least 30 a second) and, with `forward`, at each forwarded mouse move too, which catches a quick click. The page reports its regions and content size through `window.setInteractiveRegions` and `window.setContentSize`.
- Panels follow her: her box and face come from C3 `hit_capsules`, whether she walks from `moving`; the follow clock ticks 60 times a second while she walks, is dragged or her camera turns, else 30; the rules are in `common/desktop-follow.ts` and `common/desktop-layout.ts`, and the resulting anchor goes to the page's `window.onAnchor`. When her head enters another display, the panels go there at once. While the user types in one or points at it, all stay where they are, until that ends or the display it is on is gone. A move of more than 240 points, or to another display, fades the panel out where it is and in at its new place (`panel.ts`, 120 ms each), and clicks pass through it meanwhile; only a near one glides. She counts as off the displays only when no part of her is on one; where she fills the display, the bubble and the hover buttons stay beside her face and chest; before her position is first heard, for at most 10 s, only the input box and command layer the user opened are placed, and the bubble's page is loaded only then, so that no card's time runs out unseen. The status column gives way to the other panels: while its own spot, also one the user dragged it to, lies on the bubble, the hover buttons, the collaboration panel, a mark or the downloads window, it stands at the nearest clear spot, also while the user types in the talk window; then it goes back. The bubble never leaves her for this: where its spot beside her lies on the collaboration panel, a mark or the downloads window, it goes up to 240 points off it, and else stays beside her.
- agentd makes the cards (`daemon/stack_view.py`: approvals, reminders and notices). A page reads `GET /stack` and then follows the feed's `stack` events; plain questions are only counted, as the task page handles them, and a newly finished result gives the shell its title for the sound and the system notification. The feed keeps only the newest `stack`. The shell's `common/stack-source.ts` reads `GET /stack` too, only for the menu bar count, the sound and system notifications, and raises a few cards of its own (push-to-talk hints, things dropped on her, notices). An answer that a `stack` event overtook is dropped.
- Keyboard: panels do not take focus by default; opening the command layer makes its panel key at once. Becoming key uses the panel window's `focus()`, which does not activate this app, so the front app stays in front. The fields of her question card and of quick input take the keyboard with `window.takeKey` at each press (coming back from another window of this app, a click alone does not bring it), which does not count as opening quick input. `window.releaseKey` gives the keyboard back. While quick input is open, a click outside it, her, the status column and the hover buttons (moved at most 6 points while down) sends `leaveInput` (`from: 'outside'`); so does the shortcut while the box has the keyboard (`from: 'hotkey'`). The page decides: `outside` closes an empty box only, `hotkey` always closes it and keeps the draft.
- Dragging: a region the page reports with `drag: true` drags the panel. On release, a panel within 12 pt of its default position goes back to it; one more than 400 pt from her body box stays pinned there; otherwise the side and gap (at most 240 pt) relative to her are kept, and the panel keeps that offset as it follows her. Offsets persist across launches under `desktopPanelOffset.v3.<panel>` in `desktop-offsets.json` in the support directory.

## Tray and menus

On both platforms a left click on the menu bar or tray icon toggles the console. It offers chat, messages and character selection. Of the desktop panels, only the console and the Quick Wheel can call `character.switchTo`, while they show. A right click closes the console and opens the native menu with visibility, recovery, settings, updates and quit controls. Without desktop panels, a left click also opens this menu (`desktop/tray.ts`).

## Operator page preview

On macOS the main window's Operator page preview is served by the desktop renderer process (`MacOS/AgenticComplexMetalAvatar`) over a Mach port rendezvous with the Electron main process. The main process checks in `<bundle id>.preview.<pid>`; the renderer gets the name in `--agentic-complex-preview-rendezvous` and looks it up. Frames are IOSurfaces. The renderer does not need to be placed inside Electron.app, so a shell started by the Dev Console takes the same path as the packaged app.

The main process imports each frame's IOSurface with `sharedTexture.importSharedTexture` and passes it to the main window through `sendSharedTexture`; the preload draws it into the rectangle the page reports. A hidden or minimized window, or a page that hides the preview, sends `pause`; coming back sends `resume`. On Windows the preview goes over the renderer's C3 link (`src/main/preview/pipe.ts`), and frames are NT handles.

The preview draws at the desktop's render scale. It releases the connection 20 s after it leaves the screen; when the service drops while the page still shows it, it reconnects every second, at most 20 times. A preview still loading waits meanwhile: it reports `preview_first_frame_timeout` when a reconnect brings no first frame within 15 s, and `preview_disconnected` when the service keeps dropping until the 20 are used up.

A changed picture setting does not load her again: the main process sends `look`, and the renderer puts it on the character already loaded while the dance goes on (`src/main/preview/session.ts`). Only a setting she is loaded with (`look.build`) loads her again; the preview then returns to the same position, playing or paused as before.

## Dances on the desktop

`PlaylistHost` in `src/main/ops/avatar.ts` runs the play queue. When a setting, a package install or the like asks for a renderer restart, the player (`src/common/playlist.ts`) holds the play with its position and its place in the queue, and once she is back plays on from there with the `at_s` of `play_action`, and with `paused` for one that was paused, which stands there without a sound. Until then the queue, the dances put next and the number of dances left can change as while she dances. When the next dance of the queue was already being made, that one begins instead. A dance already taken out of the queue goes on too, and then the queue from its place; after another restart before that dance has reported a position, it does the same again. `PlaylistHost` itself keeps a dance played on its own, outside the queue. It does not go on when the user stopped it, also just before the restart, hides her or plays another dance meanwhile, when the renderer fails to start, or when she is not back within 60 seconds. It does not after a crash of the renderer, nor for a dance an external agent asked for: agentd has told that agent that the dance was interrupted.

When a dance's own camera is switched partway, `mmd.setMedia` tells the desktop and the preview as well: the preview gets `camera`; the desktop gets `camera` when it goes on and `view` when it goes off, with the view kept for the dance, or all of her from the front without one. The renderer moves from one camera to the other in 0.8 seconds.

The look and the view kept for a dance are in the saved state of `dances` (`looks` and `views` in `protocol/ui-bridge/dances.mts`). When a dance with a look of its own starts, `src/main/renderer/dance-look.ts` lays it over the saved settings and sends `set_render`; after the dance it sends the usual ones again. The view goes to the renderer as `view` of `play_action`, and only the camera that goes along with her uses it; a change halfway through goes as `view` of `control_action`, but not for a dance seen through its own camera, whose picture stays. While a slider is dragged in the preview, `avatar.preview.look` lays the values not yet saved over the look and writes no setting; another dance on the page drops them. A filter picked in the photo panel stays while the panel is open, whichever dance begins or ends.

## Platform helper

`ac-helper` is the layer between the shell and the system: the macOS one is `app/helpers/mac` in Swift, the Windows one is `app/helpers/windows` (`ac-helper.exe`) in C++. The main process starts it and talks to it over stdin and stdout with the NDJSON protocol of C12; stderr is its log. The helper only calls system APIs and returns raw readings; policy stays in the main process.

- macOS: AppKit's ops and the watches run on the main thread, whose run loop the helper keeps running; the other ops run on a concurrent queue.
- The macOS speech recognizer is chosen in one place, `Mic.recognizer` in `Voice.swift`: the system's from macOS 26 on (`AppleSpeech.swift`), before that SenseVoice (`SenseVoice.swift`), with the rules of Windows' `ops_voice.cpp`. SenseVoice runs on the CPU through sherpa-onnx, whose dynamic library loads at its first use; agentd's `/recognizer/model` downloads the model to `voice-models/` beside its state directory, and the shell names that folder to the helper in `AC_HELPER_MODELS_DIR`. The shell decides the same with `usesSenseVoice` in `platform/index.ts`; change both together.
- Windows: each request other than `hello`, `cancel` and `shutdown` runs on its own thread, but the requests that turn the same watch, or push-to-talk, on and off run one after another in the order they came, and `cancel` does not remove one that waits its turn (except `ax.watch`). One lock guards stdout and the set of requests in flight, so every request gets exactly one answer: from its handler, from `cancel` (`cancelled`), or from `shutdown` (which answers every request in flight with `cancelled` before its own answer).
- The Windows helper uses its own JSON parser of about 400 lines rather than a third-party single header: C12 must tell `1` from `1.0`, refuse NaN and deep nesting, and pass UTF-8 through, and no vendored code needs licence and update tracking.

## Platform helper and permissions

- System permission prompts name the app (the helper's responsible process), not the helper. A helper started from a terminal gets the terminal's grants.
- `permissions.status` maps the helper's readings to the page's values (`src/main/ops/permissions.ts`): `notApplicable` becomes `unsupported`; the system cannot tell a refused Screen Recording or Accessibility grant from one never asked, so while it is missing it reads `denied` when this run has asked for it and `notDetermined` when it has not. Electron cannot read the notification grant; the helper does: on macOS it is the app's notification grant, and `permissions.request` has the helper show the system prompt (a helper running outside a `.app` reads `notApplicable`); on Windows it is the app's toast setting, `denied` when turned off, and `permissions.request` answers `unsupported`, so it changes only in system Settings. On Windows the page lists only the microphone and notifications.
- `permissions.openSettings` opens the matching system settings page. On macOS the Screen Recording and Accessibility pages first call the helper's `permissions.request` once, so the app appears in that page's list. Windows has only the microphone page (`ms-settings:privacy-microphone`) and the notifications page (`ms-settings:notifications`); other pages answer `failed`.

## Coordinate spaces

- The placement space (`src/common/placement.ts`) is one global space, y up, main display first.
- C3: on macOS AppKit points with y up, the same as the placement space; on Windows physical pixels with y down, which the shell converts through `screen.dipToScreenRect` and then negates y (`src/main/platform/screens.ts`).
- The helper: origin at the main display's top left, y down. The main process maps it to C3 by platform: flipped to AppKit coordinates on macOS, unchanged on Windows (`HelperY` in `common/attention.ts`).

## Privacy rules

Attention sampling (one tick every 2 seconds; reads the front window, titles and input counts):

- The blacklist `<agentd_state_dir>/blacklist.json` filters by bundle, app name, domain and subdomain, and words in the title. The shell's own processes and its own bundle are always hidden.
- In the background only Chrome (and Edge on Windows) is asked for its site and private state. A window that may be private carries no title: any other browser, and a Windows Store app whose program is unknown; a private front window is recorded as `<hidden>` as a whole; a browser whose private state is unknown sends only the app and bundle id.
- One list says which apps are browsers: `browsers` in `protocol/C12-platform-helper/ops.json`. The shell, agentd's “browsing the web” category and the macOS helper use the tables generated from it. Add a new browser there; the windows of an app that is not on the list count as not private.
- Secure input sends no title. Titles go to agentd as they are; it masks and cuts them before it keeps them (see [agentd](agentd.en.md)).
- When a hidden front window is under the mouse, the window under the mouse is hidden too.
- Until agentd answers that its screen intake is on, and after it answers paused, the shell posts only the coarse beat: it reads no title, installs no AX watch and runs no timeline recorder.

Screen context (reading the front window's text, OCR, screenshots):

- Nothing is read or sent for the blacklist (which includes the shell's own processes), private windows, browsers whose private state is unknown, or secure input.
- Password field nodes are never sent. Text and titles go to agentd as they are; it masks them before it keeps them.
- After a settings save the shell sends one `POST /settings/changed`; agentd reads config.json again and, when the user narrowed consent, withdraws what was sent.
- When reading the selection, clipboard items marked concealed or transient are not read.
- The shell checks for a pause before and after each text, OCR or screenshot read and before each post; a pause in between drops that result. A Read My Screen the user asks for is not held back by paused observation.

With `--no-attention` none of these samplers is built, and the helper gets no window-reading requests; with `--windows-of <process id>` beside it only the window scene is sampled, from that process's windows, and no title, control or input is read.

## Computer control

`src/common/computer-control.ts` holds the pure rules for plug-in switches, snapshots, and request checks; `src/main/control/` calls the helper. The agentd-side lease and revocation are in the [tool gateway](tool-gateway.en.md). The shell-side rules:

- Turning on **Read My Screen** or **Computer Control** is the consent; no window or session is asked for again. With either on a request may read (observe, read values); only with Computer Control on may it act. A window picture also needs `share_screenshots` (**Attach Screenshots**) on; while it is off `desktop_observe` answers the controls alone with `image_withheld: "screenshots_off"`. A window the user is sharing now uses the shared picture whatever this switch says. While the plug-in is off a request answers `disabled`, with text naming which item to turn on under Features; with more than 4 requests executing at once it answers `bridge_busy`.
- A snapshot expires after 60 s and is bound to its session and window, and a session keeps only its latest of a window. Every action voids all snapshots of its session and every session's of that window.
- A browser window's page is asked for again before each read and each act, by `browser.front_tab` with `window_id`: a window known to be private answers `private_window`, a page whose address cannot be read `page_unreadable`, and one with a known address and an unknown private state goes on. The pictures of a desktop collaboration mask browser windows by the same rule. Blacklisted apps, sites and window titles answer `blacklisted`, also when the blacklist has title rules and the title cannot be read. The shell's own processes cannot be targets. A changed window answers `target_changed`.
- The user's own key presses, clicks or scrolls stop the action at hand at once (`user_paused`) and void snapshots; the next action must observe again. Without input monitoring from the helper no action runs (`input_monitor_unavailable`). The helper judges password fields, secure input, the front window and occlusion.
- **Stop** in the top bar of the main window, agentd's `desktop_cancel`, and user takeover interrupt at once: requests in flight answer `stopped`, and a `control.act` already sent to the helper gets a C12 `cancel`; every run that began before a Stop answers `stopped` to its end, an app-owned session until agentd releases it.

## Global hot keys

The shell registers these hot keys with Electron's `globalShortcut` once the desktop panels are up; the settings page can change them.

| config.json key | Default | Action |
|---|---|---|
| `hotkey_quick_input` | `control+option+space` | Open quick input |
| `hotkey_look` | `control+option+l` | Read My Screen: reads the front window and answers |
| `hotkey_toggle_avatar` | `control+option+h` | Show or hide the character |
| `hotkey_click_through` | `control+option+p` | Temporary click-through for everything |
| `hotkey_radial_menu` | `control+option+r` | Open or close the Quick Wheel |
| `hotkey_selection` | `control+option+s` | Read the selected text and send it with quick input |
| `hotkey_talk` | empty | Tap to talk: one press starts, another sends (registered only while push to talk is available) |
| `voice_hotkey` | macOS `right_option`, Windows `right_control` | Push to talk (registered through the helper) |

An empty value registers nothing. Names that fail to register (taken by another program, or not a hot key) are marked on the settings page and told in one system notification at the start, not again in the same run; saving a key that fails notifies once more. With `--no-attention` none is registered.

## Push to talk

`src/common/push-to-talk.ts` combines the helper's ops:

- While agentd runs and the helper has shaken hands, the shell registers `voice_hotkey`. A lone key (`right_option`, and on Windows also `right_control`) starts after being held 0.15 s; a key combo starts at once.
- With the microphone granted it records; when undecided it shows the system prompt first and does not record this time. Once the grant, the recognition model and an input are there, `POST /speech/hold` (`on: true`, sent again every 4 s; agentd lets go by itself after 10 s without one) and then a C3 `stop_speech` go out before `mic.start`: she is silent while her turn goes on. The microphone opens once the hold is answered, or after 0.1 s, so that it does not record her last sound. When agentd does not take the hold, the sentence that was cut would not be said again, so the press interrupts her as a short one does. The recording hint appears only as `mic.start` goes out. A release before that has recorded nothing: the hint says that voice input could not start, or, under 0.3 s, that the hold was too short.
- The helper's `speech.started` (words recognized by Apple's recognizer, a voice detected with SenseVoice; with a `began_at` not before the `stop_speech` went out: earlier speech may be her own voice, which only stays in the recording), words recognized after the release, a short press (under 0.3 s) or Esc interrupts her: a C3 `stop_speech` and `POST /turn/cancel` (`reason: "barge_in"`), at most once a press. Any other end sends `on: false`, and she starts again from the sentence that was cut.
- `mic.start` answers once the recognizer is ready, and the microphone already records before that. A release meanwhile sends `mic.pause`: no later sound is taken in, and what was recorded is still recognized; a press again before the answer goes on recording.
- On release, a hold under 0.3 s or no recognized text sends nothing; otherwise it sends `POST /say` (`source: "voice"`). Each send carries a new `Idempotency-Key`, and a dropped connection is retried once with the same key.
- At the press (for tap-to-talk, the first tap) it notes the front window and sends it as `look_window`. When the words are about the screen (agentd's `about_screen`, by Chinese, English and Japanese words), she reads that window's text and controls before she answers; otherwise nothing is read, and the turn's material only names the window's pid and id, so the model can call `desktop_observe` itself. Where the window comes from: while observation runs, the front window of the latest attention sample; while it is paused (Do Not Disturb, she is hidden, or agentd has not answered yet), one read of the helper at the press, used for that turn only. It sends none while Read My Screen is off, the front window is the shell's own, or no window id or pid comes back. The blacklist, private windows and secure input are refused by agentd and the screen-reading path; that turn is answered as usual, without screen content.
- The four microphone buttons on pages (the hover button, the chat page, quick input, the collaboration bar) only tell `down`, `up` and `end`; the rule is in `PushToTalk.button`: held for 0.3 s or longer, the release ends the take; let go sooner, it listens on until the helper's `mic.silence`, another press or Esc; no take is longer than 2 minutes.
- While a collaboration runs, a take of the hot key or the hover button is written into the collaboration bar (`stream/bar.ts`) and posts no `/say`; the bar sends a sentence once it has ended. One that ends while the last is on its way follows by itself, unless a mute, a meeting or the lock screen came between: then the user sends it. A sentence whose answer was lost goes once more by itself, under its own ID, before the next one begins, and agentd does not do it twice; one the user typed, or one before a stop or a pause, waits for the user to send it, under the same ID; the end of a take that did not arrive is sent again every 2 s. With `live_open_mic` on, the bar records by itself: agentd hears of a take at its first recognised word, and any other take has the microphone before it. The microphone is closed while she speaks and for 0.3 s after (not where the system takes the computer's own sound out of the recording), and while muted, on standby, paused, with a card up, while the user writes in the field or left words there, with the screen locked, in a meeting, with the whole app hidden, while another program uses a microphone and until the bar is drawn.
- With the scope Current Window, each look asks the helper which window is in front now and does not go by the last beat. The picture has only this window and its own menus, popovers and sheets (`partOf` in `frames.ts`): a window of the same app over it that has no title, and a window that the system says belongs to it, itself or through others (`belongs_to` of `windows.list`). Every other window is masked, another document of the same app too, and a dialog of which the system does not say whose it is. After the window or the page in front changed, or a look was refused, a picture taken before that is not sent: the next one is waited for, or 0.3 s on a still screen. On macOS, when the screen stands still and the picture at hand is still cut to the last area too, the shell has the helper hand out one more (`HelperDisplays.refresh`). Another app that came to the front between two looks counts as such a change (the helper's `workspace.changed`). With whole displays this holds only while something excluded could be on them, or could have been: an app that came to the front between two looks may have shown a window that is gone again; they are looked at once before the capture starts, so a first picture taken before an excluded window moved away is not sent either.
- When the user ends a collaboration, the shell stops the sharing and the watch of actions first and then tells agentd (`LiveStream.withdraw`). An agentd that did not hear of it is asked to end again when it next says that the collaboration is on; nothing is shared again.
- What she does in a collaboration, and what a request ended for want of, come from agentd (`step` and `need`, in `live.notice` and `/live/state`). `LiveStream` drops a step older than the last one of the session and gives the rest to the bar, whose page gets them as `BarView.step` and `need` and puts them into one line. The bar shows a stage after another only once it has lasted 0.3 s (`STAGE_MS`), and at once where the user has to act (`user`, `count`); it shows none once the request is over. What she says while she works comes only with the private read of the panel, which the shell repeats when the notice has changed in more than its stage. The bar's act `settings` opens the place for what is missing: the system's page for accessibility or input monitoring (macOS), the Features page for computer use. When an input of the user makes her step aside, the shell tells agentd which one (`kind`: `move`, `drag`, `press`, `scroll` or `key`).
- Pictures of a collaboration (`stream/frames.ts`): none leaves between a step of hers and the helper's answer. The first one after it was either taken later than the answer, or the capture had been steady for 0.3 s (`PUSH_LAG_MS`), when the last picture is the screen as it is: a still screen pushes no new one. A window that a picture leaves out is not masked; one that may show again stays masked until a new picture. A window that only closes does not move the capture. When a window of hers has just opened over the one worked on, pictures wait up to 1 s (`LEAVE_OUT_MS`) for the capture to leave it out.
- When a collaboration gets a new picture (`difference` in `preload/capture.ts`): the media page subtracts the last one that went out from the screen as it is now, at the size the model gets, and any difference gives a new one, a single letter or a tick too. Only the text caret is different: its first blink at a place gives one, the blinks after it none. A caret is a thin upright bar as the letter l is, so a bar at the same place that has changed for 1.5 s (`BLINK_MS`) is no blink and gives one too; one that had not changed for 1.5 s gives one at once.
- How often a collaboration looks at the screen (`stream/frames.ts`): every 0.1 s while she works (`BUSY_MS`), else every 0.5 s (`IDLE_MS`), and at once when the screen changes: for each new frame of the capture the media page compares first and tells the shell only of a real change (`MEDIA_CHANGED`), for the pictures the helper pushes on macOS and for Chromium's tracks on Windows alike; a still screen gives no frame, and so no extra look. A screen that never rests, as with a video or while it scrolls, gets at most 5 such looks in a row (`AT_ONCE`), then one at the usual pace again, and the media page makes no comparisons in between.
- Each picture of a collaboration carries `changed`: how many squares of 32 by 32 pixels of the large view differ from the picture before, 0 for a thin strip (a line of text, a progress bar, a caret) and `null` when none was compared. By it agentd tells a screen that moves from one on which only a small icon turns.
- The size of a collaboration's picture (`desktopLayout` in `common/capture.ts`): the longer side of the large view is 1.05 times that of its display in points (pixels at 100 % scaling), at which text of 11 points still reads; at least 1568 pixels, but no more than the display has. The other displays are in a strip at its right, at most 320 pixels wide. The whole picture stays within the limit agentd gives; where it does not fit, the large view gets smaller.
- What the user did (`withActivity`) goes along only while the window in front is shared or the bar is in front. An action whose window title the helper did not give is not kept.
- The microphone in the chat page and in quick input goes through bridge `desktop.dictate`: the same recording, but the words, or why there are none, go back to that input box only. It posts no `/say`, notes no front window and never goes to the collaboration bar; beside her only the cards with buttons show (the recognition model download, no microphone access).

## Read My Screen

`hotkey_look`, the hover button “Show Screen”, the Read My Screen key on Home and Search (⌘K) all go through `ContextCapturer.look`. They need Read My Screen on, not Screen Awareness:

- It reads the front window from the helper at the press; with a window of the shell's own in front, it takes the first window behind it in `windows.list`.
- `lookRefusal` first judges whether the window may be read. The blacklist and secure input always refuse. Controls go through `control.observe`, which needs the Accessibility grant and which this look does not use on a browser. Without controls it takes Attach Screenshots on and no private browser window (or one that cannot be told apart). Paused observation (Do Not Disturb, she is hidden) does not stop a read the user asks for; a locked screen or a sleeping display does. The browser is asked for its window's address and private state at that moment, because a tab switch keeps the window number; the window is checked again after the text or the picture is read, and a change drops it. A refusal sends nothing: the desktop entries say why in the bubble, the main window in a toast.
- Otherwise it sends `POST /say` with the text 请查看当前窗口 ("Please check this window"), `look: true`, and `look_window` with the window id, pid, app and title. agentd reads the controls first and asks for the window's screenshot when there are none; the app and title are only matched against the blacklist and stay out of the trace.
- The chat page's **Include Read My Screen** and a plug-in action that reads the screen (「/」 in quick input, ⌘K) take the same window through `app.lookTarget` before sending and name it as the line's `look_window`. When the same rules refuse it, the line is not sent and the reason is shown. With a window attached to quick input, a plug-in action names that window instead, and agentd and the capture path judge whether it may be read.

## External services

TTS (`tts_api` the GPT-SoVITS interface, `tts_openai` the OpenAI-compatible interface, `tts_breeze` the Breeze service), the motion generation service ARDY/Kimodo (`motion`), the video motion capture service (`mocap`) and the OpenAI-compatible model API (`llm`) run outside the agent. Each service is described by `services.<id>` in config.json, which the Features page and Settings › AI Engine edit.

- Fields: `mode`, `url`, `command` (an argv array), `cwd`. A missing field takes its default; an unknown field or a field of the wrong type makes config.json fail validation (`serviceRecord` in `src/common/config.ts`). An `ssh` record an earlier version saved reads as `url` with the same address.
- `mode` picks one of four ways to connect: `off` disables the service; `app`, for `motion` and `mocap` only and their default, has agentd run the installed component `service.motion` or `service.mocap` (see [Character package tools and motion generation](characters.en.md)); `url` connects straight to `url` and the shell starts no process; `local` has the shell run `command` on this machine.
- Validation: `url` is an http, https, ws or wss address. Under `local`, `url` must be a loopback address with a port and `command` must not be empty. For `llm` over http, only a loopback address is allowed; another host needs https.
- Process management (`ServiceSupervisor` in `src/main/services/supervisor.ts`, one per service): under `local`, the shell runs `app/Resources/parent_watch.py` with runtime.python, which runs `command` in `cwd`, and the service counts as running once its port listens. The process exits with the shell.
- When the port is taken, the state is `Port <port> is in use`. A missing `cwd` gives the state `Working folder doesn’t exist: <cwd>`.
- After a crash it restarts with agentd's backoff. Stopping sends SIGTERM, then SIGKILL after 4 s.
- The output of the services the shell runs (`local`) goes to `logs/services.log`; under `app`, agentd runs the service and appends its output to `motion-run/logs/server.out` or `mocap-run/logs/server.out` in the state directory.
- Bridge ops (`protocol/ui-bridge/ops.json`, implemented in `src/main/ops/services.ts`): `services.read` reads each record in config.json, a missing one at its default; `services.save` stores one record and restarts that service; the running agentd reads a speech service's record again, for another it restarts; `services.start`, `services.stop` and `services.restart` control one service. `services` in `app.runtime` reports each service's state.
- agentd reads the services, the plug-in switches and `voice_provider` in config.json itself; the shell passes none of them as arguments (C9).

## Single instance and page guard

- One shell per support directory: `app.requestSingleInstanceLock` takes the lock after `userData` is set to `<support dir>/electron`, so runs with different `--config` do not block each other. Without the lock the shell logs `LOCKED …` and exits 0.
- Page guard (`src/main/web-guard.ts`): navigation is allowed only to `agentic-complex-ui://app`, and http(s) links go to the system browser; pages cannot open new windows; the context menu appears only in editable fields and over selected text.
- Error-level console messages of a page go to `ui.log` in the page log directory: at most 60 lines a minute, each cut to 4096 characters, moved to `ui.log.1` at 1 MiB.

## Logs and error records

- A `.log` under `<support dir>/logs/` past 20 MiB moves to `.log.1` (one generation): at shell start, then at most once a minute while running; those that children hold open (`avatar.log`, `agentd.log` and the rest) are copied to `.1` and emptied in place, so the child writes on from the start.
- Error records go to `logs/error.jsonl` (`src/common/error-record.ts`), one JSON object a line: `{t, component, code, message, detail?, turn_id?, trace_id?, req?, stage?, exit?, cause?, errno?, errors?, pid?, up?, engine?, build?, count}`. `t` is ISO time; `component` is one of `shell`, `renderer-link`, `bridge`, `page`, `agentd`, `host`, `helper`; `message` is cut to 300 characters, `detail` to 500. No prompt text, tool input, op arguments or secrets.
- Where and why it failed (`protocol/errors/fault.ts`; agentd's is `infra/fault.py`): `errors` is the chain of exceptions, the origin first, each `{type, at}`; `at` has the app's own `file:line:column`, of native code `module+0xoffset`, the innermost first. `cause` and `stage` are names of `protocol/errors/faults.json`, `errno` the system's or SQLite's name of the error (of a native process Vulkan's name, or `HR_<HRESULT>`), `exit` the status or signal, `build` `<version>[-<build>]+<commit>`.
- The first occurrence of a (`component`, `code`, `message`, `stage`, `exit`, `cause`, `errno`, place) is written at once with `count` 1; its repeats within 60 s become one line when that minute is over, `count` being the repeats, and one line a minute while they go on. The total of an error is the sum of its lines' `count`. At quit the counts not yet written are written.
- `code` is one of these only (`ERROR_CODES`):

| code | Written by | message |
|---|---|---|
| `op_failed` | bridge: an op the page called failed | `<op> <bridge error code>`, `req` the op; `detail` the text key of the reason when it is one of the shell's own fixed sentences (`appMain:shared.disconnected`); any other reason may hold private text and is left out |
| `host_exit` | host: the renderer exited on its own (non-zero or by a signal) | `status=<n>` or `signal=<n>`, `detail` the last `error:` line of that run's output |
| `host_message_rejected` | renderer-link: the renderer sent a message against C3 | `type=<type> why=<field or reason>` |
| `permission_denied` | helper: a system grant is missing | `<grant> <op>`, the grant `accessibility`, `screenRecording`, `inputMonitoring` or `microphone`, `req` the op |
| `page_exception` | page: an exception of a page (caught by an error boundary, or uncaught) | `[<route>: ]<Type: message>`, `detail` the first component frame or the source |
| `shell_exception` | shell: an uncaught exception or promise rejection of the main process | `<message>`, `detail` the first stack frame |
| `shell_process_gone` | shell: a page, GPU or utility process of the shell ended on its own (a clean exit, one that another program ended, or one while the app quits, is not recorded), `req` being which page or process; the main process crashed in the run before, recorded at the next start from its dump; a page hung for over 10 seconds | `<type> <reason> status=<n>`, `main <exception>` or `page <surface> unresponsive` |
| `agentd_exit` | agentd: agentd exited on its own | `status=<n>` or `signal=<name>`, `detail` its last traceback or `error:` line |
| `agentd_unresponsive` | agentd: agentd ran, then did not answer for 60 seconds, and the shell ended it to restart it | `no /health answer for 60 s: ` followed by `status=<n>` or `signal=<n>` |
| `helper_exit` | helper: the platform helper exited on its own, or the shell ended it for not answering or for a message against the protocol | `status=<n>` or `signal=<name>`, `detail` the tail of its stderr or why it was ended, `req` the op without an answer |
| `switch_failed` | shell: a character switch failed | `<from> -> <to> <code>`, the `code` from `protocol/errors/errors.json`, `detail` its detail; `stage` tells whether it waited for the new renderer to connect (`hello`) or for its answer (`waiting_for_reply`) |
| `preview_failed` | shell: the Operator page's live preview failed | `<character> <code>`, the `code` as above |
| `startup_failed` | agentd, host, shell: agentd refused to start, the renderer did not answer after its start, or the packaged app could not prepare itself | `<part> <why>` |
| `install_failed` | shell: an update was not found, downloaded or put in (`stage` tells which) | `update`, `detail` the reason |
| `part_failed` | host, helper: a part of the renderer or the platform helper failed and the rest went on | the part (`parts` in `protocol/errors/faults.json`), or the helper's op or event; `req` the same, `detail` the error |
| `internal_error` | agentd: a command-line tool (imports, dances, outfits) ended by an error of its own | `<script> <command>`, `detail` the end of its stderr |
| `import_failed` | shell: a character package was not imported | `<code>`, the `code` as above |

- Noise: on one connection, each `rejected type=… why=…` goes out at most once a minute, the skipped count riding on the next one as `(+N more)`. `desk: <panel> frame` at most once a minute per panel (the latest frame); the Operator page preview's frame-rate line after each load's first at most once a minute.
- A process that the system or the user ended is not recorded: it ended in one of the ways in `outside_exits` of `protocol/errors/faults.json`, or within 2 minutes after Windows asked to end the session, or after a process ended in one of the ways in `session_exits`, without an error of its own (a traceback, an `error:` line or a crash). The supervisor's log still has its `exit child=` line.
- A renderer or helper that goes on after an error writes `fault <part> <Unix seconds>: <error>` to its own log. The shell (`src/main/child-faults.ts`) reads the new lines before each sending of error reports and at quit, and records them as `part_failed`. Only errors of the program go there; trouble with a character package or a file of the user is a plain log line.
- Where the shell catches an error and goes on, it calls `slip(error)` of `log.ts`: an error of the program (`TypeError`, `ReferenceError`, `RangeError`) is recorded as `shell_exception`; a network, a file or a refusal is not. The script of the built-in engine Pi (`pi_runner.mjs`) follows the same rule: a `fault` frame tells agentd the class of the error and its places in the script, and agentd records it as `internal_error`. An error the model returned is not one.
- **Copy Diagnostics** gives a structured summary only: version, build, platform, each child process's state code, the count and latest time of each error code in `error.jsonl` and `agentd-error.jsonl`, and the names of the crash dumps; no log text and no error detail.
- Error reports (`src/main/reports.ts`): a minute after launch and then every hour, what is new in both error records is made into reports and sent, each failure once a day and at most 10 a day. `src/common/report.ts` makes a report anew value by value: a value has to be in a table built into this build or a number in its range, and no text of a record is used. A process that ended, a character switch, a drawing failure and a local model's failure also have the machine, the memory and the model's version: `src/main/machine-log.ts` reads the memory use every 10 seconds while the renderer runs, the character is not hidden and the switch is on, keeps 70 minutes, and saves them to `logs/memory.json` at quit; a report takes the failed process's last reading, at most 60 seconds old, as ranges; for one that failed as it started and has no reading, only the machine's. Nothing is sent before the notice has been on screen, with the switch off, while the settings cannot be read, or from a checkout. The state and the reports of the last 30 days are in `logs/reports.json`; when that file cannot be written as the switch goes on, the time it went on is in `config.json` (`error_reports_from`). The receiver is in `tools/report-server/`.
- Crash dumps (`src/main/crash.ts`): Electron's crashReporter writes the dumps of the main, page, GPU and utility processes to `logs/crashes`; nothing is uploaded, the newest 3 are kept, and **Delete All Local Data** deletes them too.

## Quitting

Each SIGTERM and SIGINT calls `app.quit()`, the same path as the tray's **Quit Agentic Complex**: `will-quit` first stops the renderer, agentd and the helper (`src/main/index.ts`). Electron's own handler takes only the first signal and then restores the default action, so a second signal while the children stop would kill the main process at once. Electron installs its handler after the main script's first run, so the shell installs its own after `app.whenReady()`. Windows has no SIGTERM to catch.

A file exported to a place the user chose (`saveAt` in `src/main/files.ts`) is written beside it first and replaces the old one only when it is whole; the quit waits for the ones being written.

## Windows differences

- The renderer is `efw.exe`. Windows has no app bundle, so a launch from the repository needs `avatar_executable` in config.json to draw characters. The shell connects to the named pipe the renderer creates and tells it the pipe name with `--agentic-complex-host-socket`.
- With a character library (`character_catalog`) the shell starts from the `name`, `gender`, `render`, `vulkan_frame` and `worn_by` of the `current.json` rows alone, and the renderer opens the packages; everything else about the characters comes from agentd's `GET /characters`, whose last answer stands while agentd restarts. A character whose `vulkan_frame` is false is not rendered on Windows, like a text-only character.
- Switching characters: the shell passes the renderer `--character-catalog <library>/current.json`, which it reads again at each `set_character`, and it switches in process without a restart; switching to or from a text-only character restarts it. When the current character's package changed (a motion or an outfit imported or deleted, a new version), the shell sends `set_character` with `reload`: the old one is drawn until the new one is ready, then she fades out and in (0.2 s each); the renderer restarts only when that fails.
- No empty frame in a switch, on both systems (`hc_switch`): the old character draws, moves and speaks as ever until the new one is ready, whose first frame has been drawn off the screen too. Only then do her plays end (`character_switch`) and she leaves, and the frame after her last one is the new character's. When the new one is not ready within 18 s, or fails to load, the old one stays on the desktop as she is.
- Loading ahead: a click on a head on the Operator page sends `prepare_character` (`character.prepare`) before the confirm dialog opens, with the look part of a `set_character`. The renderer builds her off the screen and answers nothing, and agentd does not change. The confirmed switch takes her when the look is the same, and waits for her while she is still built. A cancel, leaving the page, another head (no `id`, or that one's), a hide, a lost link to the renderer, or 60 s without a switch release her. A text-only character, the one shown and a switch that runs prepare nothing; a preparation that fails is silent, and the switch reports as ever. The ring, the console, the chat and the tray have no confirm step and load at the switch.
- Coming and leaving, on both systems: a hide from a menu or a page carries `leave` in `set_visible`; the renderer then draws her leaving, for 0.5 s at most, before it hides its window and takes the `quit` behind it. A hide by the hot key, or for a recording or a meeting, goes without it. In a switch to another character the old one leaves and the new one comes with the same effects; before the `quit` for a text-only character the shell sends `set_visible` with `leave` too, without counting her as hidden. A model that cannot show them, and **Dissolve Effects** off, leave a plain hide, and a fade out and in (0.2 s each, never quite to nothing) in a switch.
- An appearance made from the user's own model is a package of its own in the character library. Its `current.json` row names the character it belongs to in `worn_by`, and it is not listed as a character. When she wears it, the renderer loads that package and the shell swaps the two ids in the messages to and from the renderer (`src/main/renderer/link.ts`); everything else keeps the character's id. The renderer's own connection to agentd goes by the character's id too, which it reads from `origin.worn_by` in the package's `character.json`, so she speaks and moves as ever. agentd learns from `body_id` which body is shown and takes the motions from that package. When it fails to load, she goes back to her own look.
- **Hide While Screen Recording or Sharing** (`hide_on_screen_capture`) has three values: `always` (the default on macOS), `together` (Windows only, and its default) and `never`. On Windows a change applies at once through `hide_on_capture` of `set_render`; `together` leaves her out only while Live Desktop Collaboration shares the screen (`src/main/renderer/captures.ts`), and she is masked until the renderer confirms it. With `never` she stays masked for the whole collaboration. While **Game Dailies** runs MaaEnd, which plays from pictures of the whole screen, she is left out whatever the value is.
- Default directories without `--config`: support directory `%APPDATA%\local.agenticcomplex.companion`, agentd state directory `%LOCALAPPDATA%\Agentic Complex\agentd`, page logs `%LOCALAPPDATA%\Agentic Complex\Logs`.
- The Windows helper implements every op family with Win32 and UI Automation, including push-to-talk (`ops_voice.cpp`), computer control (`ops_control.cpp`), accessibility reads (`ops_uia.cpp`) and OCR (`ops_ocr.cpp`).
- While the app in front plays a video, the shell asks `ax.video_rect` where in the window it is, and she clears only that part, on both systems and whether Screen Awareness is on or off, but not while she is hidden or the screen is locked or asleep; with null as the answer the whole window counts. The Windows helper knows only pages in Chromium (Chrome, Edge, Electron apps): UI Automation does not tell a video from any other box of a page, so the helper goes by the tag name in IAccessible2. When the window in front is a browser's, it first reads the name the browser gave the window and judges it as `browser.front_tab` does (`browser_private.h`): a private window, or one it cannot tell, is not searched and the answer is null. It is null too when another window came to the front meanwhile.
- The Operator page preview goes over C3 as `preview` messages; its frames are shared textures whose handles `native/win/preview.cpp` duplicates; Velopack (`vpk pack`) makes the installer and updates; nothing is signed.

## Adding a helper op

macOS (`app/helpers/mac`):

1. Write the op and add it to `Ops.handlers`.
2. Write a request for it in `protocol/C12-platform-helper/examples/ok-*.ndjson`; `Tests/replay.py` sends it and checks the answer. When the request could reach another program, point it at the replay itself in `aim`. The replay takes the op list from the `platforms` of each op in `ops.json`.
3. When `ops.json` changes, run `python3 -I protocol/tools/gen_all.py --write`; it regenerates `OpTable.generated.swift` and the Windows `src/ops_table.generated.h`.

Windows (`app/helpers/windows`):

1. Write `Outcome my_op(const json::Value& params)` in `src/ops_win32.cpp` (or a new `src/*.cpp`; `build.bat` compiles them all). `params` has already passed the `ops.json` check. Return `success(result)` or `failure(code, message)`; the code is a common C12 code or one in the op's `errors`, and the message never holds what the op read.
2. Add it to the table in `find_handler`. From then on `hello` lists it; before that it answers `unsupported`.
3. The replay takes the op list from the `platforms` of each op in `ops.json`.
4. When `ops.json` changes, regenerate `src/ops_table.generated.h` with `python3 -I protocol/tools/gen_all.py --write`.
5. Ops that touch UI Automation run on the two MTA threads of `src/uia.h` (one reads windows and takes the events, the other reads only the focus) and set their own timeouts; ops that open listeners or devices stop before the `shutdown` answer.
