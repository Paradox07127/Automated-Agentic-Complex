# Web UI

[简体中文](web-ui.md) · [Documentation index](../README.en.md)

## Overview

`web/` is the React + TypeScript UI that runs in the windows of the [Electron shell](shell.en.md). It has two entry points: the main window `main.html` and the desktop panels `stack.html`. In the app, pages call the shell and agentd through the native bridge `window.agenticComplex` that the shell injects; opened in a browser, pages use the fake bridge and the data in `src/mock/`. The build output goes into the web-ui component. Build and test commands are in [Development](../development.en.md#web).

## Build constraints

- The release build uses the `node` on PATH (no older than `engines.node` in `web/package.json`, now 24.22.1). It first installs `node_modules` from `package-lock.json` with `tools/platform/npm_ci.py` (not again while the lock file, `package.json` and node are the same), then `vite build --mode app`, which writes `main.html`, `stack.html` and `assets/` (the page list is `release.py`'s `WEB_PAGES`, which the gate's web-build suite checks too) flat into the web-ui component's `payload/ui/`.
- The output must hold no `data:font`: the app's CSP allows fonts only from `agentic-complex-ui:`, so `vite.config.ts` sets `assetsInlineLimit: 0` and `tools/release/release.py` checks after the build.

## URL state

The main window uses hash routes: `main.html#/<page id>?state=loading|empty|error&still=1&demo=<name>&theme=light|dark`.

- `useDemo()` (`src/shell/demo.ts`) reads `still` and `theme`; only the fake bridge and the mock data read `state` and `demo`: `PAGE_READS` in `src/bridge/fake/agentd.ts` lists the requests `state=loading` and `empty` hold back on each page. The app build reads none of them.
- Reduced motion: `src/design/reduceMotion.ts` sets `data-reduce-motion` on `<body>` while the system asks for it, and the shell sets it on the `<html>` of the main window and of the desktop panels (not the collaboration bar) while the setting is on; styles and scripts read only this attribute, never `prefers-reduced-motion`.
- `still=1`: `src/design/reduceMotion.ts` sets `data-reduce-motion` on `<body>`, so animations end at once (`base.css`); the fake bridge's feed sends no events.
- The theme follows the system by default: `src/shell/useSystemTheme.ts` reads `prefers-color-scheme` (the app theme in Settings changes it through Electron's `nativeTheme`), and both the main window and the desktop panels write `<html data-theme>`. `theme=light|dark` is for screenshots and debugging only and wins over the system.

## Interface rules

- The look follows the game and the approved design boards. Sizes, colours, spacing, corners and shadows come from the tokens in `src/design/tokens.css` (change them in `tokens.json`) and parts from `src/ui`; a value measured on a board is used as it is, not rounded to a fixed scale.
- The theme follows the system's light or dark setting; there is no default dark theme.
- English labels use Title Case.
- The keyboard focus ring is the one double line in `base.css` (`--ef-focus`: yellow on dark, ink on light); a part whose ground is the same in both themes sets only that variable.
- Art: a part has one look, the game sprites'. Shape, size and colour go in the base rule; a declaration that names `url('/game-ui/kit/<name>.png')` goes under `:global(html[data-kit])`, an attribute of `<html>` in a build that carries the sprites. In a build without them (the public one included) a part is a flat box. Every icon is drawn by `Icon`: each name has a 24-grid drawing of our own in `ui/iconPaths.ts`, and in a build with the sprites those named in `ui/iconSprites.ts` show the game's own icon instead (`/game-ui/icon/<name>.png`); a feature names its icon in `icon` of `protocol/plugins/plugins.json`. Single-colour images that need tinting use `mask` with a colour token.
- Game sprites: white templates sit under `game-ui/kit/` of the page's origin. The shell adds `data-kit` to `<html>` as it serves a page whose origin has `game-ui/`; `vite.config.ts` does for a preview in a browser. Without sprites a piece is a flat box.

## Copy

- Explanatory text is at most one line per block and at most 30 characters, and only says what changes the user's decision; explanations of interface behaviour go into an InfoTip (ⓘ).
- Never on screen: issue numbers, 未核实 (unverified), 需新增 (to be added), 需要后端 (needs backend), internal field names, bilingual labels. Missing data shows “—” with an ⓘ that reads “The background service doesn't provide this yet”.
- An empty state is one line of reason plus one action; an empty chart draws no axes. A fact appears only once in a view.
- Raw reports have three parts (`features/trace/RawFold`): a summary of at most three lines, then a chart or table, then the folded original (CodeBlock, preview of at most 20 lines, with “Show All N Lines”). JSON renders as a key-value table; the level menu of the logs shows how many errors and warnings there are.

## Display language

- The interface speaks Simplified Chinese, English or Japanese. Settings › General › Display Language (config.json `ui_language`) picks one or follows the system: the first system language the app has, any Chinese as Simplified Chinese, else English. While Reply Language is Follow the Chat, her replies start in it, and the background's fixed notices (reminders, the usage warning and others) use it.
- All on-screen text, the shell's menus, dialogs and notifications included, lives in `protocol/i18n/<zh-Hans|en|ja>/<namespace>.json`, one namespace per area; zh-Hans is the source. `npm run i18n:types` writes `protocol/i18n/resources.d.ts`, so a wrong key or a missing `{{placeholder}}` fails `tsc`.
- A page reads its text with `useTranslation('<namespace>')` or `i18next.t('<namespace>:<key>')`, never from a table filled when its module loads. A sentence is one key with placeholders, never joined from pieces. English plurals use `_one`/`_other` with `count`. Dates and numbers format with `intlLocale()` (`src/i18n.ts`).
- The page starts in the URL's `lang=zh-Hans|en|ja` (screenshots and tests), else the shell's language. A change arrives through the bridge's `onLanguage`: `src/i18n.ts` loads that language's text, switches and sets `<html lang>`; `src/shell/LanguageRoot.tsx` then mounts the page anew and React Query reads the shell's and agentd's text again.

## Checks

- `npm run check` checks keys, placeholders and generated types across all three languages, then runs TypeScript. Last, knip looks for unused exports and jscpd for copied code.
- `npm run e2e:smoke` opens each page with a `route.ts` file, checks for visible, nonempty main content and reports page errors.
- Unit tests use `isDisabled` from `tests/unit/dom.ts` to check both native `disabled` and `aria-disabled`.

## Layout

```
main.html  stack.html        two entry points: the main window; the desktop panels (transparent background)
src/
  main.tsx  stack.tsx       mount scripts of the two entry points
  design/   tokens.json (the one token source) gen-tokens.ts  tokens.css (generated, committed, never hand-edited) base.css
  bridge/   protocol.ts (bridge interface and capability bits; every type is exported here) fake/ (fake bridge) index.ts (getBridge) agentd.ts (agentd requests)
  mock/     mock endpoint modules, usually one <id>.ts per page; endpoints that several pages call are in shared.ts; types.ts holds the types
  shell/    layout, command bar, router, ⌘K palette, useDemo, page registry
  pages/    <id>/route.ts + Page.tsx: home overview chat tasks inbox memory character features diag settings onboarding (the mmd and trace directories have no route.ts: they are modules used by Operator and Diagnostics, not pages)
  surfaces/ desktop/ (root components of the desktop panels: bubble dock chip mood cmd console camera photo annotate title grant cards dance downloads collab visitor; the Quick Wheel is cmd/ring)
  guide/    page tours
  i18n.ts  i18n/  locales/  display language switching and the resource chunk of each language
  assets/   fonts/ (the bundled font)
  data/     agentd queries shared across pages
  ui/       base components
  charts/   charts
  features/ composites shared across pages: approval character codex error files fix help kernel markdown message observe task trace usage
  domain/   state unions, entity types, time formats and the like
  mock/fixtures/  shared mock data
tests/      unit/ (vitest)  e2e/ (Playwright)
scripts/    i18n.mjs  i18n-types.mjs  route-contract.ts
```

## Block reference

The blocks are in directory order. Each block has four lines: what it does, its entry, where its data lives, how to test it. Code paths are relative to `web/src/`; `scripts/` is relative to `web/`. A unit test name means `web/tests/unit/<name>.test.ts(x)`, and an e2e name means `web/tests/e2e/<name>.spec.ts`. `e2e:smoke` is `npm run e2e:smoke`, which opens each page that has a `route.ts`.

### `scripts/`

- Does: the web checks. `i18n.mjs` checks the resources of the three languages. `i18n-types.mjs` writes `resources.d.ts`, which is not in git; each type check of the web and the shell runs it first. `route-contract.ts` checks the routes that the web sends to agentd.
- Entry: `check`, `check:unused`, `check:dup`, `check:routes` and `i18n:types` in `web/package.json`.
- Data: reads `src/**`, `protocol/i18n/`, `protocol/errors/errors.json` (`i18n.mjs` checks the `errors` namespace against it) and `protocol/ui-bridge/routes.json`.
- Tests: none.

### `bridge/`

- Does: the one door to the shell and agentd. `protocol.ts` holds the bridge types and capability bits. `agentd.ts` wraps agentd requests. `agentd-routes.generated.ts` holds the generated request and reply types. Each area has typed helpers. `fake/` is the fake bridge.
- Entry: `main.tsx` and `stack.tsx` call `loadFakeBridge()` first. After that, code calls `getBridge()` from `bridge/index.ts`: the native bridge when `window.agenticComplex` exists, else the fake bridge.
- Data: `protocol/tools/gen_routes.py` writes the route table and also `protocol/ui-bridge/routes.json` from `agent/agentd/route_registry.py`. The fake bridge dispatches in `bridge/fake/agentd.ts`; its example endpoint `/health` is in `mock/shared.ts`. The page clock is `appNow()` in `bridge/clock.ts`.
- Tests: unit `agentd-calls`, `bridge-shared-streams`, `platform-text`, `wire-fixtures`; `npm run check:routes`.

### `charts/`

- Does: chart components `LineChart`, `NodeChain`. The internal parts are the scales (`scale.ts`) and `useWidth`.
- Entry: library, imported from `charts/index.ts`. `useWidth` is used only inside the module.
- Data: props only.
- Tests: none.

### `data/`

- Does: agentd queries shared across pages, and the React Query setup. It reads failed queries again when agentd comes back, reads again after a character switch, and resets when access changes.
- Entry: library. `main.tsx` calls `createQueryClient`, `refetchFailedWhenAgentdUp`, `rereadOnCharacterSwitch` and `followSettings`.
- Data: agentd `/feed`, `/blacklist`, `/conversations`, `/diag/state`, `/episodes`, `/memory`, `/release-mail`, `/work` and others; bridge `app.info`, `app.onRuntime`, `character.list`, `feed.subscribe`, `guide.state`, `guide.mark`, `settings.*`.
- Tests: unit `agentd-up-refetch`, `query-client-offline`, `character-switch-reread`, `runtime-query`, `runTools`, `release-mail-data`, `shared-reads-fresh`, `kept-error`.

### `design/`

- Does: design tokens and global CSS. `tokens.json` is the source, and `gen-tokens.ts` writes `tokens.css` (committed, never edited by hand). `base.css` loads HarmonyOS Sans with `@font-face`. It also holds `keyboardFocus.ts`, `reduceMotion.ts`, `gameClips.generated.ts` and `moodFrames.generated.ts`.
- Entry: `main.tsx` and `stack.tsx` import `tokens.css` and `base.css` first. `npm run gen:tokens` writes `tokens.css` again.
- Data: static files only.
- Tests: `fx-idle` imports `gameClips.generated.ts`.

### `domain/`

- Does: the shared domain layer: state unions, entity types, wire adapters (`adapt/`, `wire/`), time and number formats, error and reply failure text, voice state, pending items and schedules.
- Entry: library, imported from `domain/index.ts`.
- Data: sends no requests. The adapters match agentd's reply shapes, such as `/attention/summary`, `/character/runtime`, `/trace/turns`, `/approvals` and `/agent/interactions`. `voiceReasons.generated.ts` is generated.
- Tests: unit `domain`, `domain-adapt`, `request-bodies`.

### `features/approval/`

- Does: approval and question cards: `ApprovalCard`, `DiffPreview`, `QuestionBox` and the text of the danger rules.
- Entry: library, imported from `features/approval/index.ts`. `decide.ts` sends the requests; it is not in `index.ts`, so import it on its own; `pages/tasks/actions.ts` and `useOverviewActions.ts` import it. The desktop status column and bubble and the Chat, Tasks, Daily Report and Home pages use this block.
- Data: `decide.ts` sends `POST /approvals/:id/decision` and `POST /agent/interactions/:id/answer`. agentd keeps an answer she cannot go on with: the question comes back `pending` with `answer.error`, and `QuestionBox` shows the reason and Continue, which sends the kept answer again.
- Tests: unit `approval-session`, `dangerous-approve`, `question-one-tap`, `features-decision`; e2e `today`, `task-detail`.

### `features/character/`

- Does: character and dance composites, such as `ImportRun`, `MotionEditDialog`, `MotionFigure`, `PlayBar`, `Transport`, `ViewCube`, `Volume` and the lyrics `DanceLyrics`, and hooks, such as `useDances`, `useHerNow`, `useHostCharacter`, `useImportState`, `useMotionLibrary`, `usePreview`. The character switch is in `switchCharacter.ts`, the label tables in `labels.ts`, the model conversion in `conversion.ts`.
- Entry: library with no `index.ts`. Pages import each file directly, for example `pages/mmd` and `pages/home`.
- Data: agentd `/characters/:id/motion-figures` (`figures.ts`), `/desktop/presence` (`useHerNow.ts`); bridge `character.import`, `character.switchTo`, `character.listImportedMotions`, `character.removeMotion`, `character.renameMotion`, `avatar.controlAction`, `avatar.onActionProgress`, `avatar.preview.*`, `dances.get`, `dances.change`, `dances.onChange`, `mmd.onBake`, `feed.subscribe`, `capabilities.avatar`; `data/roster`, `data/runtimeSnapshot`, `data/settings`.
- Tests: unit `character-preview`, `model-import`, `action-transport`, `character-page`, `dance-bar`, `dance-shelf`, `mmd-page`.

### `features/codex/`

- Does: the data and views of the in-app manual. It reads `docs/manual` (the troubleshooting entries are in `docs/manual/trouble/`), `docs/guides`, `docs/notices` and `protocol/plugins/plugins.generated.mts`. The view is `MarkdownView`; the website links are in `site.ts` and `links.ts`.
- Entry: library, imported file by file (`data.ts`, `showcase.ts`, `notices.ts`, `MarkdownView.tsx`, `links.ts`, `site.ts`): `features/help`, `pages/features`, `shell/CmdPalette.tsx`, `data/releaseMail.ts` and `pages/inbox`.
- Data: imports `docs/` files at build time (Markdown with `?raw`, images from `docs/images`) and `protocol/ids.json`. It calls neither agentd nor the bridge.
- Tests: unit `markdown-view`, `manual`, `help-panel`.

### `features/error/`

- Does: the shared error notice `ErrorNotice`.
- Entry: library, imported from `features/error/index.ts`.
- Data: calls neither agentd nor the bridge.
- Tests: unit `error-notice`.

### `features/files/`

- Does: the parts shared wherever a file she made is listed: the icon `FileGlyph`, and `useFileKeys`, which gives the click (open), the right-click menu (open, show in its folder, copy the path, go back to the version before) and the question before going back.
- Entry: library, imported from `features/files/index.ts`. `Artifacts.tsx` of the Tasks page and `ReplyFiles.tsx` of the Chat page use it.
- Data: agentd `POST /agent/artifacts/revert`; bridge `open.artifact`, `open.revealInFinder`, `clipboard.writeText`.
- Tests: unit `chat-files`, `task-detail`.

### `features/fix/`

- Does: fix buttons and their operations: the button row `FixActions` and the operation table `OPS` in `FixCard.tsx`, and `APP_OPS` in `appOps.ts`; `PageReads.tsx` says above the page that agentd is away or what could not be read.
- Entry: library. `features/fix/index.ts` exports `FixCard.tsx` and `PageReads.tsx`. Import `appOps.ts` by path: `features/error/ErrorNotice.tsx` uses it.
- Data: agentd `POST /voice/test`, `POST /model/test`; the error table `protocol/errors/errors.json`; bridge `app.action`; `data/runtimeSnapshot`.
- Tests: unit `fix-card`, `page-reads`.

### `features/help/`

- Does: the “Notices” window. It shows notices, the manual and what to do about errors, over the current page.
- Entry: the shell's `CmdPalette.tsx`, the settings groups `Dailies.tsx` and `Kernel.tsx`, `pages/home/Page.tsx`, `pages/features/Detail.tsx` and `features/message/GuideActions.tsx` open it with `openHelp` from `help/open.ts`. The shell's `Layout.tsx` listens for the `OPEN_HELP` event and mounts the lazily loaded `HelpPanel`. The chat page and the Operator's voice pane open a failure's troubleshooting article with `TroubleLink`.
- Data: agentd `/say` (`ManualTab.tsx`); bridge `logs.errors`, `open.url`; `data/releaseMail`.
- Tests: unit `help-panel`; e2e `help-panel`.

### `features/kernel.ts`

- Does: `kernelBreak` and `kernelFix`, which find the step the kernel stops at and the fix command.
- Entry: library. The settings page uses it in `groups/Kernel.tsx`, `groups/KernelModels.tsx`, `groups/EngineState.tsx` and `useKernelActions.ts`, the chat page in `useChatData.ts`.
- Data: calls neither agentd nor the bridge.
- Tests: unit `settings-model`.

### `features/labelTable.ts`

- Does: `labelTable()` is a module-level label table. It reads each value at lookup time, so the labels follow the display language.
- Entry: helper module. The label tables of `features/approval`, `features/character`, `features/error` and the Operator, Diagnostics, MMD and Settings pages import it.
- Data: none.
- Tests: no unit test imports it directly.

### `features/markdown/`

- Does: the app's only Markdown parser and its drawing. `parse.ts` turns text into data, and `Markdown.tsx` draws it in the look each place gives; `Formula.tsx` draws formulas.
- Formulas: it reads `$$…$$` and `\[…\]` (on a line of their own, may run over lines), `\(…\)` (may run over lines), `$…$` (in one line, no space inside either `$`) and a ` ```math ` block, none of them over a blank line; none inside code, and `\$` is a plain `$`. Amounts (`$5 and $10`), variables (`$HOME/$PATH`), English of two words or more in a row, and a word, Chinese or Japanese with a full-width sentence mark (`，。、；：！？`) after it are no formula, so a lone `$` keeps the text after it waiting no longer than to such a mark; in a reply still being written, an amount and then a word, and a word with `.`, `,` or `/` after it, show at once too. Bold, italic and struck text, a link's words and a table cell hold a formula whole, whatever marks are in it. agentd reads formulas by the same marks in `brain/markers.py`, but takes neither `$$…$$` of only Greek letters or mathematical signs (`$$α+β$$`) nor a `$…$` right before the `_` that ends italic text: `voice/clauses.py` skips them, and `MarkerStream` keeps the brackets in one as written and takes them for no link. One table, `protocol/voice/formula-cases.json`, tests both.
- KaTeX (`katex.ts`) draws them; its code, styles and fonts (only woff2 is bundled) load with the first formula. The CSP refuses `style` attributes, so the few KaTeX writes are set on the nodes instead. A formula that is wrong, longer than 4000 characters or without end shows its source, and the others are drawn; an unknown command shows its name. A formula on its own line, and a part of an inline one that is too wide, scrolls sideways in its own box. While a reply is being written, a formula without its end is left out; if the end never comes, its source shows. A selection copies the LaTeX, and a screen reader reads KaTeX's MathML.
- Entry: library, imported file by file: `features/message` (chat, bubble) and `features/codex/MarkdownView.tsx` (manual, notices, mailbox).
- Data: none.
- Tests: unit `chat-messages-rich`, `markdown-view`, `formula`; `tests/e2e/formula.spec.ts` draws formulas under the app's CSP.

### `features/message/`

- Does: the rich text of a message: `MessageText`, `MessageCode`, `GuideActions`, `LinkConfirm`. The chat page, the task page and the desktop bubble share it.
- Entry: library. `features/message/index.ts` exports only `MessageText` and `messageBlocks`; import `GuideActions`, and `LinkCard` and `MessageImage` from `LinkConfirm`, by path.
- Data: agentd `/say`, `POST /settings/undo` (`GuideActions.tsx`); bridge `clipboard.writeText`, `open.url`.
- Tests: unit `chat-messages-rich`, `help-panel`.

### `features/observe/`

- Does: the actions on what was observed: delete an episode, exclude an app, correct the current activity, reject a task guess, clear context items.
- Entry: library, imported by path. `pages/overview` (`DayTimeline.tsx`, `useBriefs.ts`), `pages/memory` (`NowGuess.tsx`) and `pages/trace` (`steps.ts`) use it.
- Data: agentd `/task-understanding`, `POST /task-understanding/:id/reject`, `/blacklist`, `/context/activity`, `DELETE /context/items/:type`, `DELETE /episodes/:id`; `data/accessReset`, `data/blacklist`, `data/diag`, `data/memory`.
- Tests: unit `observe-actions`.

### `features/task/`

- Does: task composites `NoteBox` and `StopConfirm`.
- Entry: library, imported from `features/task/index.ts`.
- Data: calls neither agentd nor the bridge.
- Tests: none of its own.

### `features/trace/`

- Does: `CodeBlock` and `RawFold`, the three-part raw report: summary, chart or table, folded original text.
- Entry: library, imported from `features/trace/index.ts`.
- Data: bridge `clipboard.writeText`.
- Tests: none of its own.

### `features/usage/`

- Does: the component load bars. It takes two `supervisor.usage` readings and splits CPU, memory and GPU by app part. `ComponentsLoad.tsx` exports the hook `useLoad` and the view `LoadPanel`.
- Entry: library. The settings page uses it in `LoadStrip.tsx` and `groups/Components.tsx`, the diagnostics page in `LoadStrip.tsx`, `Overview.tsx`, `status.ts` and `useProcSamples.ts`.
- Data: bridge `supervisor.usage`.
- Tests: unit `components-load`.

### `guide/`

- Does: page tours. The steps in `tours.ts` point at `data-guide` anchors. `engine.ts` finds the next step, the card position and the key names. `GuideLayer` and `GuideRun` draw the tour. `narrate.ts` reads the tour lines in her voice.
- Entry: `shell/Layout.tsx` mounts `GuideLayer`. `features/help/ManualTab.tsx`, `features/help/HelpPanel.tsx`, `features/message/GuideActions.tsx` and `pages/features/Detail.tsx` also use it.
- Data: bridge `guide.state`, `guide.mark`, `app.runtime`, `settings.read`, `desktop.onState`, `feed.subscribe`; agentd `/capabilities`, `/characters/:id/voice`, `/characters/:id/voice/breeze`, `/characters/:id/binding` and `/voice/preview` (`narrate.ts`); `data/roster`.
- Tests: unit `guide`, `guide-narrate`, `manual`; e2e `guide` opens each step of each tour.

### `i18n.ts`, `i18n/`, `locales/`

- Does: display language switching. The text is in `protocol/i18n/<zh-Hans|en|ja>/<namespace>.json`. `locales/<language>.ts` puts one language in one chunk. `i18n.ts` sets the start language (the URL's `lang=`), gives `intlLocale()`, and follows the shell's changes (the bridge's `onLanguage`). `i18n/unmask.ts` shows redaction markers in the display language.
- Entry: `main.tsx` and `stack.tsx` import `i18n.ts`. On a change, `shell/LanguageRoot.tsx` mounts the page again.
- Data: the setting `ui_language` comes through the shell. It does not call agentd.
- Tests: unit `i18n-language`, `settings-i18n-keys`, `unmask`, `pronoun`; `npm run check`. `npm run i18n:types` writes `protocol/i18n/resources.d.ts` again.

### `mock/`

- Does: demo data for the browser only. Most `mock/*.ts` files export `routes: MockRoute[]`, and `index.ts` collects them with `m.routes ?? []`. The files without `routes` (such as `types.ts`, `respond.ts`, `runtime.ts` and `plugins.ts`) hold helpers or shared data. `mock/fixtures/` holds the fixed `NOW`, `PENDING` and `pick()`.
- Entry: the fake bridge loads it when `window.agenticComplex` is absent. The demo boundary keeps it out of the `vite build --mode app` bundle.
- Data: it is the data. Each route must be in `protocol/ui-bridge/routes.json`.
- Tests: unit `wire-fixtures`; `npm run check:routes`.

### `pages/character/` (Operator)

- Does: the character roster, looks and outfits, Operator Pack import, motions, motion generation, video mocap, voice, persona, settings and the MMD pane. The motion editor (`graph/`) has two views over one set of changes and one undo (`MotionGraph.tsx`): it opens on the occasions (`SceneView.tsx`: the list of occasions, the motions of one, the choice of a motion, the stage); the wiring (`WiringView.tsx`: clip library, canvas, timeline, inspector, check) is built only when it is opened.
- Entry: `main.html#/character`; `order` 15. The MMD pane mounts `MmdPage` from `pages/mmd`.
- Data: agentd `/work`, `/motions/library` (`api.ts`), `/character/runtime` (`PackageImport.tsx`); per character `/characters/:id/binding` (`PersonaPane.tsx`), `/characters/:id/mod-settings` (`modSettingsTable.ts`), `/characters/:id/voice` (`VoicePane.tsx`), `/characters/:id/voice/breeze` and `/characters/:id/voice/references` (`BreezeVoice.tsx`), `/characters/:id/profile` (`Operator.tsx`), `/characters/:id/update` (`UpdateCard.tsx`), `/characters/:id/motion-graph` and `/characters/:id/motion-graph/fits` (`graph/graph.ts`), `/behavior/motion_edits` (`MotionGraph.tsx`); `/components` (`GenerateTry.tsx`, `MocapTry.tsx`); bridge `avatar.*`, `character.*`, `mocap.*`, `files.pickFile`, `settings.save`, `settings.onChange` (`ModSettings.tsx` reads the switches again after a garment is taken off or put back on with the mouse), `services.read`, `supervisor.restart`, `app.action`, `app.runtime`; `data/characterSwitch`, `data/memory`, `data/roster`, `data/runtimeSnapshot`, `data/settings`, `data/speaker`.
- Tests: unit `character-*` (except `character-switch-reread`, which does not import this page), `char-*`, `motion-*`, `her-motions`, `head-strip`, `mocap`, `mod-settings`, `model-import`, `outfit-import`, `package-import`, `update-card`; e2e `character-chain`, `nav`, `small-window`; `e2e:smoke`.

### `pages/chat/` (Chat)

- Does: the conversation list, the message stream, the composer and side replies.
- Entry: `main.html#/chat`; `order` 20. `pluginsAny` is `light_ai`; `ChatGate` in `Gate.tsx` opens it.
- Data: agentd `/state`, `/chat/prewarm`, `/work`, `/conversations`, `/agent/scopes`, `/agent/runs`, `/agent/interactions`, `/trace/turns?turn_id=…` (`useTurnData.ts`, only to tell whether a reply with no words really ended), `/approvals`, `/history` (the search in `ConvList.tsx`), `/feed`, and `/model/settings` through `MODELS_QUERY` in `pages/settings/api.ts`; bridge `feed.subscribe`, `files.pickFile`, `files.release`, `clipboard.writeText`, `character.switchTo`, `desktop.dictate`, `desktop.onState`, `app.onRuntime`; `game-ui/emotes/emotes.json` of the same origin (`data/emotes.ts`); localStorage `ef.chat.seenTurns.<id>` (`useChatData.ts`).
- Tests: unit `chat-*` (except `chat-messages-rich`, which tests `features/message`); e2e `chat`, `guide`; `e2e:smoke`.

### `pages/diag/` (Diagnostics)

- Does: the tabs “Overview” (a device plate for each service and feature), “Remarks & Usage” and “Errors” (by service), and copying the diagnostic info and restarting, for everyone; `?item=` marks one, `?item=usage` opens “Remarks & Usage”, `?turn=` opens that turn's error. Developer mode adds the tabs “Chat Turns” and “Logs” and the internal numbers.
- Covers: `PROCESS_ROW`, `SERVICE_ROW` and `PLUGIN_ROW` in `coverage.ts` name the row of every process, external service and plug-in, and a missing one does not compile; `services.ts` works out each row's state.
- Entry: `main.html#/diag`; `order` 110, `devOnly`. It mounts `TraceView` from `pages/trace`.
- Data: agentd `/diag/state`, `/diag/mood`, `/proactive/stats`, `/trace/turns`, `/trace/turns/:id`, `/capabilities`, `/plugins`, `/motion/settings`, `/mocap/health` (asked only of a service that already runs), `/live/state`, `POST /voice/reset`; bridge `diag.subscribe`, `supervisor.state`, `supervisor.usage`, `supervisor.restart`, `avatar.onStats`, `avatar.details`, `avatar.setVisible`, `permissions.status`, `app.info`, `logs.errors`, `app.onRuntime`, `clipboard.writeText`; `data/runtimeSnapshot`, `data/diag`, `data/roster`, `data/runtime`.
- Tests: unit `diag-*`; e2e `light-text`, `overflow-guard`, `small-window`; `e2e:smoke`.

### `pages/features/` (Features)

- Does: all plug-ins as one tech tree: `graph.ts` works out the places from the window's size, wires show prerequisites, and `works_with` of `plugins.json` shows as dashed links while a feature is pointed at or picked. The details stand beside it, cover the page in a narrow window, and can be opened out. Moved cards are kept in localStorage `ef.features.moved`, Brief / Detailed in `ef.features.text`.
- Entry: `main.html#/features`; `order` 75.
- Data: agentd `POST /plugins`, `POST /plugins/install`, `POST /plugins/install/:token`, `PUT /plugins/:id`, `DELETE /plugins/:id`; `/character/runtime` through `pages/settings` (`SettingsBody`, `useSettings`); the plug-in table reads `/plugins` through `shell/pluginTable.ts`; bridge `desktop.onState`, `logs.sources`, `files.pickFile`, `files.pickFolder`.
- Tests: unit `feature-graph`, `features-detail`, `features-user-plugins`, `power-pages`; e2e `keyboard`; `e2e:smoke`.

### `pages/home/` (Home)

- Does: the game-style watch menu: her status, the first approval, pending counts, big keys to the main pages, action and page keys, the clock strip and the banner.
- Entry: `main.html#/home`; `order` 5.
- Data: the first approval and the pending counts come from `data/overview` (`/agent/snapshot`), and `features/approval/useOverviewActions` decides the approval; the app in front is read every 5 seconds from `/diag/state?block=context` (`data/diag`; neither read nor shown while Screen Awareness is off or she is hidden); what she does and her mood are read once from `/desktop/presence` and then follow the `presence` events of `/feed` (`features/character/useHerNow`, the data and words of the status column, which the character page uses too); bridge `desktop.onState`, `feed.subscribe`, `app.action`, `avatar.setVisible`, `capabilities.avatar`; `data/diag`, `data/guide`, `data/messages`, `data/releaseMail`, `data/roster`, `data/runtime`, `data/runtimeSnapshot`, `data/settings`.
- Tests: unit `home`, `home-list`, `home-onboarding-fixes`, `fx-idle`; e2e `home`, `today`, `inbox`; `e2e:smoke`.

### `pages/inbox/` (Mailbox)

- Does: the game-style mailbox, in two tabs. “Messages” holds agentd's last 20 notifications and the letters she wrote to the user (they do not count toward the 20); “Updates” has one mail per app version, whose text comes from the GitHub release notes: `notes.ts` takes the part for the display language at the `<!-- lang:… -->` marks.
- Entry: `main.html#/inbox`; `order` 78, no hotkey.
- Data: agentd `/desktop/inbox`, `/desktop/inbox/read` and `feed.subscribe` through `data/messages.ts`, which the home page's envelope and the Agentic Complex Menu use too; agentd `/release-mail`, `/release-mail/sync`, `/release-mail/read` through `useReleaseMail` in `data/releaseMail.ts`, which takes the running version from bridge `app.info`; bridge `app.action`, `clipboard.writeText`, `open.url`.
- Tests: unit `inbox-page`, `inbox-notes`, `home`, `release-mail-data`; e2e `inbox`; `e2e:smoke`.

### `pages/memory/` (Memory)

- Does: the tabs “Profile”, “Projects” and “Recap”. Unless one is asked for, it opens the first whose plug-in is on: `light_ai`, `daily_brief`, `screen_awareness`.
- Entry: `main.html#/memory`; `order` 30. `pluginsAny` is `light_ai`, `daily_brief`, `screen_awareness`.
- Data: agentd `/memory`, `/memory/projects`, `/memory/sessions`, `/memory/paused`, `/memory/export`, `/memory/runs`, `/memory/facts`, `/episodes`, `/observation/sources`; bridge `feed.subscribe`, `files.saveAgentdExport`, `settings.onChange`; `data/accessReset`, `data/episodes`, `data/memory`, `data/roster`.
- Tests: unit `memory-page`, `power-shell-pages`, `home-list`; e2e `light-text`, `guide`; `e2e:smoke`.

### `pages/mmd/`

- Does: the dance page of the Operator page, a player: the stage preview at the left (`Page.tsx`), the list beside it (`Shelf.tsx`: the library, favorites, the user's lists and the queue) and the player along the foot (`Deck.tsx`).
- Ground: `Backdrop.tsx` draws the band of light and the rings. It goes into the `ground` that `pages/character/Page.tsx` gives, under the preview layer; `dark` of `PageHeaderSlot` turns the top bar dark with it. `Wave.tsx` draws the bars on the progress bar by `MmdDetail.lanes.loudness`; around the playhead they move with the music. `useTimeView.ts` holds which part of the dance the bar shows; while it is zoomed, `Lanes.tsx` draws the times, the lips and the rest of the face over the bars.
- Playing: the desktop plays the queue (`dances.play`) and the page follows the dance it is at. While it does not play, the previous and next keys and what follows a dance that ends go through the queue in the preview, or through the library while the queue is empty.
- Look and camera: above the list the page switches to 画面 (`LookPanel.tsx`, with the rows of the settings page's `SettingRows`) or 镜头 (`CameraPanel.tsx`), each mounted only while open. `StageKeys.tsx` is the row of view keys under the stage; `stageView.ts` tells which framing and side it shows, and the view to keep.
- Entry: no `route.ts`. `pages/character/Page.tsx` mounts `MmdPage`; the URL is `main.html#/character?pane=mmd`.
- Data: bridge `mmd.list`, `mmd.detail`, `mmd.dropScan`, `mmd.scan`, `mmd.importScan`, `mmd.stopImport`, `mmd.pickMedia`, `mmd.pickStage`, `mmd.setMedia`, `mmd.rename`, `mmd.remove`, `mmd.restore`, `mmd.onBake`, `mmd.pickScanFile`, `mmd.pickScanStage`, `dances.*`, `avatar.controlAction`, `avatar.onActionProgress`, `avatar.preview.*`; `data/roster`, `data/settings`.
- Tests: unit `mmd-page`, `mmd-import`, `action-transport`; e2e that open it with `character?pane=mmd`: `light-text`, `overflow-guard`, `small-window`, `keyboard`.

### `pages/onboarding/` (First-Time Setup)

- Does: the page that the First-Time Setup window opens. Each row saves the same value as the Settings page.
- Entry: the First-Time Setup window opens `main.html#/onboarding`; `order` 90, `nav: false`.
- Data: agentd `/character/runtime`, `/character/local-kernels` (`useGuideSettings.ts`); through `pages/settings/api.ts` it reads `/model/settings`, saves with `PUT /character/runtime` and sends `POST /model/test`, and it uses `useSettingsModel` of the Settings page; bridge `onboarding.*`, `settings.read`, `settings.save`, `permissions.*`, `services.read`, `services.save`, `app.action`, `app.onRuntime`, `desktop.onState`; `data/diag`.
- Tests: unit `onboarding-page`, `home-onboarding-fixes`; e2e `onboarding`; `e2e:smoke`.

### `pages/overview/` (Daily Report)

- Does: a stats page like Screen Time, for one day, 7 days or 30 days. The URL holds `range=` and `date=`. The page shows the daily report and the episode timeline.
- Entry: `main.html#/overview`; `order` 10. No plug-in owns it; `daily_brief` only owns the daily report's panel, which holds the key that turns it on while it is off.
- Data: agentd `/brief/day`, `/brief/range`, `/memory/sessions`, `/attention/summary`, `/observation/briefs`, `DELETE /observation/briefs/:id` (`useBriefs.ts`), `GET /episodes/:id/evidence`; bridge `feed.subscribe`; `data/diag`, `data/episodes`, `data/memory`, `data/overview`, `data/settings`.
- Tests: unit `overview-page`, `overview-wiring`, `briefs`, `episode-sheet`, `today`; e2e `overview`, `today`, `command-palette`, `nav`, `shell-appearance`; `e2e:smoke`.

### `pages/settings/` (Settings)

- Does: grouped settings rows; each group is one file in `groups/` (such as `General`, `Model`, `Kernel`, `Speak`, `Services`, `Keys`, `Components`, `Data`, `About`). The page has search, a foot bar and a game-style arrow-key cursor; each row is saved as it changes.
- Entry: `main.html#/settings`; `order` 80.
- Data: most agentd requests go through `pages/settings/api.ts`, such as `/character/runtime`, `/live/*`, `/model/settings`, `/model/catalog`, `/motion/settings`, `/mocap/settings`, `/dailies`, `/dailies/run` (`groups/Dailies.tsx`; while a game runs it reads only `/dailies/run`, every 2 seconds, and `/dailies` again when one ends); `groups/Components.tsx`, `groups/BreezeModels.tsx` (a download's progress follows the `voice_download` events of `/feed`), `groups/WebAccess.tsx`, `groups/SpeakService.tsx`, `groups/General.tsx`, `firstUse.tsx` and `model.ts` send the rest themselves; the load readings come through `features/usage` (bridge `supervisor.usage`); bridge `settings.*`, `services.*`, `components.*`, `permissions.*`, `app.*`, `avatar.*`, `guide.*`, `open.*`, `diag.subscribe`, `feed.subscribe`, `clipboard.writeText`, `supervisor.restart`, `files.pickFile`, `files.pickFolder`, `desktop.action`, `desktop.onState`, `capabilities.*`; localStorage `ef.settings.voiceRunMode` (`groups/Services.tsx`); `data/accessReset`, `data/blacklist`, `data/diag`, `data/runtime`, `data/runtimeSnapshot`, `data/settings`.
- Tests: unit `settings-*` (except `settings-controls`, which tests `ui/`), `char-settings-*`, `speak-when`, `kernel-background`, `live-screen`, `dailies`, `model-hooks`; e2e `settings`; `e2e:smoke`.

### `pages/tasks/` (Tasks)

- Does: the tabs “In Progress”, “Sessions”, “Scheduled” and “History”. The list is on the left, the detail on the right, and the actions in the bottom bar. The URL holds `tab=` and `sel=`. “Sessions” (`tab=sessions`), there only while `coding_sessions` is on, lists the Claude Code and Codex sessions the user started (`codingSessions.ts`, `SessionDetail.tsx`); when a session leaves the list, its content leaves the cache too.
- Entry: `main.html#/tasks`; `order` 40. `pluginsAny` is `light_ai`, `coding_sessions`; `TasksGate` in `Gate.tsx` opens it.
- Data: agentd `/sessions`, `/sessions/:id/lines`, `/coding-sessions`, `/coding-sessions/:id` (`?before=` reads the part before), `/desktop/sessions/seen`, `/agent/artifacts/revert`, `/work`, `/timed`, `/agent/scopes`, `/feed`; per task it reads `/work/:id/steps` (`useTasksData.ts`); the actions send `/work/:id/send|stop|opened`, `/agent/interactions/:id/dismiss` (`actions.ts`); bridge `feed.subscribe`, `app.action`, `clipboard.writeText`, `open.artifact`, `open.jumpToSession`, `open.revealInFinder`; `data/accessReset`, `data/conversations`, `data/keptError`, `data/runTools`, `data/tasksBase`.
- Tests: unit `tasks-drafts`, `tasks-load`, `tasks-model`, `tasks-wiring`, `task-detail`, `schedules`, `plugin-off`; e2e `task-detail`, `coding-task-done`; `e2e:smoke`.

### `pages/trace/`

- Does: the Diagnostics tabs “Chat Turns” and “Logs”.
- Entry: no `route.ts`. `pages/diag/Page.tsx` mounts `TraceView`.
- Data: agentd `/trace/turns`, `/trace/turns/:id?with_text=1`, `/agent/runs/:id/items` (`trace/data.ts`); a turn under way is read again on what `useDiagStream` from `pages/diag` and the `agent_item` events of `/feed` tell; bridge `feed.subscribe`, `logs.sources`, `logs.read`, `app.info`, `app.action`, `clipboard.writeText`; `data/conversations`.
- Tests: unit `log-poll`, `log-report`, `trace-page`; e2e that open it with `diag?tab=turns|logs`: `light-text`, `overflow-guard`.

### `shell/`

- Does: the main-window frame: layout, command bar, bottom bar, ⌘K palette, hash router (TanStack Router), page registry, navigation and page titles, the demo flags `useDemo`, toasts, hotkeys, plug-in gating, developer mode, system theme, `LanguageRoot`, `ErrorPage` and `ComputerUseBanner`.
- Entry: `main.html` loads `main.tsx`, which calls `createAppRouter()` from `shell/router.ts`. `shell/registry.ts` collects `pages/*/route.ts` with `import.meta.glob`.
- Data: agentd `/work`, `/sessions`, `/memory`, `/conversations` (⌘K search), `/observation/quiet`, `/character/runtime`, `/capabilities`, `/say`, `/work/:id/stop`, `POST /plugins/:id/actions/:action` (⌘K actions), `/capabilities` (`Layout.tsx`, which gives the result to `plugins.ts`; when Do Not Disturb changes, it has `/diag/state` and the pages' observation records read again), `/plugins` (`pluginTable.ts`); bridge `window.onRoute`, `desktop.onState`, `desktop.action`, `desktop.dictate`, `app.look`, `app.lookTarget`, `app.openQuickInput`, `app.onRuntime`, `app.errorReports`, `app.errorReportsTold`, `character.importState`, `computerUse.*`, `avatar.stopSpeech`, `clipboard.writeText`; the setting `dev_mode` (`shell/devMode.ts`); for the URL flags see "URL state".
- Tests: unit `shell-chrome`, `shell-live-state`, `command-palette-shell`, `layout`, `error-page`, `native-route`, `computer-use-banner`; e2e `nav`, `command-palette`, `shell-appearance`.

### `surfaces/desktop/`: the panels

Native loads each desktop panel by its hash: `stack.html#/<name>`. The `ROOTS` table in `stack.tsx` loads only that panel's `<Name>Root.tsx`, lazily.

#### `annotate`

- Does: her marks over the windows of other apps: box, ring, arrow, label, pointer, line, arc, path, ink, highlight, hand, note, sketch and the countdown ring before she acts (the kinds are listed in `protocol/ui-bridge/annotations.mts`). Only the close button takes a click; the marks of a step she carries out have none and take no click. A click of hers in a desktop collaboration shows as a ring and a drag as an arrow from its start to its end; her look and her unit go to the start, and to the end once the drag is done; the arrow, the start and the end are places on the screen, which stay when the drag moves or resizes the window; the mouse pointer presses at the start of the drag and goes on to its end. A target outside the front window (the Dock, a menu, a popup, the desktop, another window) is a place on the screen too: she looks there and her unit goes there, but she does not walk for it; on another display she only looks. When steps follow each other faster than a mark draws, it appears whole. A mark on a window is not drawn while a window in front covers half of its place, for a caption the place of its text, and comes back when the place is free. A scroll in the window, hers or the user's, takes the marks on its content down. The marks of her steps do neither. agentd gives the style with the `annotations` event: the character's ink (`ink`, one stroke under the control for each of her steps), a mouse pointer (`cursor`, setting `act_marks`, `MarkCursor.tsx`) or plain lines.
- Entry: `stack.html#/annotate`, `AnnotateRoot.tsx`.
- Data: bridge `annotate.onState`, `annotate.dismiss`, `desktop.notice`; the brush is in `inkBrush.ts`.
- Tests: unit `annotate`, `annotate-steps`, `ink-brush`.

#### `bubble`

- Does: the bubble beside her head: the approval paper card, her line or thought, and the notice strip (reminder, failure, result, usage, voice hint). It shows one thing at a time, by rank. One component, `bubble/Talk.tsx`, draws what she says: a short line is the small bubble, and a passage, a second line or a reply opens the same element out into the chat panel; the talk's record is `bubble/useTalkLog.ts`, and the panel's parts are `ui/game/CommFloat`. Quick Input opens in the same place.
- Entry: `stack.html#/bubble`, `BubbleRoot.tsx`; subdirectory `bubble/`.
- Data: agentd `/desktop/inbox/unread`, `/feed`, `/turn/cancel`, `/feedback`, `/say`, `/chat/prewarm`, `/agent/scopes`, `/character/runtime`, `POST /timed/:id/seen` (when a reminder card shows), `POST /approvals/:id/decision` and `POST /agent/interactions/:id/answer` (`bubble/useStackActions.ts`); native pushes `/desktop/presence` through bridge `desktop.onPresence` (`hooks/usePresence`); bridge `desktop.onCommand`, `desktop.say`, `desktop.action`, `desktop.drop` (files let go on the chat panel, which the shell takes as a drop on her), `feed.subscribe`, `files.pickFolder`, `stack.collapse`, `stack.decide`, `window.onPointer`, `window.takeKey`, `window.releaseKey`, `window.openMain`, `avatar.stopSpeech`, `character.list`; `data/reminders`, `data/runtime`.
- Tests: unit `bubble`, `quick-input-voice`, `selection-actions`; e2e `bubble`, `command-ring`, `shell-appearance`, `desktop-panels`.

#### `camera`

- Does: Adjust Full Body / Adjust Upper Body. Drag, scroll or pinch over her; the panel has a view cube, presets, the “Horizontal”, “Vertical” and “Camera Zoom” sliders, then “Operator Size” and “Ground Height” with their own “Reset to Default” (upper body has its own rows), and “Cancel” and “Finish”. “Cancel” undoes every change since it opened.
- Entry: `stack.html#/camera`, `CameraRoot.tsx`.
- Data: bridge `camera.*`, `camera.onState`; the layout is in `resizeLayout.ts`. It does not call agentd.
- Tests: unit `camera-overlay`.

#### `cards`

- Does: cards with the character. A HUD over the table, one for blackjack (`TwentyOneTable`: hand fan, seats, settlement, shop and relic reports) and one for Dou Dizhu (`LandlordTable`). Its parts are in `surfaces/desktop/cards/` and `GameCard.tsx`. While a choice, a player's details, the tutorial or the question before leaving is open, the layer under it carries the blur (`data-veil`), not a `backdrop-filter` of the dialog, and that layer's cards stop flowing (`CardsStill` in `cards/cardLayers.ts`).
- Entry: `stack.html#/cards`, `CardsRoot.tsx`.
- Data: agentd `/play/table` (opens the table), `/play/landlord/start`, `/play/landlord/act`, `/play/blackjack` (reads the game in progress, of either kind), `/play/blackjack/start`, `/play/blackjack/act`, `/play/blackjack/leave`, `/play/blackjack/shop` (`cards/api.ts`); the step announcements come on `/feed`; bridge `cards.onSeat`, `feed.subscribe`, `settings.read`, `settings.onChange` (`cards/sound.ts`), `character.list` (her name, head and portrait); `data/runtimeSnapshot`, `data/speaker`.
- Tests: unit `cards-overlay`, `card-sound`; e2e `cards-rainbow`.

#### `chip`

- Does: the status column beside her. On top is her face, which tells her mood and that she thinks, is busy or is asleep; its tooltip tells what she does, Do Not Disturb, mute, focus, background tasks, the name and step of the task at hand, and GPU load, and it opens Tasks when there is one. Below it is what goes on, at most three marks in the order of `going` in `columnOf` (`tags/presence.ts`), the rest counted as "+N" beside the last, a coding agent's mark opening its session and the focus stopwatch adding 5 minutes (`extendFocus` in `bridge/agentd.ts`); then the icons that wait for the user, the marks for recording, collaboration and Watch Together, which always show, and the eye while she looks at the screen: one eye, whether she read it once, a tool of hers looks, a picture is being read or she looks by herself, and also without the pointer on her. What goes on comes from agentd's `role` (her run, the kind of its tool from `tool_kind`, background tasks; of what her body does only a look at the screen has a mark, as the user sees her sit, walk, drink tea or play cards), `agents` (coding agents at work), `tasks` (features without a run), `focus` and `dailies` (how far each game's daily tasks are), and from the shell's `playback` and `downloads`. For a new tool or feature, give it a kind in `desktop_presence.py` and a shape and words in `presence.ts`; `desktop-presence.json` lists the kinds, and the page does not compile without one of them. When agentd is not connected, it shows a plug; a click on the plug opens Diagnostics (not while agentd is recovering).
- Entry: `stack.html#/chip`, `ChipRoot.tsx`.
- Data: agentd `POST /focus/extend`; bridge `window.onPointer`, `window.setContentSize`, `window.openMain`, `open.jumpToSession`, `desktop.action`, `desktop.notice`, `desktop.onState` (`useDesktopState`); `watchStack` (`bridge/stackWatch.ts`) reads agentd `/stack` and bridge `stack.onCards` and `feed.subscribe`, and gives the recording mark and the eye for a screen read; `useComm` and `usePlans` also use `feed.subscribe`; the shared hook `usePresence` takes bridge `desktop.onPresence`; the plug-in switches come from `usePlugins` in `shell/plugins`.
- Tests: unit `status-chip`, `mood-plan`; e2e `desktop-panels`.

#### `cmd`

- Does: her Quick Wheel. Native commands open and close it. Subdirectories are `cmd/ring` (`RingSlot`, `QuietCustom`) and `cmd/input` (`QuickInput`, attachments, selection), plus `cmd/actions.ts`. The Agentic Complex Menu is a different panel.
- Entry: `stack.html#/cmd`, `CmdRoot.tsx`.
- Data: agentd `/character/runtime`, `POST /plugins/:id/actions/:action` (`cmd/input/QuickInput.tsx`, which sends typed text through bridge `desktop.say`), `PUT /observation/quiet` and `POST /watch/stop` (`cmd/ring/run.ts`); native pushes `/desktop/presence` through bridge `desktop.onPresence` (`hooks/usePresence`, called in `CmdRoot.tsx` and `cmd/input/QuickInput.tsx`); bridge `desktop.onCommand`, `desktop.action`, `desktop.say`, `desktop.dictate`, `desktop.notice`, `avatar.actions`, `avatar.playAction`, `mmd.list`, `dances.get`, `dances.play`, `window.close`, `window.onVisibility`, `window.openMain`.
- Tests: unit `command-ring`, `quick-input-*`, `watch-together`, `window-attachment`; e2e `command-ring`.

#### `console`

- Does: the Agentic Complex Menu under the menu bar item, in its own panel. Native commands open and close it. Its body is in `cmd/console` (`ConsoleSlot`, `Tiles`, `Parts`, `model`); its recent messages come from `data/messages.ts`.
- Entry: `stack.html#/console`, `ConsoleRoot.tsx`.
- Data: agentd `/desktop/inbox/read`, `/desktop/inbox`, `/stack`, `/sessions` (the name of a session that waits in its own app); native pushes `/desktop/presence` through bridge `desktop.onPresence` (`hooks/usePresence`); bridge `feed.subscribe`, `character.list`, `desktop.action`, `open.jumpToSession`, `window.close`, `window.onVisibility`, `window.openMain`; `data/runtimeSnapshot`.
- Tests: unit `console-nav`.

#### `dock`

- Does: the hover buttons beside her chest: “Chat”, “Talk” (hold or tap to record) and “Show Screen”. While live collaboration is on, the third button becomes “Collaboration Bar” (`desktop.action('collaborate', 'focus')`). When `dock.side` is `split`, the buttons form two columns, one on each side of her. They stay away while she dances. The buttons never cover what the user can click in the bubble: the bubble first goes up over them; where that is not enough, they all go to her other side; without room there they do not open (`clearBubble` in `common/desktop-layout.ts`).
- Entry: `stack.html#/dock`, `DockRoot.tsx`.
- Data: bridge `desktop.action`, `desktop.notice`, `window.openMain`; hooks `useDesktopState`, `usePresence`, `useRegions`. The file does not call agentd directly.
- Tests: unit `dock`; e2e `desktop-panels`.

#### `downloads`

- Does: the downloads window at the bottom right of the screen: the progress, speed, “Cancel” and result of the app's update, the components and the speech models. The shell's `common/downloads.ts` decides what is listed; the window stays away while an app is full screen or the first-run setup is open.
- Entry: `stack.html#/downloads`, `DownloadsRoot.tsx`.
- Data: bridge `downloads.*`, `app.action('install_update')`, `window.openMain`; hook `useRegions`. The file does not call agentd directly.
- Tests: unit `downloads-root`; shell `downloads`.

#### `collab`

- Does: the collaboration bar: the input, the microphone, the card that waits for the user and her answer. All state is in the shell's `stream/bar.ts`; the page draws the whole state it gets and reports its height and the areas that take clicks. While she acts it is a small pill that says which stage she is at; once a stage has lasted 5 s (`WAIT_MS`), it says what she waits for and for how many seconds, which the page counts from `since`. The countdown, the hint for a second Esc and a refusal keep the line to themselves. The line has the width of the longest wait from the start, so the pill does not change its width with the stage. When she stopped for want of a permission or of Computer Control, “Open Settings” stands beside the sentence, unless this computer has no settings page for it (`hasSettingsFor`). A screen reader hears of a new stage at most once in 2 s and of no seconds. The window is clear and lets clicks through wherever the pointer is not on the card; when a control she acts on is under the card, `stream/panel.ts` lets clicks through at once, moves the window aside, and moves it back when the action is over.
- Entry: `stack.html#/collab`, `CollabBar.tsx`. It opens in a session of its own, with the language in its address.
- Data: `window.collaboration` alone (`protocol/ui-bridge/collaboration.mts`): `onView` gets the state, `act` tells what the user did. There is no `window.agenticComplex` and no call to agentd.
- Tests: `app/electron/test/collaboration-panel.test.ts` (the real page in a hidden window), `collaboration-bar.test.ts` (the rules); unit `collab-bar` (stages, seconds, “Open Settings”).

#### `grant`

- Does: drag into System Settings. A card below the System Settings window holds the app icon; the user drags the icon into the privacy list.
- Entry: `stack.html#/grant`, `GrantRoot.tsx`.
- Data: bridge `grant.onState`, `grant.drag`, `grant.close`.
- Tests: no direct unit test; the shell side is in `app/electron/test/grant-guide.test.ts`.

#### `mood`

- Does: the mood bubble, one face over her head for a few seconds. It takes no pointer.
- Entry: `stack.html#/mood`, `MoodRoot.tsx`.
- Data: bridge `feed.subscribe` (`mood` events), `window.setContentSize`, `desktop.onState`, `hooks/useAnchor`; the frames are in `design/moodFrames.generated`.
- Tests: unit `mood-bubble`.

#### `dance`

- Does: the player's strip at the foot of the screen while she dances on the desktop, its play lists (`DancePanel.tsx`) and the lyrics.
- Entry: `stack.html#/dance`, `DanceRoot.tsx`.
- Data: bridge `dance.*`, `dances.*`, `mmd.*`, `avatar.onActionProgress`, `avatar.controlAction`, `avatar.stopAction`, `window.setContentSize`, `window.takeKey`. It does not call agentd.
- Tests: unit `dance-bar`, `dance-shelf`.

#### `photo`

- Does: photo. One dark panel beside her: the pose (automatic and those she can take now), the filter, the size (1, 1.5 or 2 times), the folder, the shutter, the last result (saved and its pixels, with copy and show in the file manager; or why it failed) and “Close”. When it closes, the shell puts her pose and filter back.
- Entry: `stack.html#/photo`, `PhotoRoot.tsx`.
- Data: bridge `photo.onState`, `photo.pose`, `photo.filter`, `photo.folder`, `photo.capture`, `photo.copy`, `photo.reveal`, `photo.close`. It does not call agentd.
- Tests: unit `photo-overlay`.

#### `water`

- Does: Jet Drone. The whole page aims: the drone follows the pointer and sprays while the left button is down, and the top holds nothing but a close button. The shell tells by her outline whether the water reaches her, and its answer to each place the page reports counts only for the water that came down there; it also adds up how long she is sprayed, and the renderer wets her and has her dodge.
- Entry: `stack.html#/water`, `WaterRoot.tsx`; directory `water/` (`scene.ts` moves the water and the drone, `hover.ts` says where the drone hovers, `drone.ts` draws the model, `effects.ts` the water, `sound.ts` plays the sounds).
- Data: bridge `water.onState`, `water.spray`, `water.close`, `settings.read`. It does not call agentd.
- Tests: unit `water-root`, `water-scene`, `water-sound`, `water-hover`; the shell's `water-overlay.test.ts`.

#### `title`

- Does: during a character switch, it shows the new character's name as the game's big area title. It takes no pointer and calls nothing.
- Entry: `stack.html#/title?name=…&en=…`, `TitleRoot.tsx`.
- Data: the URL query only; no bridge.
- Tests: unit `title-entry`.

#### `visitor`

- Does: the small dragon that visits. It hops in from the side of the screen, stays for 14 seconds and hops off again, at once when it is pressed.
- Entry: `stack.html#/visitor`, `VisitorRoot.tsx`.
- Data: bridge `visitor.onState`, `visitor.gone`; hook `useRegions`. It does not call agentd.
- Tests: no direct unit test; the shell side is in `app/electron/test/visitor.test.ts`.

#### Shared code

- Does: code that the desktop panels share: `hooks/` (such as `useAnchor`, `useDesktopState`, `usePresence`, `useRegions`, `useContentSize`), `tags/`, `comm/` (`commReducer`, `useComm` and `Subtitle` of what she says), `DeskPanel`, `StackErrorBoundary` (`stack.tsx` wraps each panel in it), `gl.ts`, `inkBrush.ts`, `resizeLayout.ts`, `reason.ts`.
- Entry: none; each `*Root.tsx` imports it.
- Data: it does not call agentd directly. `hooks/usePresence.ts` takes the `/desktop/presence` that native forwards (bridge `desktop.onPresence`), and `tags/usePlans.ts` and `comm/useComm.ts` take `/feed` (bridge `feed.subscribe`); bridge `window.onAnchor`, `window.setInteractiveRegions`, `window.setContentSize`, `window.openMain`, `desktop.onState`, `desktop.onPresence`, `desktop.onCommand`, `feed.subscribe`; `data/runtimeSnapshot`.
- Tests: unit `use-regions`, `ink-brush`; e2e `desktop-panels` checks the interactive regions and the content size.

### `ui/`

- Does: base components (`ui/index.ts`, such as `Btn`, `Dialog`, `Field`, `Menu`, `Select`, `Table`, `Tabs`, `Toast`). `ui/game` holds game-style parts; `ui/canvas` holds the canvas, nodes, wires, legend, minimap and zoom bar; `ui/fx` holds motion. It also has the hooks `useRegion`, `useCountdown` and the fold block `Fold`. A part only one page uses lives in that page's folder.
- Entry: library, imported from `ui/index.ts`, `ui/game/index.ts`, `ui/canvas/index.ts` and `ui/fx/index.ts`.
- Data: calls neither agentd nor the bridge. `Fold` keeps its open state in sessionStorage `ef.fold:<page><id>`.
- Tests: unit `ui-controls`, `ui-overlays`, `region`, `orbit-pad`, `canvas-interaction`, `game-kit`, `shared-frame`, `settings-controls`; e2e `light-text`; `npm run check`.

## Adding a page

`src/shell/registry.ts` collects `src/pages/*/route.ts` with `import.meta.glob`. A new page takes two places: a row in `PAGES` in `protocol/ui-bridge/pages.mts` (its order, hotkey, plug-ins, developer mode and so on; the fields are in `Page`, and both the web and the Electron menu read it), and a directory that exports `route = pageRoute(id, component)` (`src/shell/types.ts`), with `id` equal to the directory name. Its name goes into `common:nav` in the three languages.

## Mock

The fake bridge's `agentd.request(method, path)` dispatches by method and path pattern (`:name` segments allowed) to handlers. The source is `src/mock/*.ts`; a later registration of the same pattern overrides an earlier one.

To add a mock, create `src/mock/<page id>.ts` and export `routes: MockRoute[]`. `src/mock/index.ts` collects it with no change.

```ts
import type { MockRoute } from './types';
export const routes: MockRoute[] = [
  { method: 'GET', path: '/agent/runs/:id', handler: ({ params, query }) => ({ status: 200, body: { id: params.id } }) },
];
```

Shared mock data (`src/mock/fixtures/`):

- "Now" is fixed at 2026-10-29 14:32:10 local time (`NOW`). Times are local milliseconds, written with `at(h, m, s)`.
- Each fact is written once and derived elsewhere: approvals and questions are `WIRE_APPROVALS` and `WIRE_INTERACTIONS` in `wire/work.ts`; the overview and task endpoints return them as they are, and the `PENDING` that the desktop card stack uses derives from them.
- Pick single records with `pick(LIST, id)`, which throws when nothing matches.

## Bridge

- `getBridge()`: the native bridge when the shell injected `window.agenticComplex`, else the fake bridge.
- Native features come only through the bridge. Degrade by the capability bits in `bridge.capabilities` (such as `filesOrFolderPicker` and `computerUse`), never by platform name; write no AppKit, macOS paths or WebKit-only APIs.

## Demo boundary

Demo code is `src/mock/**`, `src/bridge/fake/**` and every file named `demo*` or `*Demo*` (except `src/shell/demo.ts`). The bundle from `vite build --mode app` may hold none of it: the `no-sample-data` plugin in `vite.config.ts` fails the build at the first one and prints its path. Page clocks use `appNow()` from `src/bridge/clock.ts`; the fake bridge pins it to the fixtures' `NOW` when it loads.

## Font licences

The UI bundles one font for its text (formulas use KaTeX's own, see `features/markdown/`): HarmonyOS Sans SC (a variable font, wght 40–900), its file unmodified in `src/assets/fonts/harmonyos-sans/` and loaded by the `@font-face` in `src/design/base.css`; the `--ef-font-*` in `src/design/tokens.css` name it first, then fall back to PingFang SC and the system fonts. `--ef-font-mono` (code, commands, diffs, logs, paths and ids) names the system's monospace first (Menlo, Consolas) and draws Chinese in HarmonyOS Sans SC. A Japanese UI is the exception: `base.css` puts the system's Japanese faces (Hiragino Sans, Yu Gothic UI, Meiryo, together named `EF Japanese`) first for kana, kanji and full-width marks. It is under the HarmonyOS Sans Fonts License Agreement, whose text is `public/licenses/HarmonyOS-Sans-LICENSE.txt` and ships with the build output. The font ships with the build and never loads from an online font service.

## Route contract

`npm --prefix web run check:routes` checks every method and path the web sends to agentd (`agentd.request` and the functions that hand a path on to it in `src/`, and the mock routes): the bridge takes the path, it is in `protocol/ui-bridge/routes.json`, and every surface that reaches the call is in its `surfaces`. A path that cannot be read and a call that no surface reaches are problems too. Any problem exits 1.
