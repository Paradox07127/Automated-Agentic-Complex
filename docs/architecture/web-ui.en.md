# Web UI

[简体中文](web-ui.md) · [Documentation index](../README.en.md)

## Overview

`web/` is the React + TypeScript UI that runs in the windows of the [Electron shell](shell.en.md). It has two entry points: the control panel `main.html` and the desktop panels `stack.html`. In the app, pages call the shell and agentd through the native bridge `window.agenticComplex` that the shell injects; opened in a browser, pages use the fake bridge and the data in `src/mock/`. The build output goes into the web-ui component. Build and test commands are in [development and releases](../development.en.md#web).

## Build constraints

- The release build uses the `node` on PATH (major version 24 or later). It always runs `npm ci --ignore-scripts --prefer-offline` first (reinstalling `node_modules` from `package-lock.json`), then `vite build --mode app`, which writes `main.html`, `stack.html` and `assets/` (the page list is `release.py`'s `WEB_PAGES`, which the gate's web-build suite checks too) flat into the web-ui component's `payload/ui/`.
- The output must hold no `data:font`: the app's CSP allows fonts only from `agentic-complex-ui:`, so `vite.config.ts` sets `assetsInlineLimit: 0` and `tools/release/release.py` checks after the build.

## URL state

The main window uses hash routes: `main.html#/<page id>?state=loading|empty|error&still=1&demo=<name>&theme=light|dark`.

- `useDemo()` (`src/shell/demo.ts`) reads these four parameters; each page uses it to switch demo states.
- `still=1`: the page layout (`src/shell/Layout.tsx`) adds the `still` class to `<html>` to freeze animation; the fake bridge's feed sends no events.
- The theme follows the system by default: `src/shell/useSystemTheme.ts` reads `prefers-color-scheme` (the app theme in Settings changes it through Electron's `nativeTheme`), and both the main window and the desktop panels write `<html data-theme>`. `theme=light|dark` is for screenshots and debugging only and wins over the system.
- `demo=palette` opens ⌘K Search.
- Each page lists the names and URL parameters of its preview states in `src/pages/<id>/demos.ts`.

## Interface rules

- The theme follows the system's light or dark setting; there is no default dark theme. Each theme has only four surface levels `canvas / base / raised / overlay`, each with one `-fg`.
- Type sizes come only from role tokens (`font: var(--ef-t-…)`): H1 18/26/600 (page header, one per page), H2 15/22/600, H3 13/20/600 followed by [n], body 14/22, row title 14/20/500, table 13/20 (numbers tnum, right aligned), meta 12/18 text-2, numbers and keycaps 11/14 (digits or Latin letters only), monospace 12/18, and large numbers in the number font (`--ef-font-num`, at most two per page). Chinese text is never under 12px and no text is under 11px; text-3 is for disabled and placeholder text only.
- English labels use Title Case; only module root titles (such as `// SETTINGS`) are all caps; Chinese letter spacing is 0.
- Spacing uses only 4 / 8 / 12 / 16 / 24 / 32 / 48: page margin 24, between sections 32, inside a section 16, within a row 12, between controls 8; 2, 6, 20, 40 and 64 are only for strokes and chart internals.
- Panels have square corners and a 1px `line-subtle` stroke, and do not nest. Shadows are only for overlays (dialogs, menus, tooltips, dropdowns, desktop panels); in-page elements use strokes.
- `#FFF100` (`--ef-accent`) is only for primary buttons, the selected tab and the focus ring; each view has at most one yellow primary button. Buttons are pill shaped; other panels have square corners.
- Art: decorative images are written only under `:global(html[data-art])` and reference `url('/art/common/<key>.png')`. `src/ui/CharacterArt.tsx` adds `data-art` to `<html>` when the app carries an art directory; a build without art (the public one included) shows CSS stand-ins. Single-colour images that need tinting use `mask` with a colour token.
- Game sprites: white templates sit under `game-ui/kit/` of the page's origin. `src/ui/kit/sprites.ts` loads `game-ui/kit/mission_icon.png` only inside the app and, when it loads, sets `data-kit` on `<html>`. Only `src/ui/**` may name `html[data-kit]` and `/game-ui/kit/`; pages reach the sprites only through ui pieces, and without sprites a piece keeps its own CSS drawing.

## Copy

- Explanatory text is at most one line per block and at most 30 characters, and only says what changes the user's decision; explanations of interface behaviour go into an InfoTip (ⓘ).
- Never on screen: issue numbers, 未核实 (unverified), 需新增 (to be added), 需要后端 (needs backend), internal field names, bilingual labels. Missing data shows 「—」 with the tooltip 后台暂不提供 (not provided by the backend yet).
- An empty state is one line of reason plus one action; an empty chart draws no axes. A fact appears only once in a view.
- Raw reports have three parts (`features/trace/RawFold`): a summary of at most three lines, then a chart or table, then the folded original (CodeBlock, preview of at most 20 lines, with 全部 N 行 (all N lines)). JSON renders as a key-value table; logs first show the count per level.

## Display language

- The interface speaks Simplified Chinese, English or Japanese. Settings › General › Display Language (config.json `ui_language`) picks one or follows the system: the first system language the app has, any Chinese as Simplified Chinese, else English. While Reply Language is Follow the Chat, her replies start in it, and the background's fixed notices (reminders, the usage warning and others) use it.
- All on-screen text, the shell's menus, dialogs and notifications included, lives in `protocol/i18n/<zh-Hans|en|ja>/<namespace>.json`, one namespace per area; zh-Hans is the source. `npm run i18n:types` writes `protocol/i18n/resources.d.ts`, so a wrong key or a missing `{{placeholder}}` fails `tsc`.
- A page reads its text with `useTranslation('<namespace>')` or `i18next.t('<namespace>:<key>')`, never from a table filled when its module loads. A sentence is one key with placeholders, never joined from pieces. English plurals use `_one`/`_other` with `count`. Dates and numbers format with `intlLocale()` (`src/i18n.ts`).
- The page starts in the URL's `lang=zh-Hans|en|ja` (screenshots and tests), else the shell's language. A change arrives as `<html lang>`, which the preload sets; `src/shell/LanguageRoot.tsx` then mounts the page anew and React Query reads the shell's and agentd's text again.

## Checks

- `npm run check` checks keys, placeholders and generated types across all three languages, then runs TypeScript, then runs `scripts/check-shared-parts.mjs --strict`: it exits 1 when a page stylesheet draws a shared part itself (a key, a row, a dialog, tabs, a title, a tag, a card). Its exceptions are in `scripts/check-shared-parts.exceptions.json`.
- `npm run e2e:smoke` opens each page with a `route.ts` file, checks for visible, nonempty main content and reports page errors. Set `EF_SHOTS=1` to save screenshots.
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
  pages/    <id>/route.ts + Page.tsx: home overview chat tasks inbox memory character features diag settings onboarding (the mmd, observe, pipeline and trace directories have no route.ts: they are modules used by Character, Overview, Memory and Diagnostics, not pages)
  surfaces/ stack/ (panel card stack) desktop/ (root components of the desktop panels: bubble dock chip cmd console camera resize photo annotate title grant cards; the command wheel is cmd/ring)
  guide/    page tours
  i18n.ts  i18n/  locales/  display language switching and the resource chunk of each language
  assets/   fonts/ (the bundled font)
  data/     agentd queries shared across pages
  ui/       base components
  charts/   charts
  features/ composites shared across pages: approval character codex delivery error fix help kernel message task trace usage
  domain/   state unions, entity types, time formats and the like
  mock/fixtures/  shared mock data
tests/      unit/ (vitest)  e2e/ (Playwright)  fixtures/catalog/ (component catalog mount, for tests only)
scripts/    i18n.mjs  check-boundary.mjs  check-shared-parts.mjs  route-contract.ts
```

## Block reference

The blocks are in directory order. Each block has four lines: what it does, its entry, where its data lives, how to test it. Code paths are relative to `web/src/`; `scripts/` is relative to `web/`. A unit test name means `web/tests/unit/<name>.test.ts(x)`, and an e2e name means `web/tests/e2e/<name>.spec.ts`. "The catalog" is `tests/fixtures/catalog/index.html`. `e2e:smoke` is `npm run e2e:smoke`, which opens each page that has a `route.ts`.

### `scripts/`

- Does: the web checks. `i18n.mjs` checks the resources of the three languages; with `--write` it writes `resources.d.ts`. `check-boundary.mjs` checks the demo boundary. `check-shared-parts.mjs` finds page stylesheets that draw shared parts themselves. `route-contract.ts` checks the routes that the web sends to agentd.
- Entry: `check`, `check:boundary`, `check:parts`, `check:routes` and `i18n:types` in `web/package.json`. `vite.config.ts` uses `inside()` from `check-boundary.mjs` to find demo modules.
- Data: reads `src/**`, `protocol/i18n/`, `protocol/errors/errors.json` (`i18n.mjs` checks the `errors` namespace against it), `protocol/ui-bridge/routes.json` and `check-shared-parts.exceptions.json`.
- Tests: unit `check-boundary`, `check-shared-parts`, `route-contract`, `i18n-check`.

### `bridge/`

- Does: the one door to the shell and agentd. `protocol.ts` holds the bridge types and capability bits. `agentd.ts` wraps agentd requests. `agentd-routes.generated.ts` is the generated route table. Each area has typed helpers. `fake/` is the fake bridge.
- Entry: `main.tsx` and `stack.tsx` call `loadFakeBridge()` first. After that, code calls `getBridge()` from `bridge/index.ts`: the native bridge when `window.agenticComplex` exists, else the fake bridge.
- Data: `protocol/tools/gen_routes.py` writes the route table and also `protocol/ui-bridge/routes.json` from `agent/agentd/route_registry.py`. The fake bridge dispatches in `bridge/fake/agentd.ts`; its example endpoint is in `bridge/fake/endpoints.ts`. The page clock is `appNow()` in `bridge/clock.ts`.
- Tests: unit `agentd-calls`, `agentd-routes`, `agentd-connection`, `agentd-errors`, `bridge-shared-streams`, `platform-text`, `fake-character-import`, `wire-fixtures`; `npm run check:routes`.

### `charts/`

- Does: chart components `BracketMeter`, `ChartBox`, `ChartState`, `LineChart`, `NodeChain`. The internal parts are the table toggle (`ChartTable.tsx`), the shape marks (`StateMark.tsx`) and the scales; there is also `useWidth`.
- Entry: library, imported from `charts/index.ts`. `useWidth` is not in `index.ts`; `pages/diag` imports it directly from `charts/useWidth`.
- Data: props only.
- Tests: unit `linechart-marks`; the `*.demos.tsx` files in the catalog.

### `data/`

- Does: agentd queries shared across pages, and the React Query setup. It reads failed queries again when agentd comes back, reads again after a character switch, and resets when access changes.
- Entry: library. `main.tsx` calls `createQueryClient`, `refetchFailedWhenAgentdUp`, `rereadOnCharacterSwitch` and `resetOnAccessChange`.
- Data: agentd `/feed`, `/blacklist`, `/conversations`, `/diag/state`, `/episodes`, `/memory`, `/release-mail`, `/codex/updates`, `/agent/tasks` and others; bridge `agentd.connection`, `app.info`, `app.onRuntime`, `character.list`, `feed.subscribe`.
- Tests: unit `agentd-up-refetch`, `agentd-connection`, `query-client-offline`, `character-switch-reread`, `runtime-query`, `runTools`, `release-mail-data`, `shared-reads-fresh`, `cross-page-reads`.

### `design/`

- Does: design tokens and global CSS. `tokens.json` is the source, and `gen-tokens.ts` writes `tokens.css` (committed, never edited by hand). `base.css` loads HarmonyOS Sans with `@font-face`. It also holds `keyboardFocus.ts` and `gameClips.generated.ts`.
- Entry: `main.tsx` and `stack.tsx` import `tokens.css` and `base.css` first. `npm run gen:tokens` writes `tokens.css` again.
- Data: static files only.
- Tests: unit `tokens`; `light-parts` reads `tokens.css`; `game-kit` and `fx-idle` import `gameClips.generated.ts`; e2e `part-states` checks the focus ring.

### `domain/`

- Does: the shared domain layer: state unions, entity types, wire adapters (`adapt/`, `wire/`), time and number formats, error and reply failure text, voice state, pending items and schedules.
- Entry: library, imported from `domain/index.ts`.
- Data: sends no requests. The adapters match agentd's reply shapes, such as `/attention/summary`, `/character/runtime`, `/trace/turns`, `/approvals` and `/agent/interactions`. `voiceReasons.generated.ts` is generated.
- Tests: unit `domain`, `domain-adapt`, `format-tokens`, `markers`, `reply-failure`, `voice-state`, `wire-units`, `request-bodies`.

### `features/approval/`

- Does: approval and question cards: `ApprovalCard`, `DecisionBar`, `DecisionReceipt`, `DiffPreview`, `QuestionBox`, `WaitMeter` and the text of the danger rules.
- Entry: library, imported from `features/approval/index.ts`. `decide.ts` sends the requests; it is not in `index.ts`, so import it on its own; `pages/tasks/actions.ts` and `pages/overview/useOverviewActions.ts` import it. The desktop card stack, the bubble, the Tasks page, the Daily brief and `Disc.tsx` of Home use this block.
- Data: `decide.ts` sends `POST /approvals/:id/decision` and `POST /agent/interactions/:id/answer`. When an answer must continue, it reads `GET /agent/interactions` and then sends `POST /agent/interactions/:id/continue`.
- Tests: unit `approval-view`, `approval-session`, `approval-session-stack`, `approval-source`, `approval-content-preview`, `dangerous-approve`, `deny-reason`, `question-one-tap`, `role-approval-order`, `features-decision`, `bubble-confirm`; e2e `feature-composites` (`ApprovalCard` in the catalog), `today`, `task-detail`.

### `features/character/`

- Does: character composites `ImportRun`, `MotionEditDialog`, `Transport`, `ViewCube`, and the hooks `useHostCharacter`, `useImportState`, `useMotionLibrary`, `usePreview`. The label tables are in `labels.ts` and `tables.ts`, the model conversion in `conversion.ts`.
- Entry: library with no `index.ts`. Pages import each file directly, for example `pages/mmd` and `pages/home`.
- Data: bridge `character.import`, `character.listImportedMotions`, `character.removeMotion`, `character.renameMotion`, `avatar.controlAction`, `avatar.onActionProgress`, `avatar.preview.*`, `mmd.onSync`, `mmd.syncState`, `capabilities.avatar`; `data/runtimeSnapshot`.
- Tests: unit `character-labels`, `character-preview`, `model-import`, `action-transport`, `character-page`.

### `features/codex/`

- Does: the data and views of the in-app manual. It reads `docs/manual` (the troubleshooting entries are in `docs/manual/trouble/`), `docs/guides`, `docs/notices` and `protocol/plugins/plugins.generated.mts`. The views are `MarkdownView` and `CodexSchematic`; the website links are in `site.ts` and `links.ts`.
- Entry: library. `index.ts` exports only `CodexSchematic`, `SHOWCASE_ITEMS` and `CodexGoal`; `pages/features` imports them from there. The other users import each file directly (`data.ts`, `MarkdownView.tsx`, `links.ts`, `site.ts`): `features/help`, the settings group `Services.tsx`, `shell/CmdPalette.data.ts`, `data/releaseMail.ts`, `pages/inbox` and `pages/onboarding`.
- Data: imports `docs/` files at build time (Markdown with `?raw`, images from `docs/images`) and `protocol/ids.json`. It calls neither agentd nor the bridge.
- Tests: unit `codex-schematic`, `markdown-view`, `manual`, `help-panel`.

### `features/delivery/`

- Does: delivery composites `failedChecks` (`ArtifactChecks.tsx`) and `useDeliveryVisibility`.
- Entry: library, imported from `features/delivery/index.ts`.
- Data: calls neither agentd nor the bridge.
- Tests: unit `task-detail`.

### `features/error/`

- Does: the shared error notice `ErrorNotice` and `errText`.
- Entry: library, imported from `features/error/index.ts`.
- Data: calls neither agentd nor the bridge.
- Tests: unit `error-notice`, `agentd-errors`, `trace-views`; `ErrorNotice.demos.tsx` in the catalog.

### `features/fix/`

- Does: fix buttons and their operations: the button row `FixActions` and the operation table `OPS` in `FixCard.tsx`, the screen-reading test panel `LookPanel`, and `appOps`.
- Entry: library. `features/fix/index.ts` exports only `FixCard.tsx`. Import `LookPanel` and `appOps` by path: `features/help/TroubleTab.tsx` uses `LookPanel`, and `features/error/ErrorNotice.tsx` uses `appOps`.
- Data: agentd `/capabilities`, `/say/look/preview`, `/say/look`, `POST /voice/test`, `POST /model/test`; the error table `protocol/errors/errors.json`; bridge `app.action`, `app.info`, `app.runtime`, `logs.errors`, `character.list`, `supervisor.restart`; `data/runtime`.
- Tests: unit `fix-card`, `fix-look`; e2e `fix-card`.

### `features/help/`

- Does: the 公告 (notices) window. It shows notices, the manual and what to do about errors, over the current page.
- Entry: the shell's `CmdPalette.tsx`, the settings groups `Services.tsx` and `Model.tsx`, `pages/home/Page.tsx`, `pages/features/Detail.tsx` and `features/message/GuideActions.tsx` open it with `openHelp` from `help/open.ts`. The shell's `Layout.tsx` listens for the `OPEN_HELP` event and mounts the lazily loaded `HelpPanel`. The chat page and the Operator's voice pane open a failure's troubleshooting article with `TroubleLink`.
- Data: agentd `/say` (`ManualTab.tsx`); bridge `logs.errors`, `open.url`; `data/releaseMail`.
- Tests: unit `help-panel`, `fix-look`; e2e `help-panel`.

### `features/kernel/`

- Does: `KernelChain`, which shows the kernel chain; also `kernelNodes`, `kernelBreak` and `kernelFix`, which find the nodes of the chain, its break and the fix command.
- Entry: library, imported from `features/kernel/index.ts`. The settings page uses it in `groups/Kernel.tsx`, `groups/KernelCard.tsx`, `groups/KernelSteps.tsx` and `useKernelActions.ts`, the chat page in `useChatData.ts`.
- Data: calls neither agentd nor the bridge.
- Tests: unit `settings-model`; `KernelChain.demos.tsx` in the catalog.

### `features/labelTable.ts`

- Does: `labelTable()` is a module-level label table. It reads each value at lookup time, so the labels follow the display language.
- Entry: helper module. `pages/mmd/labels.ts`, `pages/diag/model.ts` and `pages/diag/NowPanel.tsx` import it.
- Data: none.
- Tests: no unit test imports it directly.

### `features/message/`

- Does: the rich text of a message: `MessageText`, `MessageCode`, `GuideActions`, `LinkConfirm`. The chat page, the task page and the desktop bubble share it.
- Entry: library. `features/message/index.ts` exports only `MessageText` and `messageBlocks`; import `GuideActions`, and `LinkCard` and `MessageImage` from `LinkConfirm`, by path.
- Data: agentd `/say` (`GuideActions.tsx`); bridge `clipboard.writeText`, `open.url`.
- Tests: unit `message-text`, `chat-messages-rich`, `talk-float`, `help-panel`.

### `features/task/`

- Does: task composites `RejectBox`, `StopConfirm`, the task action type `TaskAction` (`actions.ts`) and the decision failure codes (`decideFail.ts`).
- Entry: library, imported from `features/task/index.ts`.
- Data: calls neither agentd nor the bridge. The pages carry out each `TaskAction`.
- Tests: unit `stopped-task-features`, `task-views`; `RejectBox` and `StopConfirm` in the catalog.

### `features/trace/`

- Does: `CodeBlock` and `RawFold`, the three-part raw report: summary, chart or table, folded original text.
- Entry: library, imported from `features/trace/index.ts`.
- Data: bridge `clipboard.writeText`.
- Tests: unit `diag-raw-fold`; `CodeBlock` and `RawFold` in the catalog.

### `features/usage/`

- Does: the component load bars. It takes two `supervisor.usage` readings and splits CPU, memory and GPU by app part. `ComponentsLoad.tsx` exports the hook `useLoad` and the views `LoadPanel` and `UsagePanel`.
- Entry: library. The settings page uses it in `LoadStrip.tsx` and `groups/Components.tsx`, the diagnostics page in `NowView.tsx` and `procText.ts`.
- Data: bridge `supervisor.usage`.
- Tests: unit `components-load`, `load-readouts`.

### `guide/`

- Does: page tours. The steps in `tours.ts` point at `data-guide` anchors. `engine.ts` finds the next step, the card position and the key names. `GuideLayer` and `GuideRun` draw the tour. `narrate.ts` reads the tour lines in her voice.
- Entry: `shell/Layout.tsx` mounts `GuideLayer`. `features/help/ManualTab.tsx`, `features/help/HelpPanel.tsx`, `features/message/GuideActions.tsx` and `pages/features/Detail.tsx` also use it.
- Data: bridge `guide.state`, `guide.mark`, `avatar.state`, `settings.read`; agentd `/capabilities`, `/characters/:id/voice`, `/characters/:id/voice/breeze`, `/characters/:id/binding` and `/voice/preview` (`narrate.ts`); `data/roster`.
- Tests: unit `guide`, `guide-narrate`, `manual`, `settings-wiring`; e2e `guide` opens each step of each tour.

### `i18n.ts`, `i18n/`, `locales/`

- Does: display language switching. The text is in `protocol/i18n/<zh-Hans|en|ja>/<namespace>.json`. `locales/<language>.ts` puts one language in one chunk. `i18n.ts` sets the start language (the URL's `lang=`), gives `intlLocale()`, and follows `<html lang>`. `i18n/unmask.ts` shows redaction markers in the display language.
- Entry: `main.tsx` and `stack.tsx` import `i18n.ts`. On a change, `shell/LanguageRoot.tsx` mounts the page again.
- Data: the setting `ui_language` comes through the shell. It does not call agentd.
- Tests: unit `i18n-check`, `i18n-key-screens`, `i18n-language`, `settings-i18n-keys`, `unmask`, `pronoun`; `npm run check`. `npm run i18n:types` writes `protocol/i18n/resources.d.ts` again.

### `mock/`

- Does: demo data for the browser only. Most `mock/*.ts` files export `routes: MockRoute[]`, and `index.ts` collects them with `m.routes ?? []`. The files without `routes` (such as `types.ts`, `respond.ts`, `runtime.ts`, `plugins.ts` and `onboarding.ts`) hold helpers or shared data. `mock/fixtures/` holds the fixed `NOW`, `PENDING` and `pick()`.
- Entry: the fake bridge loads it when `window.agenticComplex` is absent. The demo boundary keeps it out of the `vite build --mode app` bundle.
- Data: it is the data. Each route must be in `protocol/ui-bridge/routes.json`.
- Tests: unit `demo-fidelity`, `wire-fixtures`, `route-contract`, `check-boundary`; `npm run check:routes`, `npm run check:boundary`.

### `pages/character/` (Character)

- Does: the character roster, looks and outfits, package import, motions, voice, persona, settings and the MMD pane.
- Entry: `main.html#/character`; `order` 15, hotkey `⌘4`. The MMD pane mounts `MmdPage` from `pages/mmd`.
- Data: agentd `/character/state`, `/character/state/history`, `/agent/tasks`, `/motions/library` (`api.ts`), `/character/runtime` (`PackageImport.tsx`); per character `/characters/:id/binding` (`PersonaPane.tsx`), `/characters/:id/mod-settings` (`modSettingsTable.ts`), `/characters/:id/voice` (`VoicePane.tsx`), `/characters/:id/voice/breeze` and `/characters/:id/voice/references` (`BreezeVoice.tsx`), `/characters/:id/profile` (`Operator.tsx`), `/characters/:id/motion-graph` (`graph/graph.ts`); bridge `avatar.*`, `character.*`, `files.pickFile`, `settings.save`, `settings.onChange`, `services.read`, `supervisor.restart`, `app.action`; `data/agentdConnection`, `data/characterSwitch`, `data/roster`, `data/runtimeSnapshot`.
- Tests: unit `character-*` (except `character-labels` and `character-switch-reread`, which do not import this page), `char-*`, `motion-*`, `settings-simplify`, `her-motions`, `head-strip`, `mod-settings`, `model-import`, `outfit-import`, `package-import`; e2e `character`, `character-chain`, `character-fit`, `character-strip-grip`, `narrow-page-overlaps`, `nav`; `e2e:smoke`.

### `pages/chat/` (Chat)

- Does: the conversation list, the message stream, the composer and side replies.
- Entry: `main.html#/chat`; `order` 20, hotkey `⌘2`. `pluginsAny` is `light_ai`, `harness_bridge`; `ChatGate` in `Gate.tsx` opens it.
- Data: agentd `/state`, `/chat/prewarm`, `/agent/jobs`, `/conversations`, `/agent/scopes`, `/agent/tasks`, `/agent/runs`, `/agent/interactions`, `/tasks`, `/trace/turns` (`useTurnData.ts`, for the turn tags and 轮次详情 (turn detail)), `/feed`, and `/model/settings` through `readModels` in `pages/settings/api.ts`; bridge `agentd.connection`, `feed.subscribe`, `files.pickFile`, `files.release`, `character.switchTo`, `desktop.action`, `desktop.onState`, `avatar.onState`, `logs.errors`; localStorage `ef.chat.seenTurns.<id>` (`useChatData.ts`).
- Tests: unit `chat-*` (except `chat-messages-rich`, which tests `features/message`), `approval-session-feed`, `cross-page-reads`, `backend-readouts`; e2e `chat`, `fix-card`, `head-strip-scroll`, `shortcuts`, `guide`; `e2e:smoke`.

### `pages/diag/` (Diagnostics)

- Does: for developers. 现在 (Now) and 回看 (Review: turns, event line, behaviour decisions, logs) share one tab set. With developer mode off, its URL goes to Home.
- Entry: `main.html#/diag`; `order` 110, `devOnly`. It mounts `TraceView` from `pages/trace`.
- Data: agentd `/diag/state`, `/trace/decisions`, `/trace/turns`, `/trace/turns/:id`, `/capabilities`, `POST /voice/reset`; `/character/state` and `/character/state/history` through `pages/character/api.ts`; bridge `diag.subscribe`, `supervisor.state`, `supervisor.restart`, `avatar.onStats`, `avatar.details`, `permissions.status`, `app.info`, `logs.errors`, `app.onRuntime`, `clipboard.writeText`; `data/agentdConnection`, `data/diag`, `data/runtime`.
- Tests: unit `diag-*`, `gate-stats-poll`, `process-readings`, `voice-state`; e2e `narrow-shared-ui`, `light-text`; `e2e:smoke`.

### `pages/features/` (Features)

- Does: all plug-ins on one canvas, in sections, with wires for prerequisites and the details beside it. `?view=list` shows a card list instead.
- Entry: `main.html#/features`; `order` 75, hotkey `⌘6`.
- Data: agentd `/observation/paused`, `POST /plugins/install`, `POST /plugins/install/:token`, `PUT /plugins/:id`, `DELETE /plugins/:id`; `/character/runtime` through `pages/settings` (`SettingsBody`, `useSettings`); the plug-in table reads `/plugins` through `shell/pluginTable.ts`; bridge `desktop.onState`, `logs.sources`, `files.pickFile`, `files.pickFolder`.
- Tests: unit `features-canvas`, `features-components`, `features-cost-voice`, `features-detail`, `features-user-plugins`, `plugins-gating`, `power-pages`, `dance-switch`; e2e `features-canvas`, `narrow-shared-ui`; `e2e:smoke`.

### `pages/home/` (Home)

- Does: the game-style watch menu: her status, the first approval, pending counts, big keys to the main pages, action and page keys, the clock strip and the banner.
- Entry: `main.html#/home`; `order` 5, hotkey `⌘0`.
- Data: agentd `/health`; the first approval and the pending counts come from `pages/overview/useOverview` (`/agent/snapshot`), and `useOverviewActions` decides the approval; `/character/state` through `pages/character/api.ts`; bridge `agentd.connection`, `desktop.onState`, `capabilities.avatar`; `data/memory`, `data/releaseMail`, `data/roster`, `data/runtimeSnapshot`.
- Tests: unit `home`, `home-idle`, `home-list`, `home-onboarding-fixes`, `home-right-list-perf`, `fx-idle`; e2e `home`, `today`, `inbox`; `e2e:smoke`.

### `pages/inbox/` (Inbox)

- Does: the game-style mailbox. Each app version has one mail; the text comes from the GitHub release notes.
- Entry: `main.html#/inbox`; `order` 78, no hotkey.
- Data: agentd `/release-mail`, `/release-mail/sync`, `/release-mail/read` through `useReleaseMail` in `data/releaseMail.ts`, which takes the running version from bridge `app.info`; bridge `app.action`, `clipboard.writeText`, `open.url`.
- Tests: unit `inbox-page`, `inbox-notes`, `home`, `release-mail-data`; e2e `inbox`; `e2e:smoke`.

### `pages/memory/` (Memory)

- Does: the tabs 档案 (Profile, the default), 项目 (Projects) and 回顾 (Review). Developer mode adds 管线 (Pipeline).
- Entry: `main.html#/memory`; `order` 30, hotkey `⌘3`. `pluginsAny` is `light_ai`, `daily_brief`, `screen_awareness`. The Pipeline tab mounts `PipelineView` from `pages/pipeline`.
- Data: agentd `/memory`, `/memory/tasks`, `/memory/paused`, `/memory/export`, `/memory/runs`, `/memory/facts`, `/episodes`, `/observation/sources`; bridge `feed.subscribe`, `files.saveAgentdExport`, `settings.onChange`; `data/accessReset`, `data/episodes`, `data/memory`, `data/roster`.
- Tests: unit `memory-page`, `memory-owner`, `memory-power`, `memory-views`, `memory-votes`, `plugins-gating`, `power-shell-pages`, `home-list`; e2e `window-dismiss`, `light-text`, `guide`; `e2e:smoke`.

### `pages/mmd/`

- Does: the MMD pane of the Character page: stage preview, timeline, desktop play bar, dance library and the video mocap tab.
- Entry: no `route.ts`. `pages/character/Page.tsx` mounts `MmdPage`; the URL is `main.html#/character?pane=mmd`.
- Data: bridge `mmd.list`, `mmd.detail`, `mmd.dropScan`, `mmd.scan`, `mmd.importScan`, `mmd.setMedia`, `mmd.pickScanAudio`, `avatar.playAction`, `avatar.stopAction`, `avatar.playPlaylist`, `avatar.stopPlaylist`, `avatar.playlistState`, `avatar.onActionProgress`, `avatar.preview`, `avatar.actions`, `avatar.details`, `character.getPlaylist`, `character.setPlaylist`, `files.pickFile`, `mocap.startLive`, `mocap.stopLive`, `mocap.pushFrame`, `mocap.captureVideo`, `mocap.listSources`; agentd `/components` (`MocapTry.tsx`); `data/roster`.
- Tests: unit `mmd-page`, `mmd-import`, `mocap`, `character-playlist`, `dance-switch`, `import-progress`, `action-transport`; e2e that open it with `character?pane=mmd`: `narrow-pages`, `narrow-page-overlaps`, `character-fit`, `light-text`, `layout-rules`, `overflow-guard`.

### `pages/observe/`

- Does: observation parts: the list, one item, hide and generate of observation briefs; episode detail and evidence; brief health. It has no page of its own.
- Entry: no `route.ts`. `pages/overview` (`DayView.tsx`, `DayTimeline.tsx`, `useEpisodeSheet.ts`) and `pages/pipeline` import it.
- Data: agentd `/task-understanding`, `POST /task-understanding/:id/correct`, `/blacklist`, `/context/activity`, `DELETE /context/items/:type`, `/observation/briefs`, `GET`/`DELETE /observation/briefs/:id`, `GET /episodes/:id/evidence`, `DELETE /episodes/:id`; bridge `feed.subscribe`; `data/accessReset`, `data/blacklist`, `data/diag`, `data/memory`.
- Tests: unit `observe-actions`, `observe-briefs-feed`, `observe-model`, `briefs`; no direct e2e.

### `pages/onboarding/` (First setup)

- Does: the page that the native guide window opens. Each row saves the same value as the Settings page.
- Entry: the native guide window opens `main.html#/onboarding`; `order` 90, `nav: false`.
- Data: agentd `/character/runtime`, `/character/local-kernels` (`useGuideSettings.ts`); through `pages/settings/api.ts` it reads `/model/settings`, saves with `PUT /character/runtime` and sends `POST /model/test`, and it uses `useSettingsModel` of the Settings page; bridge `onboarding.*`, `settings.read`, `settings.save`, `permissions.*`, `services.read`, `app.action`, `app.onRuntime`, `desktop.onState`; `data/diag`.
- Tests: unit `onboarding-page`, `onboarding-agentd-acceptance`, `onboarding-blocker`, `onboarding-import`, `onboarding-voice`, `home-onboarding-fixes`; e2e `onboarding`; `e2e:smoke`.

### `pages/overview/` (Daily brief)

- Does: a stats page like Screen Time, for one day, 7 days or 30 days. The URL holds `range=` and `date=`. The page shows observation briefs and the episode timeline.
- Entry: `main.html#/overview`; `order` 10, hotkey `⌘1`. `plugin` is `daily_brief`; `OverviewGate` in `Gate.tsx` opens it.
- Data: agentd `/brief/day`, `/brief/range`, `/memory/sessions`, `/agent/snapshot`, `/agent/runs`, `/sessions`, `/diag/state`, `/attention/summary`, `/conversations/:id/turns` (`loadBrief.ts`); bridge `feed.subscribe`, `supervisor.restart`, `agentd.connection`, `character.list`; `data/conversations`, `data/diag`, `data/episodes`, `data/memory`, `data/roster`, `data/runTools`, `data/runtime`.
- Tests: unit `overview-day`, `overview-header`, `overview-stats`, `overview-trace-fixes`, `overview-wiring`, `episode-sheet`, `brief-stats`, `today`; e2e `overview`, `today`, `command-palette`, `computer-use-banner`, `nav`, `shell-appearance`, `narrow-shared-ui`; `e2e:smoke`.

### `pages/pipeline/`

- Does: the Pipeline tab of the Memory page, for developers. The stations 观察 → 理解 → 整理 → 记忆库 (observe, understand, sort, memory store) stand in one line; pick one to see its detail.
- Entry: no `route.ts`. `pages/memory/Page.tsx` mounts `PipelineView`.
- Data: agentd `/summary/runs`, `/memory/runs`, `/diag/observations/:id` (`ObsRecord.tsx`); bridge `clipboard.writeText`; it uses the data and actions of `pages/observe`; `data/diag`, `data/episodes`, `data/memory`.
- Tests: unit `pipeline-model`, `pipeline-page`; e2e `light-text` opens `memory?view=pipeline`.

### `pages/settings/` (Settings)

- Does: grouped settings rows; each group is one file in `groups/` (such as `General`, `Model`, `Kernel`, `Speak`, `Services`, `Keys`, `Components`, `Data`, `About`). The page has search, an apply bar, a leave guard and a game-style arrow-key cursor.
- Entry: `main.html#/settings`; `order` 80, hotkey `⌘,`.
- Data: most agentd requests go through `pages/settings/api.ts`, such as `/character/runtime`, `/live/*`, `/model/settings`, `/model/catalog`, `/motion/settings`, `/mocap/settings`; `groups/Components.tsx`, `groups/BreezeModels.tsx`, `groups/WebAccess.tsx`, `groups/SpeakService.tsx` and `useSettingsData.ts` send the rest themselves; the load readings come through `features/usage` (bridge `supervisor.usage`); bridge `services.read`, `services.save`, `components.list`, `files.pickFile`, `files.pickFolder`, `desktop.action`, `capabilities.*`; localStorage `ef.settings.pendingRestart` (`pendingRestart.ts`) and `ef.settings.voiceRunMode` (`groups/Services.tsx`); `data/accessReset`, `data/agentdConnection`, `data/blacklist`, `data/diag`, `data/runtime`, `data/runtimeSnapshot`.
- Tests: unit `settings-*` (except `settings-controls`, which tests `ui/`, and `settings-simplify`, which tests the Character page), `char-settings-*`, `speak-when`, `companion-proactive`, `breeze-models-plugins`, `process-readings`, `kernel-routes`, `kernel-steps`, `pi-settings`, `load-readouts`, `readouts-devmode`, `model-hooks`, `feature-state`; e2e `settings`, `settings-foot-tone`, `shortcuts`, `narrow-shared-ui`; `e2e:smoke`.

### `pages/tasks/` (Tasks)

- Does: the tabs 进行中 (Running), 定时 (Scheduled) and 已完成 (Done). The list is on the left, the detail on the right, and the actions in the bottom bar. The URL holds `tab=`, `sel=` and `create=`.
- Entry: `main.html#/tasks`; `order` 40, hotkey `⌘5`. `pluginsAny` is `personal_agent`, `coding_sessions`; `TasksGate` in `Gate.tsx` opens it.
- Data: agentd `/sessions`, `/sessions/:id/lines`, `/desktop/sessions/seen`, `/agent/artifacts/revert`, `/agent/jobs`, `/commitments`, `/agent/scopes`, `/schedules`, `/feed`; per task it reads `/agent/tasks/:id/steps`, `/agent/tasks/:id/files`, `/agent/runs`, `/agent/runs/:id/items` (`useTasksData.ts`); the actions send `/tasks/:id/cancel|continue|accept|reject`, `/agent/tasks/:id/accept|reject`, `/agent/runs/:id/cancel`, `/agent/interactions/:id/dismiss` (`actions.ts`) and `/agent/deliveries/:id/presented|viewed|opened` (`deliveryCalls.ts`); `/character/runtime` through `data/runtime`; bridge `feed.subscribe`, `files.pickFolder`, `clipboard.writeText`, `open.artifact`, `open.jumpToSession`, `open.revealInFinder`, `capabilities.nativeFilePicker`, `capabilities.revealInFinder`; `data/conversations`, `data/runTools`, `data/runtime`, `data/tasksBase`.
- Tests: unit `tasks-drafts`, `tasks-load`, `tasks-model`, `tasks-page-fixes`, `tasks-session-lines`, `tasks-steps`, `tasks-wiring`, `task-detail`, `task-views`, `schedules`, `plugin-off`, `plugin-prerequisites`; e2e `task-detail`, `coding-task-review`, `window-dismiss`, `narrow-shared-ui`; `e2e:smoke`.

### `pages/trace/`

- Does: the Diagnostics tabs 对话轮次 (turns), 事件线 (event line) and 日志 (logs).
- Entry: no `route.ts`. `pages/diag/Page.tsx` mounts `TraceView`.
- Data: agentd `/trace/turns`, `/trace/turns/:id?with_text=1`, `/agent/runs/:id/items` (`trace/data.ts`); the rows of the turn list come from `useTraceRows` in `pages/chat/useTurnData.ts` (`/trace/turns?since=…`); the event line reads `/trace/events` (`bridge/traceEvents.ts`); it also uses `useDiagStream` from `pages/diag`; bridge `logs.sources`, `logs.read`, `app.info`, `app.action`, `clipboard.writeText`; `data/conversations`.
- Tests: unit `trace-views`, `trace-drawer`, `trace-lanes`, `log-poll`, `log-report`, `trace-events`, `trace-page`; e2e that open it with `diag?tab=turns|lanes|logs`: `narrow-shared-ui`, `light-text`, `layout-rules`, `overflow-guard`.

### `shell/`

- Does: the main-window frame: layout, command bar, bottom bar, ⌘K palette, hash router (TanStack Router), page registry, navigation and page titles, the demo flags `useDemo`, toasts, hotkeys, plug-in gating, developer mode, system theme, `LanguageRoot`, `ErrorPage` and `ComputerUseBanner`.
- Entry: `main.html` loads `main.tsx`, which calls `createAppRouter()` from `shell/router.ts`. `shell/registry.ts` collects `pages/*/route.ts` with `import.meta.glob`.
- Data: agentd `/agent/tasks`, `/tasks`, `/sessions`, `/memory`, `/conversations` (⌘K search), `/observation/quiet`, `/character/runtime`, `/capabilities`, `/say`, `/agent/jobs`, `/agent/jobs/:id/cancel`, `/agent/runs/:id/cancel`, `/tasks/:id/cancel`, `POST /plugins/:id/actions/:action` (⌘K actions), `/capabilities` (`Layout.tsx`, which gives the result to `plugins.ts`; when quiet, meeting or pause changes, it makes the Daily brief read `/diag/state` again), `/plugins` (`pluginTable.ts`); bridge `settings.read`, `settings.save`, `settings.onChange`, `window.onRoute`, `desktop.onState`, `app.look`, `app.lookTarget`, `app.openQuickInput`, `app.onRuntime`, `computerUse.stop`, `avatar.stopSpeech`, `supervisor.restart`, `clipboard.writeText`; localStorage `ef.devMode` (`shell/devMode.ts`); for the URL flags see "URL state".
- Tests: unit `shell-chrome`, `shell-ground`, `shell-live-state`, `command-palette-shell`, `cmdpalette-keys`, `layout-capabilities`, `layout-lazy`, `layout-observation`, `layout-palette`, `error-page`, `toast-undo`, `prefetch`, `native-route`, `palette-plugin-actions`, `computer-use-banner`, `plugins-gating`; e2e `nav`, `command-palette`, `shortcuts`, `shell-appearance`, `computer-use-banner`, `layout-rules`, `smallest-window`.

### `surfaces/desktop/`: the panels

Native loads each desktop panel by its hash: `stack.html#/<name>`. The `ROOTS` table in `stack.tsx` loads only that panel's `<Name>Root.tsx`, lazily.

#### `annotate`

- Does: her marks over the windows of other apps: box, ring, arrow, label, pointer, line, arc, path, ink, highlight, hand, note, sketch (the kinds are listed in `protocol/ui-bridge/annotations.mts`). Only the close button takes a click.
- Entry: `stack.html#/annotate`, `AnnotateRoot.tsx`.
- Data: bridge `annotate.onState`, `annotate.dismiss`, `desktop.notice`; the brush is in `inkBrush.ts`.
- Tests: unit `annotate`, `ink-brush`.

#### `bubble`

- Does: the bubble beside her head: the approval paper card, her line or thought, and the notice strip (reminder, failure, result, usage, voice hint). It shows one notice at a time, by rank. Quick input opens as the 通讯窗 (comm window). The bubble also draws the stack cards `AvatarLoading` and `VoiceHint`.
- Entry: `stack.html#/bubble`, `BubbleRoot.tsx`; subdirectory `bubble/`.
- Data: agentd `/desktop/inbox/unread`, `/feed`, `/turn/cancel`, `/feedback`, `/say`, `/agent/scopes`, `/character/runtime`, `POST /commitments/:id/seen` (when a reminder card closes); native pushes `/desktop/presence` through bridge `desktop.onPresence` (`hooks/usePresence`); bridge `desktop.onCommand`, `desktop.say`, `desktop.action`, `feed.subscribe`, `stack.collapse`, `window.releaseKey`, `window.openMain`, `avatar.stopSpeech`, `character.list`; localStorage `ef.bubble.shownThoughts` (`bubble/shownThoughts.ts`); `data/reminders`.
- Tests: unit `bubble-*`, `comm-reducer`, `talk-float`, `voice-hint-card`, `quick-input-voice`, `selection-actions`, `desktop-power`; e2e `bubble`, `bubble-cards`, `bubble-speech`, `command-ring`, `shell-appearance`, `desktop-panels`.

#### `camera`

- Does: camera adjustment. Drag, scroll or pinch over her; the panel has a view cube, presets, angle, pitch, distance, and 取消 (Cancel) and 完成 (Done).
- Entry: `stack.html#/camera`, `CameraRoot.tsx`.
- Data: bridge `camera.*`, `camera.onState`. It does not call agentd.
- Tests: unit `camera-overlay`, `camera-overlay-schema`.

#### `cards`

- Does: cards with the character. A blackjack HUD over her table: hand fan, seats, settlement, shop and relic reports. Its parts are in `surfaces/desktop/cards/` and `GameCard.tsx`.
- Entry: `stack.html#/cards`, `CardsRoot.tsx`.
- Data: agentd `/play/blackjack`, `/play/blackjack/start`, `/play/blackjack/act`, `/play/blackjack/leave`, `/play/blackjack/shop` (`cards/api.ts`); the step announcements come on `/feed`; bridge `cards.onSeat`, `feed.subscribe`, `character.list` (her name, head and portrait); `data/runtimeSnapshot`.
- Tests: unit `cards-overlay`, `card-rainbow`; e2e `cards-dialogs`, `cards-panels`, `cards-rainbow`.

#### `chip`

- Does: the status column beside her. It marks what she does: do not disturb, muted, recording, thinking or acting, watching the desktop, focus, background tasks, high GPU load, done. When agentd is not connected, it shows a plug; a click on the plug restarts agentd. `TaskTrack` is beside it.
- Entry: `stack.html#/chip`, `ChipRoot.tsx`.
- Data: bridge `avatar.onGpuLoad`, `window.onPointer`, `window.setContentSize`, `window.openMain`, `desktop.action`, `desktop.notice`, `desktop.onState` (`useDesktopState`), `supervisor.restart`; `watchStack` (`bridge/stackCards.ts`) reads agentd `/stack?watched=1` and bridge `stack.onCards` and `feed.subscribe`, and gives the count of waiting approvals and the recording and look marks; `useComm`, `useRitual` and `TaskTrack` also use `feed.subscribe`; the shared hook `usePresence` takes bridge `desktop.onPresence`; the plug-in switches come from `usePlugins` in `shell/plugins`.
- Tests: unit `status-chip`, `task-track`, `status-column`; e2e `desktop-panels`.

#### `cmd`

- Does: her command wheel. Native commands open and close it. Subdirectories are `cmd/ring` (`CommandRing`, `RingSlot`) and `cmd/input` (`QuickInput`, attachments, selection), plus `cmd/actions.ts`. The console is a different panel.
- Entry: `stack.html#/cmd`, `CmdRoot.tsx`.
- Data: agentd `/character/runtime`, `POST /plugins/:id/actions/:action` (`cmd/input/QuickInput.tsx`, which sends typed text through bridge `desktop.say`), `PUT /observation/quiet` and `PUT /observation/meeting` (`cmd/ring/run.ts`); native pushes `/desktop/presence` through bridge `desktop.onPresence` (`hooks/usePresence`, called in `CmdRoot.tsx` and `cmd/input/QuickInput.tsx`); bridge `desktop.onCommand`, `desktop.action`, `desktop.say`, `desktop.notice`, `avatar.actions`, `avatar.playAction`, `avatar.playPlaylist`, `character.getPlaylist`, `window.close`, `window.onVisibility`, `window.openMain`, `supervisor.restart`.
- Tests: unit `command-ring`, `quick-input-plugins`, `window-attachment`; e2e `command-ring`.

#### `console`

- Does: the 控制台 (console) under the menu bar item, in its own panel. Native commands open and close it. Its body is in `cmd/console` (`ConsoleSlot`, `Tiles`, `Parts`, `model`).
- Entry: `stack.html#/console`, `ConsoleRoot.tsx`.
- Data: agentd `/desktop/inbox/read`, `/desktop/inbox`; native pushes `/desktop/presence` through bridge `desktop.onPresence` (`hooks/usePresence`); bridge `feed.subscribe`, `character.list`, `desktop.action`, `window.close`, `window.onVisibility`, `window.openMain`; `data/runtimeSnapshot`.
- Tests: unit `console-nav`, `console-status-cells`; e2e `menu-bar`.

#### `dock`

- Does: the hover buttons beside her chest: 快速输入 (quick input), 说话 (speak; hold or tap to record) and 给她看 (show her). While live collaboration is on, the third button becomes 协作栏 (collaboration bar) (`desktop.action('collaborate', 'focus')`). Split mode draws two columns.
- Entry: `stack.html#/dock`, `DockRoot.tsx`.
- Data: bridge `desktop.action`, `desktop.notice`, `window.openMain`; hooks `useDesktopState`, `usePresence`, `useRegions`. The file does not call agentd directly.
- Tests: unit `dock`; e2e `desktop-panels`.

#### `grant`

- Does: drag into System Settings. A card below the System Settings window holds the app icon; the user drags the icon into the privacy list.
- Entry: `stack.html#/grant`, `GrantRoot.tsx`.
- Data: bridge `grant.onState`, `grant.drag`, `grant.close`.
- Tests: unit `grant-guide`.

#### `photo`

- Does: photo. One dark bar below her with the shutter, the last result (saved, with copy and show in the file manager; or why it failed) and 关闭 (Close).
- Entry: `stack.html#/photo`, `PhotoRoot.tsx`.
- Data: bridge `photo.onState`, `photo.capture`, `photo.copy`, `photo.reveal`, `photo.close`. It does not call agentd.
- Tests: unit `photo-overlay`.

#### `resize`

- Does: size adjustment. Brackets around her, and a card with the 大小 (size) and 地面高度 (ground height) sliders and 恢复默认 (reset), 取消 (Cancel) and 完成 (Done).
- Entry: `stack.html#/resize`, `ResizeRoot.tsx`.
- Data: bridge `resize.*`, `resize.onState`; the layout is in `resizeLayout.ts`.
- Tests: unit `resize-overlay`.

#### `title`

- Does: during a character switch, it shows the new character's name as the game's big area title. It takes no pointer and calls nothing.
- Entry: `stack.html#/title?name=…&en=…`, `TitleRoot.tsx`.
- Data: the URL query only; no bridge.
- Tests: unit `title-entry`.

#### Shared code

- Does: code that the desktop panels share: `hooks/` (such as `useAnchor`, `useDesktopState`, `usePresence`, `useRegions`, `useContentSize`), `tags/`, `comm/` (`commReducer`, `useComm` and `Subtitle` of the comm window), `DeskPanel`, `TaskTrack`, `inkBrush.ts`, `resizeLayout.ts`, `types.ts`.
- Entry: none; each `*Root.tsx` imports it.
- Data: it does not call agentd directly. `hooks/usePresence.ts` takes the `/desktop/presence` that native forwards (bridge `desktop.onPresence`), and `TaskTrack.tsx` and `comm/useComm.ts` take `/feed` (bridge `feed.subscribe`); bridge `window.onAnchor`, `window.setInteractiveRegions`, `window.setContentSize`, `window.openMain`, `desktop.onState`, `desktop.onPresence`, `desktop.onCommand`, `feed.subscribe`; `data/runtimeSnapshot`.
- Tests: unit `use-regions`, `desktop-runtime`, `status-column`, `ink-brush`; e2e `desktop-panels` checks the interactive regions and the content size.

### `surfaces/stack/`

- Does: the model and parts of the desktop card stack: the `StackCard` model (approvals, questions, native notices), `CardFrame`, `HudCard`, `StackErrorBoundary`, the stack cards `AvatarLoading` and `VoiceHint`, and `useStackActions`, `useHover`, `useSeenReceipt`.
- Entry: no window of its own. `BubbleRoot.tsx`, `ChipRoot.tsx`, `bubble/CommWindow.tsx`, `bubble/useBubbleCards.ts`, `stack.tsx` and `mock/stack.ts` use it. `stack.tsx` wraps each panel in `StackErrorBoundary`.
- Data: `useStackActions.ts` sends agentd `/desktop/sessions/seen`, `POST /approvals/:id/decision`, `/agent/interactions/:id/answer`, `/agent/interactions/:id/dismiss`, `/tasks/:id/accept|reject|continue`, `/agent/tasks/:id/accept|reject` and `/agent/jobs/:id/resume`; `useSeenReceipt.ts` sends `POST /commitments/:id/seen`; bridge `stack.decide`, `open.jumpToSession`, `open.revealInFinder`, `open.runInTerminal`, `files.pickFolder`, `clipboard.writeText`, `supervisor.restart`, `window.onPointer`, `window.setInteractiveRegions`, `window.openMain`; `data/reminders`.
- Tests: unit `seen-receipt`, `stack-reminders`, `use-hover`, `voice-hint-card`, `approval-session-stack`, `dangerous-approve`, `role-approval-order`, `error-page`.

### `ui/`

- Does: base components (`ui/index.ts`, such as `Btn`, `Dialog`, `Field`, `Menu`, `Select`, `Table`, `Tabs`, `Toast`). `ui/game` holds game-style parts; `ui/canvas` holds the canvas, nodes, wires, minimap and zoom bar; `ui/fx` holds `GlowLayer`, `MaskSweep`, `RadialFill`, `Stage3D` and motion; `ui/kit` holds the game sprites. It also has the hooks `useRegion`, `useControlled`, `useCountdown` and the fold block `Fold`.
- Entry: library, imported from `ui/index.ts`, `ui/game/index.ts`, `ui/canvas/index.ts` and `ui/fx/index.ts`. Most parts have a `<Name>.demos.tsx` that the catalog shows (builds other than `app`); `PageIssues`, `GridHatch`, `Slab` and `StateGlyph` have none.
- Data: calls neither agentd nor the bridge. `Fold` keeps its open state in sessionStorage `ef.fold:<page><id>`. `CharacterArt.tsx` sets `html[data-art]`, and `ui/kit/sprites.ts` sets `html[data-kit]`.
- Tests: unit `ui-controls`, `ui-overlays`, `region`, `pop`, `orbit-pad`, `canvas-geometry`, `canvas-interaction`, `game-kit`, `game-kit-css`, `game-stepper`, `kit-load`, `light-parts`, `shared-frame`, `toast-undo`, `settings-controls`, `catalog` (the catalog lists the `ui/game` demos); e2e `base-components`, `part-states`, `light-text`, `narrow-shared-ui`; `npm run check:parts`.

## Adding a page

`src/shell/registry.ts` collects `src/pages/*/route.ts` with `import.meta.glob`. A new page needs only its directory and an exported `route` (type `PageRoute`, see `src/shell/types.ts`): `id` equals the directory name, `path` is `/<id>`, plus `title` (the title; a page listed in `PAGE_NAME` in `src/shell/nav.ts` shows its `common:nav` name in the display language instead, see `pageTitle`), `en` (for ⌘K search only, never on screen), `order` and `component`, and optionally `icon`, `hotkey`, `nav: false` (URL only, kept out of the sidebar and ⌘K), `devOnly: true` (in the sidebar, ⌘K and the hotkeys only in developer mode), and `plugin` or `pluginsAny` (while its plug-in is off, the menus and ⌘K mark the page 已关闭 (off)); the page's demos go in `src/pages/<id>/demos.ts`, collected outside the `app` build only. No shared file changes.

## Component catalog

Development builds include `tests/fixtures/catalog/index.html#?c=<Name>&d=<demo>`. Omit `d` for all examples of the component. `window.__EF_CATALOG__` lists component and example names.

## Mock

The fake bridge's `agentd.request(method, path)` dispatches by method and path pattern (`:name` segments allowed) to handlers. The sources are, in order, the example endpoint in `src/bridge/fake/endpoints.ts` (`/health`) and `src/mock/*.ts`; a later registration of the same pattern overrides an earlier one.

To add a mock, create `src/mock/<page id>.ts` and export `routes: MockRoute[]`. `src/mock/index.ts` collects it with no change.

```ts
import type { MockRoute } from './types';
export const routes: MockRoute[] = [
  { method: 'GET', path: '/agent/runs/:id', handler: ({ params, query }) => ({ status: 200, body: { id: params.id } }) },
];
```

Shared mock data (`src/mock/fixtures/`):

- "Now" is fixed at 2026-10-29 14:32:10 local time (`NOW`). Times are local milliseconds, written with `at(h, m, s)`.
- Each fact is written once and derived elsewhere: `PENDING` (approvals, questions and reviews) is the one source for the overview, pending tasks and the desktop card stack.
- Pick single records with `pick(LIST, id)`, which throws when nothing matches.

## Bridge

- `getBridge()`: the native bridge when the shell injected `window.agenticComplex`, else the fake bridge.
- Native features come only through the bridge. Degrade by the capability bits in `bridge.capabilities` (such as `hotkeys` and `nativeFilePicker`), never by platform name; write no AppKit, macOS paths or WebKit-only APIs.

## Demo boundary

Demo code is `src/mock/**`, `src/bridge/fake/**`, `*.demos.ts(x)` and every file named `demos.ts` under `src/` (such as `src/pages/*/demos.ts` and `src/surfaces/stack/demos.ts`). Modules outside the boundary may not import modules inside it (static imports, `import type`, `import()` and `import.meta.glob` all count), so the bundle from `vite build --mode app` holds no demo data. Page clocks use `appNow()` from `src/bridge/clock.ts`; the fake bridge pins it to the fixtures' `NOW` when it loads.

`npm run check:boundary` checks this rule. Fixed exceptions live in `EXCEPTIONS` in `scripts/check-boundary.mjs` with their reasons; every other import across the boundary is listed as `file:line` and the script exits 1.

## Font licences

The UI bundles one font: HarmonyOS Sans SC (a variable font, wght 40–900), its file unmodified in `src/assets/fonts/harmonyos-sans/` and loaded by the `@font-face` in `src/design/base.css`; every `--ef-font-*` in `src/design/tokens.css` names it first, then falls back to PingFang SC and the system fonts. It is under the HarmonyOS Sans Fonts License Agreement, whose text is `public/licenses/HarmonyOS-Sans-LICENSE.txt` and ships with the build output. The font ships with the build and never loads from an online font service.

## Route contract

`npm --prefix web run check:routes` checks every method and path the web sends to agentd (the mock routes in `src/mock/*.ts`, and the literal paths of `agentd.request` and known wrappers in `src/`): each is in `protocol/ui-bridge/routes.json`, its class is not refused by the bridge, and the calling surface is in its `surfaces`. Any problem exits 1.
