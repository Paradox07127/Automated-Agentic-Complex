# User manual

This manual explains what each feature of the app does, where it is, how to turn it on, and what happens then.

`{key:…}` in the text stands for a shortcut. The keys are listed in [Shortcuts](start/hotkeys.en.md); if you changed one, yours applies.

## First Steps

- [Getting Started](start/first-steps.en.md)
- [Shortcuts](start/hotkeys.en.md)
- [Features and system permissions](start/permissions.en.md)
- [Install, update and uninstall](start/install.en.md)
- [The main window](start/main-window.en.md)

## Meet Her

- [Move her and change her size](her/move.en.md)
- [Clicking, head pats and other touches](her/touch.en.md)
- [Quick Wheel](her/wheel.en.md)
- [Quick Input](her/quick-input.en.md)
- [Show or hide her](her/hide.en.md)
- [Click-through](her/click-through.en.md)
- [When she sleeps](her/sleep.en.md)
- [Drop files, text or links on her](her/drop-file.en.md)
- [Playing cards with her](her/card-game.en.md)
- [Spraying water at her](her/water-play.en.md)
- [What she does on her own](her/behavior.en.md)
- [The bubbles and icons beside her](her/bubble.en.md)

## Basics

- [Search and Restore Defaults](basics/settings-search.en.md)
- [Open at Login](basics/launch-at-login.en.md)
- [Spending and Daily Limits](basics/usage-cap.en.md)
- [Menu Bar & Tray Icon](basics/menu-icon.en.md)
- [Notifications and Do Not Disturb](basics/notifications.en.md)
- [Notices, Manual, Mailbox and Updates](basics/news.en.md)
- [Developer Mode](basics/developer-mode.en.md)

## Chat & Voice

- [AI Chat](talk/ai-chat.en.md)
- [Voice: Hear Her, Talk to Her](talk/voice.en.md)
- [Breeze Voice: Models, Voice Styles and Emotion](talk/breeze-voice.en.md)
- [Reply Language](talk/reply-language.en.md)
- [Reminders](talk/reminders.en.md)
- [Memory: See What She Remembers](talk/memory.en.md)
- [Focus With Her](talk/focus.en.md)

## Operator & Looks

- [Switch Operators](character/switch-character.en.md)
- [Import and Manage Operator Packs](character/import-pack.en.md)
- [Appearance and Appearance Mods](character/look-and-motion.en.md)
- [Motions and Expressions](character/motions.en.md)
- [Motion Editor](character/motion-graph.en.md)
- [Overview, Persona and Voice Panes](character/profile.en.md)
- [Dance](character/mmd.en.md)
- [Motion Generation](character/motion-generation.en.md)
- [Video Motion Capture](character/motion-capture.en.md)

## Screen & Reports

- [Screen Awareness](sense/screen-awareness.en.md)
- [Read My Screen](sense/screen-reading.en.md)
- [Live Desktop Collaboration](sense/screen-live.en.md)
- [Watch Together](sense/watch-together.en.md)
- [Daily Report](sense/daily-brief.en.md)
- [Agent Sessions](sense/coding-sessions.en.md)
- [Recap and Projects: Her Record of Your Day](sense/review.en.md)

## Tasks & Agents

- [Tasks & Schedules](tasks/dispatch-tasks.en.md)
- [Computer Control](tasks/computer-use.en.md)
- [External Agent Access](tasks/external-agents.en.md)
- [External AI Engines](tasks/other-kernels.en.md)
- [Game Dailies](tasks/game-dailies.en.md)
- [Custom Plug-ins](tasks/plugins.en.md)

## Visuals & Behavior

- [Picture quality, frame rate, visual effects and weather](look/picture.en.md)
- [Playing with windows](look/window-play.en.md)
- [Full body, upper body and photos](look/camera.en.md)
- [Dark mode, text size and display language](look/app-look.en.md)

## Privacy & Data

- [Exclusion List and Redaction](privacy/filters.en.md)
- [Local data, where it is kept and how to delete it](privacy/local-data.en.md)

## Troubleshooting

- [Copy Diagnostics](trouble/copy-diagnostics.en.md)
- [She Doesn’t Talk or Has No Sound](trouble/no-voice.en.md)
- [The Model Won’t Connect](trouble/model-offline.en.md)
- [The Operator Doesn’t Appear](trouble/avatar-missing.en.md)

For more ways to solve problems, and every error code, see [Troubleshooting](../troubleshooting.en.md).

## Writing manual pages and notices

The app and the documentation site read the same files; nothing is copied by hand.

- The app shows only the manual installed with it. Notices are also fetched from the site, so older versions of the app get new ones too. When a notice is about something only a new version has, give it a `min_version`.
- A link whose address starts with `app:` opens a page inside the app, and shows as bold text on the site. When the app does not have that place, only the text shows and it cannot be clicked. Write `app:<page>[/<place>]`: `app:settings/<group>/<setting row>`, `app:features/<setting row>` (a feature's switch is `plugins.<feature>`), `app:character/<tab>`, `app:memory/<tab>`, `app:tasks/<tab>`.
- A manual file is named after its `id` and sits in the directory named after its group; its address on the site is made of these two names.
- Formatting that both the app and the site support: three levels of headings (`##`, `###`, `####`, each smaller than the one before), `**bold**`, `*italic*`, `~~strikethrough~~`, `` `code` ``, `{key:…}`, links, nested lists (indent the next level by three spaces), tables (`:-:` centers, `--:` aligns right), the `---` rule, `<br>` line breaks, code blocks, and the `> [!NOTE]`, `> [!TIP]` and `> [!WARNING]` boxes.
- Pictures go in `docs/images/` (png, jpg, webp or svg; only letters, digits, dots and hyphens in the file name). Put `![description](../../images/<file name>)` on a line of its own; in a notice the path is `../images/`. Pictures are packed into the installer, so compress them to 300 KB or less first. Say in the description what the picture shows: until a picture arrives with an app update, the app uses the description as a link.
- Whatever follows a line with only `<!-- web -->` shows only on the site; the app shows just the part before it.
- Notices go in `docs/notices/<yyyy-mm-dd>-<short English name>.md`. The head has one `key: value` per line: `id`, `tag` (`SYSTEM`, `GUIDE` or `RELEASE`), `date` (the same as in the file name), `title`, `titleEn`, and optionally `banner` and `bannerEn` (a short line on the picture), `min_version` and `max_version` (the first and last app version it applies to, as `0.3.0` or `0.3.0-20261221.1`; `0.3.0` alone includes all of its builds). After the head comes the Chinese text, then a line with only `<!-- en -->`, then the English text. The first paragraph of each text also serves as its summary.

## The English manual

- As in `docs/guides`, the English version is a separate file: next to each page is a `<id>.en.md` with the same name. Its head is the same as the Chinese page's, with only `title` in English. The text is all English; one file never mixes two languages.
- With an English or Japanese interface the app reads the `.en.md`, or shows the Chinese page while there is none; search looks in the language the interface shows. The site's English directory (`en/`) works the same way: a page with an `.en.md` shows English, other pages show Chinese.
- Links in English pages: link to the `.en.md` when the target page has one, otherwise to the Chinese `.md`. After translating a page, change the links to it in the other English pages to `.en.md`, and add it to this list of pages.
- `{key:…}`, `app:` links, pictures and `<!-- web -->` are written as in the Chinese page.
- Names on the interface always follow the English in `protocol/i18n/en`. The table at the end of the [Chinese manual index](README.en.md) lists the common ones. For a name that is not in the table, look up the English of the same Chinese word there first; do not make up another translation.
