# 网页 UI

[English](web-ui.en.md) · [文档索引](../README.md)

## 概览

`web/` 是 React + TypeScript 写的界面，跑在 [Electron 外壳](shell.md)的窗口里。它有两个入口：主窗口 `main.html` 和桌面浮层 `stack.html`。在 app 里，页面经外壳注入的原生桥 `window.agenticComplex` 调外壳和 agentd；在浏览器里打开时，页面用假桥和 `src/mock/` 的数据。构建产物装进 web-ui 组件。构建和测试命令见[开发](../development.md#网页)。

## 构建约束

- 发行构建用 PATH 上的 `node`（版本不低于 `web/package.json` 的 `engines.node`，现为 24.22.1）。先用 `tools/platform/npm_ci.py` 按 `package-lock.json` 装好 `node_modules`（锁文件、`package.json` 和 node 都没变就不重装），再 `vite build --mode app`，平铺出 `main.html`、`stack.html` 和 `assets/`（页面清单是 `release.py` 的 `WEB_PAGES`，门禁的 web-build 套件查同一份），装进 web-ui 组件的 `payload/ui/`。
- 产物里不能有 `data:font`：app 的 CSP 只许 `agentic-complex-ui:` 的字体，所以 `vite.config.ts` 设 `assetsInlineLimit: 0`，`tools/release/release.py` 构建后检查。

## URL 状态

主窗口是 hash 路由：`main.html#/<页面 id>?state=loading|empty|error&still=1&demo=<名>&theme=light|dark`。

- `useDemo()`（`src/shell/demo.ts`）读 `still` 和 `theme`；`state` 和 `demo` 只由假桥和 mock 数据读：每页的 `state=loading`、`empty` 扣住哪些请求，见 `src/bridge/fake/agentd.ts` 的 `PAGE_READS`。app 构建一个都不读。
- 减少动效：`src/design/reduceMotion.ts` 在系统要求时给 `<body>` 加 `data-reduce-motion`，外壳在设置打开时给主窗口和桌面面板（协作栏除外）的 `<html>` 加；样式和脚本只看这个属性，不写 `prefers-reduced-motion`。
- `still=1`：`src/design/reduceMotion.ts` 给 `<body>` 加 `data-reduce-motion`，动画立即结束（`base.css`）；假桥的 feed 不推事件。
- 主题默认跟随系统：`src/shell/useSystemTheme.ts` 读 `prefers-color-scheme`（设置里的应用主题经 Electron `nativeTheme` 改变它），主窗口和桌面浮层都写 `<html data-theme>`。`theme=light|dark` 只给截图和调试用，优先于系统。

## 界面规则

- 外观跟随游戏和已通过的设计稿。字号、颜色、间距、圆角和阴影取 `src/design/tokens.css` 的令牌（在 `tokens.json` 里改），部件取 `src/ui`；设计稿上量到的值照用，不凑固定的档位。
- 主题跟随系统深浅，没有默认深色。
- 英文标签用 Title Case。
- 键盘焦点环是 `base.css` 里的一条双线（`--ef-focus`：深色底黄色，浅色底墨色），底色两种主题都一样的部件只改这个变量。
- 贴图：零件只有一套外观，就是游戏贴图的外观。形状、尺寸和颜色写在基本规则里；引用 `url('/game-ui/kit/<名字>.png')` 的声明写在 `:global(html[data-kit])` 下，带贴图的构建里 `<html>` 有这个属性。没有贴图的构建（包括公开版）里零件是平面方块。图标都由 `Icon` 画：每个名字在 `ui/iconPaths.ts` 有一张自己画的 24 格图标，`ui/iconSprites.ts` 里的那些在带贴图的构建里改画游戏的原图标（`/game-ui/icon/<名字>.png`）；功能的图标名写在 `protocol/plugins/plugins.json` 的 `icon`。要着色的单色贴图用 `mask` 加颜色令牌。
- 游戏件贴图：白色模板在页面同源的 `game-ui/kit/` 下。带 `game-ui/` 时，外壳交出页面前给 `<html>` 加 `data-kit`；浏览器里的预览由 `vite.config.ts` 加。没有贴图时部件是平面方块。

## 文字用量

- 说明句每块最多 1 行、不超过 30 字，只写会改变用户决定的信息；界面行为的说明放进 InfoTip（ⓘ）。
- 不上屏：issue 编号、「未核实」「需新增」「需要后端」、内部字段名、中英双语标签。缺数据显示「—」，旁边的 ⓘ 提示「后台服务暂未提供」。
- 空状态是一行原因加一个动作；空图表不画坐标轴。同一视图里同一事实只出现一次。
- 原始报告三段式（`features/trace/RawFold`）：不超过 3 行的摘要，然后是图或表，最后是折叠的原文（CodeBlock，预览不超过 20 行，带「全部 N 行」）。JSON 渲染成键值表；日志的级别菜单写出错误和警告各有几条。

## 界面语言

- 界面有简体中文、English、日本語三种。设置 › 通用 › 界面语言（config.json `ui_language`）可选一种，或跟随系统：取系统首选语言里第一个本应用支持的语言，任何中文都按简体中文，都不支持时用英文。回复语言为「跟随对话」时，角色回复从它开始，后台的固定提示（提醒、用量提醒等）也用它。
- 屏幕上的文字，包括外壳的菜单、对话框和通知，都在 `protocol/i18n/<zh-Hans|en|ja>/<命名空间>.json`，一个区域一个命名空间，以 zh-Hans 为源。`npm run i18n:types` 生成 `protocol/i18n/resources.d.ts`，键名写错或漏传 `{{占位}}` 时 `tsc` 报错。
- 页面用 `useTranslation('<命名空间>')` 或 `i18next.t('<命名空间>:<键>')` 取文字，不在模块加载时填表。一句话是一个带占位的键，不拼片段。英文复数用 `_one`/`_other` 加 `count`。日期和数字用 `intlLocale()`（`src/i18n.ts`）格式化。
- 页面起始语言取 URL 的 `lang=zh-Hans|en|ja`（截图和测试用），否则取外壳的语言。之后的切换经桥的 `onLanguage` 到达：`src/i18n.ts` 载入该语言的文字，切换后写 `<html lang>`；`src/shell/LanguageRoot.tsx` 随之重挂整页，React Query 重新读取外壳和 agentd 发来的文字。

## 检查

- `npm run check` 核对三语资源的键、占位符和生成类型，再运行 TypeScript 检查，最后用 knip 查没人用的导出，用 jscpd 查重复代码。
- `npm run e2e:smoke` 逐个打开含 `route.ts` 的页面，检查主内容可见、非空且无页面错误。
- 单测使用 `tests/unit/dom.ts` 的 `isDisabled` 判断控件是否禁用，覆盖原生 `disabled` 与 `aria-disabled`。

## 目录

```
main.html  stack.html        两个入口：主窗口；桌面浮层（透明底）
src/
  main.tsx  stack.tsx       两个入口的挂载脚本
  design/   tokens.json（令牌唯一来源） gen-tokens.ts  tokens.css（生成物，提交，不要手改） base.css
  bridge/   protocol.ts（桥接口和能力位，全部类型从这里导出） fake/（假桥） index.ts（getBridge） agentd.ts（agentd 请求）
  mock/     mock 端点模块，一般一页一个 <id>.ts，多页共用的端点在 shared.ts；types.ts 是类型
  shell/    布局、命令栏、路由、⌘K 面板、useDemo、页面注册表
  pages/    <id>/route.ts + Page.tsx：home overview chat tasks inbox memory character features diag settings onboarding（mmd、trace 两个目录没有 route.ts，是被「角色」「诊断」引用的模块，不是页面）
  surfaces/ desktop/（各桌面面板的根组件：bubble dock chip mood cmd console camera photo annotate title grant cards dance downloads collab visitor；快捷轮盘在 cmd/ring）
  guide/    页面导览
  i18n.ts  i18n/  locales/  显示语言的切换和各语言的资源块
  assets/   fonts/（随包的字体）
  data/     跨页共享的 agentd 查询
  ui/       基础组件
  charts/   图表
  features/ 跨页复合件：approval character codex error files fix help kernel markdown message observe task trace usage
  domain/   状态联合类型、实体类型和时间格式等
  mock/fixtures/  共享的 mock 数据
tests/      unit/（vitest）  e2e/（Playwright）
scripts/    i18n.mjs  i18n-types.mjs  route-contract.ts
```

## 模块速查

按目录顺序，每个模块四行：作用、入口、数据、测试。代码路径相对 `web/src/`，`scripts/` 相对 `web/`。单测名指 `web/tests/unit/<名>.test.ts(x)`，e2e 名指 `web/tests/e2e/<名>.spec.ts`。`e2e:smoke` 指 `npm run e2e:smoke`，它打开每个带 `route.ts` 的页面。

### `scripts/`

- 作用：网页的检查脚本。`i18n.mjs` 核对三语资源。`i18n-types.mjs` 生成 `resources.d.ts`，网页和外壳每次类型检查前都会运行它，这个文件不进 git。`route-contract.ts` 查网页发给 agentd 的路由。
- 入口：`web/package.json` 的 `check`、`check:unused`、`check:dup`、`check:routes`、`i18n:types`。
- 数据：读 `src/**`、`protocol/i18n/`、`protocol/errors/errors.json`（`i18n.mjs` 用它核对 `errors` 命名空间）和 `protocol/ui-bridge/routes.json`。
- 测试：无。

### `bridge/`

- 作用：通往外壳和 agentd 的唯一入口。`protocol.ts` 是桥的类型和能力位。`agentd.ts` 包装 agentd 请求。`agentd-routes.generated.ts` 是生成的请求和回复类型。各区域有带类型的辅助函数。`fake/` 是假桥。
- 入口：`main.tsx` 和 `stack.tsx` 先调 `loadFakeBridge()`。之后各处用 `bridge/index.ts` 的 `getBridge()`：有 `window.agenticComplex` 就用原生桥，否则用假桥。
- 数据：`protocol/tools/gen_routes.py` 从 `agent/agentd/route_registry.py` 生成路由表，也生成 `protocol/ui-bridge/routes.json`。假桥在 `bridge/fake/agentd.ts` 分发请求，示例端点 `/health` 在 `mock/shared.ts`。页面时钟是 `bridge/clock.ts` 的 `appNow()`。
- 测试：单测 `agentd-calls`、`bridge-shared-streams`、`platform-text`、`wire-fixtures`；`npm run check:routes`。

### `charts/`

- 作用：图表组件 `LineChart`、`NodeChain`。内部件有比例尺（`scale.ts`）和 `useWidth`。
- 入口：库，从 `charts/index.ts` 导入。`useWidth` 只在模块内部使用。
- 数据：只用 props。
- 测试：无。

### `data/`

- 作用：跨页共享的 agentd 查询和 React Query 配置。agentd 恢复后重读失败的查询，换角色后重读，访问权限变化时重置。
- 入口：库。`main.tsx` 调 `createQueryClient`、`refetchFailedWhenAgentdUp`、`rereadOnCharacterSwitch`、`followSettings`。
- 数据：agentd `/feed`、`/blacklist`、`/conversations`、`/diag/state`、`/episodes`、`/memory`、`/release-mail`、`/work` 等；桥 `app.info`、`app.onRuntime`、`character.list`、`feed.subscribe`、`guide.state`、`guide.mark`、`settings.*`。
- 测试：单测 `agentd-up-refetch`、`query-client-offline`、`character-switch-reread`、`runtime-query`、`runTools`、`release-mail-data`、`shared-reads-fresh`、`kept-error`。

### `design/`

- 作用：设计令牌和全局 CSS。`tokens.json` 是来源，`gen-tokens.ts` 生成 `tokens.css`（提交，不手改）。`base.css` 用 `@font-face` 引入 HarmonyOS Sans。另有 `keyboardFocus.ts`、`reduceMotion.ts`、`gameClips.generated.ts` 和 `moodFrames.generated.ts`。
- 入口：`main.tsx` 和 `stack.tsx` 最先导入 `tokens.css` 和 `base.css`。`npm run gen:tokens` 重新生成 `tokens.css`。
- 数据：只有静态文件。
- 测试：`fx-idle` 导入 `gameClips.generated.ts`。

### `domain/`

- 作用：共享的领域层：状态联合类型、实体类型、线上格式适配（`adapt/`、`wire/`）、时间和数字格式、错误和回复失败的文字、语音状态、待处理项和日程。
- 入口：库，从 `domain/index.ts` 导入。
- 数据：不发请求。适配器对应 agentd 的返回形状，如 `/attention/summary`、`/character/runtime`、`/trace/turns`、`/approvals`、`/agent/interactions`。`voiceReasons.generated.ts` 是生成的。
- 测试：单测 `domain`、`domain-adapt`、`request-bodies`。

### `features/approval/`

- 作用：审批卡和提问卡：`ApprovalCard`、`DiffPreview`、`QuestionBox` 和危险规则的文字。
- 入口：库，从 `features/approval/index.ts` 导入。发请求的 `decide.ts` 不在 `index.ts` 里，要单独导入；`pages/tasks/actions.ts` 和 `useOverviewActions.ts` 导入它。桌面的状态列和气泡、对话页、任务页、每日简报和主页使用这个模块。
- 数据：`decide.ts` 发 `POST /approvals/:id/decision` 和 `POST /agent/interactions/:id/answer`。角色无法接着做时，agentd 保留回答：问题带着 `answer.error` 回到 `pending`，`QuestionBox` 显示原因和「继续」，点「继续」会再次发送保留的回答。
- 测试：单测 `approval-session`、`dangerous-approve`、`question-one-tap`、`features-decision`；e2e `today`、`task-detail`。

### `features/character/`

- 作用：角色和舞蹈的复合件，如 `ImportRun`、`MotionEditDialog`、`MotionFigure`、`PlayBar`、`Transport`、`ViewCube`、`Volume` 和歌词 `DanceLyrics`，以及钩子，如 `useDances`、`useHerNow`、`useHostCharacter`、`useImportState`、`useMotionLibrary`、`usePreview`。换角色在 `switchCharacter.ts`，文字表在 `labels.ts`，模型转换在 `conversion.ts`。
- 入口：库，没有 `index.ts`。页面直接导入各文件，如 `pages/mmd`、`pages/home`。
- 数据：agentd `/characters/:id/motion-figures`（`figures.ts`）、`/desktop/presence`（`useHerNow.ts`）；桥 `character.import`、`character.switchTo`、`character.listImportedMotions`、`character.removeMotion`、`character.renameMotion`、`avatar.controlAction`、`avatar.onActionProgress`、`avatar.preview.*`、`dances.get`、`dances.change`、`dances.onChange`、`mmd.onBake`、`feed.subscribe`、`capabilities.avatar`；`data/roster`、`data/runtimeSnapshot`、`data/settings`。
- 测试：单测 `character-preview`、`model-import`、`action-transport`、`character-page`、`dance-bar`、`dance-shelf`、`mmd-page`。

### `features/codex/`

- 作用：应用内手册的数据和视图。它读 `docs/manual`（排障条目在 `docs/manual/trouble/`）、`docs/guides`、`docs/notices` 和 `protocol/plugins/plugins.generated.mts`。视图是 `MarkdownView`，网站链接在 `site.ts` 和 `links.ts`。
- 入口：库，直接导入各文件（`data.ts`、`showcase.ts`、`notices.ts`、`MarkdownView.tsx`、`links.ts`、`site.ts`）：`features/help`、`pages/features`、`shell/CmdPalette.tsx`、`data/releaseMail.ts`、`pages/inbox`。
- 数据：构建时导入 `docs/` 的文件（Markdown 用 `?raw`，图片在 `docs/images`）和 `protocol/ids.json`。不调 agentd，也不调桥。
- 测试：单测 `markdown-view`、`manual`、`help-panel`。

### `features/error/`

- 作用：共享的错误提示 `ErrorNotice`。
- 入口：库，从 `features/error/index.ts` 导入。
- 数据：不调 agentd，也不调桥。
- 测试：单测 `error-notice`。

### `features/files/`

- 作用：她做出的文件在各处的共用部件：图标 `FileGlyph`；`useFileKeys` 给出点击（打开）、右键菜单（打开、在文件夹中显示、复制路径、退回上一版）和退回前的确认。
- 入口：库，从 `features/files/index.ts` 导入。任务页的 `Artifacts.tsx` 和对话页的 `ReplyFiles.tsx` 用它。
- 数据：agentd `POST /agent/artifacts/revert`；桥 `open.artifact`、`open.revealInFinder`、`clipboard.writeText`。
- 测试：单测 `chat-files`、`task-detail`。

### `features/fix/`

- 作用：修复按钮和它们的操作：`FixCard.tsx` 的按钮行 `FixActions` 和操作表 `OPS`，以及 `appOps.ts` 的 `APP_OPS`；`PageReads.tsx` 在页面上方说明 agentd 未连接或哪些内容读取失败。
- 入口：库。`features/fix/index.ts` 导出 `FixCard.tsx` 和 `PageReads.tsx`。`appOps.ts` 要按路径导入：`features/error/ErrorNotice.tsx` 用它。
- 数据：agentd `POST /voice/test`、`POST /model/test`；错误表 `protocol/errors/errors.json`；桥 `app.action`；`data/runtimeSnapshot`。
- 测试：单测 `fix-card`、`page-reads`。

### `features/help/`

- 作用：「公告」窗。它在当前页上方显示公告、手册和报错的处理办法。
- 入口：外壳的 `CmdPalette.tsx`、设置分组 `Dailies.tsx` 和 `Kernel.tsx`、`pages/home/Page.tsx`、`pages/features/Detail.tsx`、`features/message/GuideActions.tsx` 调 `help/open.ts` 的 `openHelp` 打开它。外壳的 `Layout.tsx` 监听 `OPEN_HELP` 事件，懒加载并挂上 `HelpPanel`。对话页和角色语音页用 `TroubleLink` 从一条失败打开对应的排障文章。
- 数据：agentd `/say`（`ManualTab.tsx`）；桥 `logs.errors`、`open.url`；`data/releaseMail`。
- 测试：单测 `help-panel`；e2e `help-panel`。

### `features/kernel.ts`

- 作用：`kernelBreak` 和 `kernelFix`，算出内核停在哪一步和修复命令。
- 入口：库。设置页的 `groups/Kernel.tsx`、`groups/KernelModels.tsx`、`groups/EngineState.tsx`、`useKernelActions.ts` 和对话页的 `useChatData.ts` 使用它。
- 数据：不调 agentd，也不调桥。
- 测试：单测 `settings-model`。

### `features/labelTable.ts`

- 作用：`labelTable()` 是模块级的文字表。每次查表时才取值，所以跟随显示语言。
- 入口：辅助模块。`features/approval`、`features/character`、`features/error` 和角色、诊断、MMD、设置页的文字表导入它。
- 数据：无。
- 测试：没有单测直接导入它。

### `features/markdown/`

- 作用：全应用唯一的 Markdown 解析和绘制。`parse.ts` 把文字变成数据，`Markdown.tsx` 按每处给的样式画出来，公式由 `Formula.tsx` 画。
- 公式：认 `$$…$$`、`\[…\]`（独立成行，可跨行）、`\(…\)`（可跨行）、`$…$`（同一行内，两个 `$` 的内侧不是空格）和 ` ```math ` 代码块，都不跨空行；代码里的不认，`\$` 是字面的 `$`。金额（`$5 和 $10`）、环境变量（`$HOME/$PATH`）、两个词以上的英文句子，和一个词或中文、日文后面又有全角句读（`，。、；：！？`）的也不当公式，所以单独一个 `$` 最多让后面的字等到这样的句读；回复还在写时，金额后面跟着一个词，或一个词后面跟着 `.`、`,`、`/`，也马上显示。粗体、斜体、删除线、链接文字和表格单元格里的公式保持完整，不管里面有什么符号。agentd 在 `brain/markers.py` 按同样的写法认公式，只有两种不认：只含希腊字母或数学符号的 `$$…$$`（`$$α+β$$`），和紧挨着斜体收尾 `_` 的 `$…$`：`voice/clauses.py` 跳过它，`MarkerStream` 照原样留着里面的方括号和圆括号，不当链接。两边用同一张表 `protocol/voice/formula-cases.json` 测。
- 公式用 KaTeX（`katex.ts`）画，第一条公式出现时才加载它的代码、样式和字体（只打包 woff2）。CSP 不许 `style` 属性，所以 KaTeX 写的那几个改成在节点上设。写错、超过 4000 个字符或展开不完的公式显示原文，别的照常；不认识的命令显示它的名字。独立成行的公式和行内太宽的一段在自己那一块里横向滚动。回复还在写时，没收尾的公式先不显示，结束时还没收尾就显示原文。选中后复制得到 LaTeX 原文，读屏读 KaTeX 的 MathML。
- 入口：库，直接导入各文件：`features/message`（对话、气泡）和 `features/codex/MarkdownView.tsx`（手册、公告、信箱）。
- 数据：无。
- 测试：单测 `chat-messages-rich`、`markdown-view`、`formula`；`tests/e2e/formula.spec.ts` 在应用的 CSP 下画公式。

### `features/message/`

- 作用：消息的富文本：`MessageText`、`MessageCode`、`GuideActions`、`LinkConfirm`。对话页、任务页和桌面气泡共用。
- 入口：库。`features/message/index.ts` 只导出 `MessageText` 和 `messageBlocks`；`GuideActions`、`LinkConfirm` 的 `LinkCard` 和 `MessageImage` 要按路径导入。
- 数据：agentd `/say`、`POST /settings/undo`（`GuideActions.tsx`）；桥 `clipboard.writeText`、`open.url`。
- 测试：单测 `chat-messages-rich`、`help-panel`。

### `features/observe/`

- 作用：对观察记录的动作：删除片段、排除应用、更正当前活动、驳回任务猜测、清除上下文。
- 入口：库，按路径导入。`pages/overview`（`DayTimeline.tsx`、`useBriefs.ts`）、`pages/memory`（`NowGuess.tsx`）和 `pages/trace`（`steps.ts`）使用它。
- 数据：agentd `/task-understanding`、`POST /task-understanding/:id/reject`、`/blacklist`、`/context/activity`、`DELETE /context/items/:type`、`DELETE /episodes/:id`；`data/accessReset`、`data/blacklist`、`data/diag`、`data/memory`。
- 测试：单测 `observe-actions`。

### `features/task/`

- 作用：任务复合件：`NoteBox` 和 `StopConfirm`。
- 入口：库，从 `features/task/index.ts` 导入。
- 数据：不调 agentd，也不调桥。
- 测试：没有单独的。

### `features/trace/`

- 作用：`CodeBlock` 和 `RawFold`，即原始报告三段式：摘要、图或表、折叠的原文。
- 入口：库，从 `features/trace/index.ts` 导入。
- 数据：桥 `clipboard.writeText`。
- 测试：没有单独的。

### `features/usage/`

- 作用：组件负载条。它取两次 `supervisor.usage` 读数，按应用部件分出 CPU、内存和 GPU。`ComponentsLoad.tsx` 导出钩子 `useLoad` 和视图 `LoadPanel`。
- 入口：库。设置页的 `LoadStrip.tsx`、`groups/Components.tsx` 和诊断页的 `LoadStrip.tsx`、`Overview.tsx`、`status.ts`、`useProcSamples.ts` 使用它。
- 数据：桥 `supervisor.usage`。
- 测试：单测 `components-load`。

### `guide/`

- 作用：页面导览。`tours.ts` 的步骤指向 `data-guide` 锚点。`engine.ts` 算下一步、卡片位置和键名。`GuideLayer`、`GuideRun` 画导览。`narrate.ts` 用她的声音读导览台词。
- 入口：`shell/Layout.tsx` 挂 `GuideLayer`。`features/help/ManualTab.tsx`、`features/help/HelpPanel.tsx`、`features/message/GuideActions.tsx` 和 `pages/features/Detail.tsx` 也使用它。
- 数据：桥 `guide.state`、`guide.mark`、`app.runtime`、`settings.read`、`desktop.onState`、`feed.subscribe`；agentd `/capabilities`、`/characters/:id/voice`、`/characters/:id/voice/breeze`、`/characters/:id/binding`、`/voice/preview`（`narrate.ts`）；`data/roster`。
- 测试：单测 `guide`、`guide-narrate`、`manual`；e2e `guide` 打开每个导览的每一步。

### `i18n.ts`、`i18n/`、`locales/`

- 作用：显示语言的切换。文字在 `protocol/i18n/<zh-Hans|en|ja>/<命名空间>.json`。`locales/<语言>.ts` 把一种语言打成一个代码块。`i18n.ts` 定起始语言（URL 的 `lang=`），提供 `intlLocale()`，并跟随外壳的切换（桥的 `onLanguage`）。`i18n/unmask.ts` 把遮蔽标记换成显示语言。
- 入口：`main.tsx` 和 `stack.tsx` 导入 `i18n.ts`。语言变化时 `shell/LanguageRoot.tsx` 重挂整页。
- 数据：设置项 `ui_language` 经外壳传来。不调 agentd。
- 测试：单测 `i18n-language`、`settings-i18n-keys`、`unmask`、`pronoun`；`npm run check`。`npm run i18n:types` 重新生成 `protocol/i18n/resources.d.ts`。

### `mock/`

- 作用：只给浏览器演示用的数据。多数 `mock/*.ts` 导出 `routes: MockRoute[]`，`index.ts` 用 `m.routes ?? []` 收集。不导出 `routes` 的文件（如 `types.ts`、`respond.ts`、`runtime.ts`、`plugins.ts`）放辅助代码或共享数据。`mock/fixtures/` 有固定的 `NOW`、`PENDING` 和 `pick()`。
- 入口：没有 `window.agenticComplex` 时经假桥加载。演示边界把它挡在 `vite build --mode app` 的包外。
- 数据：它本身就是数据。每条路由必须在 `protocol/ui-bridge/routes.json` 里。
- 测试：单测 `wire-fixtures`；`npm run check:routes`。

### `pages/character/`（角色）

- 作用：角色名册、外观和服装、角色包导入、动作、动作生成、视频动捕、语音、人设、设置和 MMD 面板。动作编排（`graph/`）有两个视图，共用一份改动和撤销（`MotionGraph.tsx`）：打开时是「场合」（`SceneView.tsx`：场合清单、一个场合的动作、选动作、舞台），「接线图」（`WiringView.tsx`：片段库、画布、时间轴、检视、检查）点开才建。
- 入口：`main.html#/character`；`order` 15。MMD 面板挂 `pages/mmd` 的 `MmdPage`。
- 数据：agentd `/work`、`/motions/library`（`api.ts`）、`/character/runtime`（`PackageImport.tsx`）；每个角色的 `/characters/:id/binding`（`PersonaPane.tsx`）、`/characters/:id/mod-settings`（`modSettingsTable.ts`）、`/characters/:id/voice`（`VoicePane.tsx`）、`/characters/:id/voice/breeze` 和 `/characters/:id/voice/references`（`BreezeVoice.tsx`）、`/characters/:id/profile`（`Operator.tsx`）、`/characters/:id/update`（`UpdateCard.tsx`）、`/characters/:id/motion-graph` 和 `/characters/:id/motion-graph/fits`（`graph/graph.ts`）、`/behavior/motion_edits`（`MotionGraph.tsx`）；`/components`（`GenerateTry.tsx`、`MocapTry.tsx`）；桥 `avatar.*`、`character.*`、`mocap.*`、`files.pickFile`、`settings.save`、`settings.onChange`（`ModSettings.tsx`：用鼠标脱下或穿回一件后重读开关）、`services.read`、`supervisor.restart`、`app.action`、`app.runtime`；`data/characterSwitch`、`data/memory`、`data/roster`、`data/runtimeSnapshot`、`data/settings`、`data/speaker`。
- 测试：单测 `character-*`（`character-switch-reread` 除外，它不导入本页）、`char-*`、`motion-*`、`her-motions`、`head-strip`、`mocap`、`mod-settings`、`model-import`、`outfit-import`、`package-import`、`update-card`；e2e `character-chain`、`nav`、`small-window`；`e2e:smoke`。

### `pages/chat/`（对话）

- 作用：话题列表、消息流、输入框和旁支回复。
- 入口：`main.html#/chat`；`order` 20。`pluginsAny` 是 `light_ai`，经 `Gate.tsx` 的 `ChatGate` 打开。
- 数据：agentd `/state`、`/chat/prewarm`、`/work`、`/conversations`、`/agent/scopes`、`/agent/runs`、`/agent/interactions`、`/trace/turns?turn_id=…`（`useTurnData.ts`，只查没有文字的回答是否真的结束）、`/approvals`、`/history`（`ConvList.tsx` 的搜索）、`/feed`，`/model/settings` 经 `pages/settings/api.ts` 的 `MODELS_QUERY`；桥 `feed.subscribe`、`files.pickFile`、`files.release`、`clipboard.writeText`、`character.switchTo`、`desktop.dictate`、`desktop.onState`、`app.onRuntime`；同源的 `game-ui/emotes/emotes.json`（`data/emotes.ts`）；localStorage `ef.chat.seenTurns.<id>`（`useChatData.ts`）。
- 测试：单测 `chat-*`（`chat-messages-rich` 除外，它测 `features/message`）；e2e `chat`、`guide`；`e2e:smoke`。

### `pages/diag/`（诊断）

- 作用：页签「总览」（每个服务和功能一条设备牌）「发言与用量」「错误」（按服务分组），以及复制诊断信息和重启，所有人都能用；`?item=` 标出一条，`?item=usage` 打开「发言与用量」，`?turn=` 打开那一轮的错误。开发者模式下多出页签「对话轮次」「日志」和内部数字。
- 覆盖：`coverage.ts` 的 `PROCESS_ROW`、`SERVICE_ROW`、`PLUGIN_ROW` 写明每个进程、外置服务和插件归哪一行，少写一个就编译不过；`services.ts` 算出各行的状态。
- 入口：`main.html#/diag`；`order` 110，`devOnly`。它挂 `pages/trace` 的 `TraceView`。
- 数据：agentd `/diag/state`、`/diag/mood`、`/proactive/stats`、`/trace/turns`、`/trace/turns/:id`、`/capabilities`、`/plugins`、`/motion/settings`、`/mocap/health`（只问已经在运行的服务）、`/live/state`、`POST /voice/reset`；桥 `diag.subscribe`、`supervisor.state`、`supervisor.usage`、`supervisor.restart`、`avatar.onStats`、`avatar.details`、`avatar.setVisible`、`permissions.status`、`app.info`、`logs.errors`、`app.onRuntime`、`clipboard.writeText`；`data/runtimeSnapshot`、`data/diag`、`data/roster`、`data/runtime`。
- 测试：单测 `diag-*`；e2e `light-text`、`overflow-guard`、`small-window`；`e2e:smoke`。

### `pages/features/`（功能）

- 作用：所有插件画成一棵科技树：位置由 `graph.ts` 按窗口大小算出，前置条件用连线表示，`plugins.json` 的 `works_with`（配合使用）在指到或选中时用虚线表示；旁边是详情，窗口窄时盖住整页，也可以展开。拖开的卡片存在 localStorage `ef.features.moved`，「精简 / 详细」存在 `ef.features.text`。
- 入口：`main.html#/features`；`order` 75。
- 数据：agentd `POST /plugins`、`POST /plugins/install`、`POST /plugins/install/:token`、`PUT /plugins/:id`、`DELETE /plugins/:id`；`/character/runtime` 经 `pages/settings`（`SettingsBody`、`useSettings`）；插件表经 `shell/pluginTable.ts` 读 `/plugins`；桥 `desktop.onState`、`logs.sources`、`files.pickFile`、`files.pickFolder`。
- 测试：单测 `feature-graph`、`features-detail`、`features-user-plugins`、`power-pages`；e2e `keyboard`；`e2e:smoke`。

### `pages/home/`（主页）

- 作用：游戏式的手表菜单：她的状态、第一条审批、待处理数、通往主要页面的大按键、动作和页面按键、时钟条和横幅。
- 入口：`main.html#/home`；`order` 5。
- 数据：第一条审批和待处理数来自 `data/overview`（`/agent/snapshot`），审批经 `features/approval/useOverviewActions` 决定；当前应用每 5 秒读一次 `/diag/state?block=context`（`data/diag`，「屏幕感知」关着或她被隐藏时不读，也不显示）；她在做什么和心情先读一次 `/desktop/presence`，之后由 `/feed` 的 `presence` 事件更新（`features/character/useHerNow`，和状态列同一份数据、同一套文字，角色页也用它）；桥 `desktop.onState`、`feed.subscribe`、`app.action`、`avatar.setVisible`、`capabilities.avatar`；`data/diag`、`data/guide`、`data/messages`、`data/releaseMail`、`data/roster`、`data/runtime`、`data/runtimeSnapshot`、`data/settings`。
- 测试：单测 `home`、`home-list`、`home-onboarding-fixes`、`fx-idle`；e2e `home`、`today`、`inbox`；`e2e:smoke`。

### `pages/inbox/`（信箱）

- 作用：游戏式的信箱，两栏。「消息」是 agentd 最近 20 条通知和她写给用户的信（信不计入 20 条）；「更新」里每个应用版本一封信，内容来自 GitHub 发行说明，`notes.ts` 按 `<!-- lang:… -->` 标记取界面语言的那一段。
- 入口：`main.html#/inbox`；`order` 78，没有快捷键。
- 数据：经 `data/messages.ts` 读 agentd `/desktop/inbox`、`/desktop/inbox/read` 和 `feed.subscribe`（主页的信封和「Agentic Complex 菜单」也用它）；经 `data/releaseMail.ts` 的 `useReleaseMail` 读 agentd `/release-mail`、`/release-mail/sync`、`/release-mail/read`，用桥 `app.info` 定当前版本；桥 `app.action`、`clipboard.writeText`、`open.url`。
- 测试：单测 `inbox-page`、`inbox-notes`、`home`、`release-mail-data`；e2e `inbox`；`e2e:smoke`。

### `pages/memory/`（记忆）

- 作用：页签「档案」「项目」「回顾」。没有指定时打开第一个所属插件已开启的：`light_ai`、`daily_brief`、`screen_awareness`。
- 入口：`main.html#/memory`；`order` 30。`pluginsAny` 是 `light_ai`、`daily_brief`、`screen_awareness`。
- 数据：agentd `/memory`、`/memory/projects`、`/memory/sessions`、`/memory/paused`、`/memory/export`、`/memory/runs`、`/memory/facts`、`/episodes`、`/observation/sources`；桥 `feed.subscribe`、`files.saveAgentdExport`、`settings.onChange`；`data/accessReset`、`data/episodes`、`data/memory`、`data/roster`。
- 测试：单测 `memory-page`、`power-shell-pages`、`home-list`；e2e `light-text`、`guide`；`e2e:smoke`。

### `pages/mmd/`

- 作用：角色页的舞蹈页，做成播放器：左边是舞台预览（`Page.tsx`），中间是列表（`Shelf.tsx`：舞蹈库、收藏、自建列表和播放队列），底部是播放条（`Deck.tsx`）。
- 底：`Backdrop.tsx` 画光带和圆环。它挂进 `pages/character/Page.tsx` 给的 `ground`，在预览层下面；页面用 `PageHeaderSlot` 的 `dark` 让顶栏跟着变深。进度条上的波形由 `Wave.tsx` 按 `MmdDetail.lanes.loudness` 画，播放位置附近随音乐起伏。`useTimeView.ts` 管进度条显示哪一段；放大时 `Lanes.tsx` 在波形上面画时间、口型和其余表情。
- 播放：桌面放的是播放队列（`dances.play`），页面跟着桌面放到的那支走；桌面没在放时，上一支、下一支和一支放完后的接续在预览里按队列走，队列为空就按舞蹈库走。
- 画面和镜头：列表上方切到「画面」（`LookPanel.tsx`，行取自设置页的 `SettingRows`）或「镜头」（`CameraPanel.tsx`），打开时才挂上。`StageKeys.tsx` 是舞台下方的取景键，`stageView.ts` 算现在是哪个取景、哪一边，和要存的机位。
- 入口：没有 `route.ts`。`pages/character/Page.tsx` 挂 `MmdPage`，URL 是 `main.html#/character?pane=mmd`。
- 数据：桥 `mmd.list`、`mmd.detail`、`mmd.dropScan`、`mmd.scan`、`mmd.importScan`、`mmd.stopImport`、`mmd.pickMedia`、`mmd.pickStage`、`mmd.setMedia`、`mmd.rename`、`mmd.remove`、`mmd.restore`、`mmd.onBake`、`mmd.pickScanFile`、`mmd.pickScanStage`、`dances.*`、`avatar.controlAction`、`avatar.onActionProgress`、`avatar.preview.*`；`data/roster`、`data/settings`。
- 测试：单测 `mmd-page`、`mmd-import`、`action-transport`；e2e 用 `character?pane=mmd` 打开它：`light-text`、`overflow-guard`、`small-window`、`keyboard`。

### `pages/onboarding/`（首次设置）

- 作用：首次设置窗口打开的页。每一行保存的值和设置页相同。
- 入口：首次设置窗口打开 `main.html#/onboarding`；`order` 90，`nav: false`。
- 数据：agentd `/character/runtime`、`/character/local-kernels`（`useGuideSettings.ts`）；经 `pages/settings/api.ts` 读 `/model/settings`、存 `PUT /character/runtime`、发 `POST /model/test`，并用设置页的 `useSettingsModel`；桥 `onboarding.*`、`settings.read`、`settings.save`、`permissions.*`、`services.read`、`services.save`、`app.action`、`app.onRuntime`、`desktop.onState`；`data/diag`。
- 测试：单测 `onboarding-page`、`home-onboarding-fixes`；e2e `onboarding`；`e2e:smoke`。

### `pages/overview/`（每日简报）

- 作用：类似屏幕使用时间的统计页，分一天、7 天、30 天。URL 带 `range=` 和 `date=`。页内嵌入每日简报和片段时间线。
- 入口：`main.html#/overview`；`order` 10。不属于任何插件；`daily_brief` 只管写出的简报那一块，关着时那里是开启它的键。
- 数据：agentd `/brief/day`、`/brief/range`、`/memory/sessions`、`/attention/summary`、`/observation/briefs`、`DELETE /observation/briefs/:id`（`useBriefs.ts`）、`GET /episodes/:id/evidence`；桥 `feed.subscribe`；`data/diag`、`data/episodes`、`data/memory`、`data/overview`、`data/settings`。
- 测试：单测 `overview-page`、`overview-wiring`、`briefs`、`episode-sheet`、`today`；e2e `overview`、`today`、`command-palette`、`nav`、`shell-appearance`；`e2e:smoke`。

### `pages/settings/`（设置）

- 作用：分组的设置行，每组是 `groups/` 下的一个文件（如 `General`、`Model`、`Kernel`、`Speak`、`Services`、`Keys`、`Components`、`Data`、`About`）。页面有搜索、底栏和游戏式的方向键光标；每行一改就保存。
- 入口：`main.html#/settings`；`order` 80。
- 数据：多数 agentd 请求经 `pages/settings/api.ts`，如 `/character/runtime`、`/live/*`、`/model/settings`、`/model/catalog`、`/motion/settings`、`/mocap/settings`、`/dailies`、`/dailies/run`（`groups/Dailies.tsx`，有游戏在跑时每 2 秒只读 `/dailies/run`，有一个结束就重读 `/dailies`）；其余由 `groups/Components.tsx`、`groups/BreezeModels.tsx`（下载进度由 `/feed` 的 `voice_download` 事件更新）、`groups/WebAccess.tsx`、`groups/SpeakService.tsx`、`groups/General.tsx`、`firstUse.tsx` 和 `model.ts` 自己发；负载读数经 `features/usage`（桥 `supervisor.usage`）；桥 `settings.*`、`services.*`、`components.*`、`permissions.*`、`app.*`、`avatar.*`、`guide.*`、`open.*`、`diag.subscribe`、`feed.subscribe`、`clipboard.writeText`、`supervisor.restart`、`files.pickFile`、`files.pickFolder`、`desktop.action`、`desktop.onState`、`capabilities.*`；localStorage `ef.settings.voiceRunMode`（`groups/Services.tsx`）；`data/accessReset`、`data/blacklist`、`data/diag`、`data/runtime`、`data/runtimeSnapshot`、`data/settings`。
- 测试：单测 `settings-*`（`settings-controls` 除外，它测 `ui/`）、`char-settings-*`、`speak-when`、`kernel-background`、`live-screen`、`dailies`、`model-hooks`；e2e `settings`；`e2e:smoke`。

### `pages/tasks/`（任务）

- 作用：页签「进行中」「会话」「定时」「历史记录」。左边是列表，右边是详情，底栏放动作。URL 带 `tab=`、`sel=`。「会话」（`tab=sessions`）只在 `coding_sessions` 打开时有，列用户自己开的 Claude Code、Codex 会话（`codingSessions.ts`、`SessionDetail.tsx`）；会话离开列表，它的内容也从缓存里清掉。
- 入口：`main.html#/tasks`；`order` 40。`pluginsAny` 是 `light_ai`、`coding_sessions`，经 `Gate.tsx` 的 `TasksGate` 打开。
- 数据：agentd `/sessions`、`/sessions/:id/lines`、`/coding-sessions`、`/coding-sessions/:id`（`?before=` 读更早的部分）、`/desktop/sessions/seen`、`/agent/artifacts/revert`、`/work`、`/timed`、`/agent/scopes`、`/feed`；每个任务读 `/work/:id/steps`（`useTasksData.ts`）；动作发 `/work/:id/send|stop|opened`、`/agent/interactions/:id/dismiss`（`actions.ts`）；桥 `feed.subscribe`、`app.action`、`clipboard.writeText`、`open.artifact`、`open.jumpToSession`、`open.revealInFinder`；`data/accessReset`、`data/conversations`、`data/keptError`、`data/runTools`、`data/tasksBase`。
- 测试：单测 `tasks-drafts`、`tasks-load`、`tasks-model`、`tasks-wiring`、`task-detail`、`schedules`、`plugin-off`；e2e `task-detail`、`coding-task-done`；`e2e:smoke`。

### `pages/trace/`

- 作用：诊断页的「对话轮次」「日志」页签。
- 入口：没有 `route.ts`。`pages/diag/Page.tsx` 挂 `TraceView`。
- 数据：agentd `/trace/turns`、`/trace/turns/:id?with_text=1`、`/agent/runs/:id/items`（`trace/data.ts`）；进行中的一轮随 `pages/diag` 的 `useDiagStream` 和 `/feed` 的 `agent_item` 事件重读；桥 `feed.subscribe`、`logs.sources`、`logs.read`、`app.info`、`app.action`、`clipboard.writeText`；`data/conversations`。
- 测试：单测 `log-poll`、`log-report`、`trace-page`；e2e 用 `diag?tab=turns|logs` 打开它：`light-text`、`overflow-guard`。

### `shell/`

- 作用：主窗口的框架：布局、命令栏、底栏、⌘K 面板、hash 路由（TanStack Router）、页面注册表、导航和页标题、演示参数 `useDemo`、提示条、快捷键、插件开关、开发者模式、系统主题、`LanguageRoot`、`ErrorPage` 和 `ComputerUseBanner`。
- 入口：`main.html` 加载 `main.tsx`，它调 `shell/router.ts` 的 `createAppRouter()`。`shell/registry.ts` 用 `import.meta.glob` 收集 `pages/*/route.ts`。
- 数据：agentd `/work`、`/sessions`、`/memory`、`/conversations`（⌘K 搜索），`/observation/quiet`、`/character/runtime`、`/capabilities`、`/say`、`/work/:id/stop`、`POST /plugins/:id/actions/:action`（⌘K 动作），`/capabilities`（`Layout.tsx`，结果交给 `plugins.ts`；免打扰变化时，它让 `/diag/state` 和各页的观察记录重读），`/plugins`（`pluginTable.ts`）；桥 `window.onRoute`、`desktop.onState`、`desktop.action`、`desktop.dictate`、`app.look`、`app.lookTarget`、`app.openQuickInput`、`app.onRuntime`、`app.errorReports`、`app.errorReportsTold`、`character.importState`、`computerUse.*`、`avatar.stopSpeech`、`clipboard.writeText`；设置 `dev_mode`（`shell/devMode.ts`）；URL 参数见「URL 状态」。
- 测试：单测 `shell-chrome`、`shell-live-state`、`command-palette-shell`、`layout`、`error-page`、`native-route`、`computer-use-banner`；e2e `nav`、`command-palette`、`shell-appearance`。

### `surfaces/desktop/`：各面板

每个桌面面板由原生按 hash 加载：`stack.html#/<名>`。`stack.tsx` 的 `ROOTS` 表只懒加载该面板的 `<Name>Root.tsx`。

#### `annotate`

- 作用：她在别的应用窗口上画的标注：框、圈、箭头、标签、指针、线、弧、路径、笔迹、高亮、手、便签、草图、动手前的倒计时圈（种类表在 `protocol/ui-bridge/annotations.mts`）。只有关闭按钮接收点击；她操作时的标注没有关闭按钮，不接收任何点击。桌面协作里她的点击画成圈，拖动画成从起点到终点的箭头；她和她的单位先到起点，拖完到终点；箭头、起点和终点都按屏幕位置算，拖动带走或改变窗口时不跟着动；鼠标指针在拖动的起点按下，再移到终点。目标不在前台窗口里（程序坞、菜单、弹层、桌面、另一个窗口）时也按屏幕位置算：她看过去，她的单位也去，但不会为它走路；目标在另一块屏幕上时她只看。连续操作快于画一笔的时间时，标注直接以画完的样子出现。画在某个窗口上的标注，位置（说明文字看文字的位置）有一半被前面的窗口盖住时不画，让开后再出现；这个窗口被滚动时，不论是她滚的还是用户滚的，画在内容上的标注都撤下。她操作时的标注不受这两条影响。样式由 agentd 随 `annotations` 事件给出：角色的墨迹（`ink`，她的每一步只画目标下面一笔）、鼠标指针（`cursor`，设置 `act_marks`，`MarkCursor.tsx`）或普通线条。
- 入口：`stack.html#/annotate`，`AnnotateRoot.tsx`。
- 数据：桥 `annotate.onState`、`annotate.dismiss`、`desktop.notice`；笔刷在 `inkBrush.ts`。
- 测试：单测 `annotate`、`annotate-steps`、`ink-brush`。

#### `bubble`

- 作用：她头边的气泡：审批纸卡、她的话或想法、通知条（提醒、失败、结果、用量、语音提示）。一次按优先级显示一件。她的话由 `bubble/Talk.tsx` 一个组件画：短的一句是小气泡，放不下、连着第二句或回复时，同一个元素展开成对话窗；对话记录在 `bubble/useTalkLog.ts`，窗的部件是 `ui/game/CommFloat`。快速输入在同一处打开。
- 入口：`stack.html#/bubble`，`BubbleRoot.tsx`；子目录 `bubble/`。
- 数据：agentd `/desktop/inbox/unread`、`/feed`、`/turn/cancel`、`/feedback`、`/say`、`/chat/prewarm`、`/agent/scopes`、`/character/runtime`、`POST /timed/:id/seen`（提醒卡显示时）、`POST /approvals/:id/decision` 和 `POST /agent/interactions/:id/answer`（`bubble/useStackActions.ts`）；`/desktop/presence` 由原生经桥 `desktop.onPresence` 推来（`hooks/usePresence`）；桥 `desktop.onCommand`、`desktop.say`、`desktop.action`、`desktop.drop`（文件拖到对话窗上，外壳当作拖到她身上处理）、`feed.subscribe`、`files.pickFolder`、`stack.collapse`、`stack.decide`、`window.onPointer`、`window.takeKey`、`window.releaseKey`、`window.openMain`、`avatar.stopSpeech`、`character.list`；`data/reminders`、`data/runtime`。
- 测试：单测 `bubble`、`quick-input-voice`、`selection-actions`；e2e `bubble`、`command-ring`、`shell-appearance`、`desktop-panels`。

#### `camera`

- 作用：调整全身 / 调整半身。在她身上拖动、滚轮或捏合；面板上有视角方块、预设、「水平」「俯仰」「镜头缩放」滑块，下面一组是「角色大小」「地面高度」和它们的「恢复默认」（半身时另有自己的几行），最后是「取消」「完成」。「取消」撤销这次打开后的全部改动。
- 入口：`stack.html#/camera`，`CameraRoot.tsx`。
- 数据：桥 `camera.*`、`camera.onState`；布局在 `resizeLayout.ts`。不调 agentd。
- 测试：单测 `camera-overlay`。

#### `cards`

- 作用：和角色打牌。桌上的 HUD，二十一点（`TwentyOneTable`：手牌扇面、座位、结算、商店和遗物报告）和斗地主（`LandlordTable`）各一套。部件在 `surfaces/desktop/cards/` 和 `GameCard.tsx`。选牌、玩家信息、教程和离场确认打开时，模糊加在被盖住的那一层（`data-veil`），不用弹窗自己的 `backdrop-filter`；那一层的牌同时停止流光（`cards/cardLayers.ts` 的 `CardsStill`）。
- 入口：`stack.html#/cards`，`CardsRoot.tsx`。
- 数据：agentd `/play/table`（开桌）、`/play/landlord/start`、`/play/landlord/act`、`/play/blackjack`（读当前对局，两种都用它）、`/play/blackjack/start`、`/play/blackjack/act`、`/play/blackjack/leave`、`/play/blackjack/shop`（`cards/api.ts`）；每一步的播报来自 `/feed`；桥 `cards.onSeat`、`feed.subscribe`、`settings.read`、`settings.onChange`（`cards/sound.ts`）、`character.list`（她的名字、头像和立绘）；`data/runtimeSnapshot`、`data/speaker`。
- 测试：单测 `cards-overlay`、`card-sound`；e2e `cards-rainbow`。

#### `chip`

- 作用：她身边的状态列。最上面是她的脸，表示心情、思考、忙和睡着，悬停提示写她在做什么、免打扰、静音、专注、后台任务、手上任务的名字和第几步、显卡负载，有任务时点它打开任务页；下面是正在进行的事，最多三个标记，按 `tags/presence.ts` 的 `columnOf` 里 `going` 的先后排，放不下的写成最后一个标记旁的「+N」，编程智能体的标记点开它的会话，专注的秒表点一下加 5 分钟（`bridge/agentd.ts` 的 `extendFocus`）；再是等用户处理的图标，录音、协作、一起看三种一直显示的标记，和她看屏幕时的眼睛：不管是读了一次屏、工具在看、在识图还是她自己在看，都只有一只，鼠标不在她身上也显示。正在进行的事取自 agentd 快照的 `role`（她的任务、工具种类 `tool_kind`、后台任务；身体动作里只有看屏幕有图标，坐、走、喝茶、打牌这些用户看她就知道）、`agents`（在工作的编程智能体）、`tasks`（没有任务记录的功能）、`focus`、`dailies`（每个游戏的日常做到第几项），和外壳状态的 `playback`、`downloads`。加一个工具或功能时，在 `desktop_presence.py` 给它一个种类，再在 `presence.ts` 给它图形和文字；种类列在 `desktop-presence.json`，少一个就编译不过。断开时显示插头，点它打开「诊断」页（正在恢复时不可点）。
- 入口：`stack.html#/chip`，`ChipRoot.tsx`。
- 数据：agentd `POST /focus/extend`；桥 `window.onPointer`、`window.setContentSize`、`window.openMain`、`open.jumpToSession`、`desktop.action`、`desktop.notice`、`desktop.onState`（`useDesktopState`）；`watchStack`（`bridge/stackWatch.ts`）读 agentd `/stack` 和桥 `stack.onCards`、`feed.subscribe`，给出录音标记和读屏时的眼睛；`useComm`、`usePlans` 也用 `feed.subscribe`；共用钩子 `usePresence` 收桥 `desktop.onPresence`；插件开关来自 `shell/plugins` 的 `usePlugins`。
- 测试：单测 `status-chip`、`mood-plan`；e2e `desktop-panels`。

#### `cmd`

- 作用：她的快捷轮盘，由原生命令打开和关闭。子目录 `cmd/ring`（`RingSlot`、`QuietCustom`）、`cmd/input`（`QuickInput`、附件、选区）和 `cmd/actions.ts`。「Agentic Complex 菜单」是另一个面板。
- 入口：`stack.html#/cmd`，`CmdRoot.tsx`。
- 数据：agentd `/character/runtime`、`POST /plugins/:id/actions/:action`（`cmd/input/QuickInput.tsx`；输入的话经桥 `desktop.say` 发出）、`PUT /observation/quiet` 和 `POST /watch/stop`（`cmd/ring/run.ts`）；`/desktop/presence` 由原生经桥 `desktop.onPresence` 推来（`hooks/usePresence`，`CmdRoot.tsx` 和 `cmd/input/QuickInput.tsx` 调用）；桥 `desktop.onCommand`、`desktop.action`、`desktop.say`、`desktop.dictate`、`desktop.notice`、`avatar.actions`、`avatar.playAction`、`mmd.list`、`dances.get`、`dances.play`、`window.close`、`window.onVisibility`、`window.openMain`。
- 测试：单测 `command-ring`、`quick-input-*`、`watch-together`、`window-attachment`；e2e `command-ring`。

#### `console`

- 作用：菜单栏图标下的「Agentic Complex 菜单」，自己是一个面板，由原生命令打开和关闭。内容在 `cmd/console`（`ConsoleSlot`、`Tiles`、`Parts`、`model`），信箱里的消息来自 `data/messages.ts`。
- 入口：`stack.html#/console`，`ConsoleRoot.tsx`。
- 数据：agentd `/desktop/inbox/read`、`/desktop/inbox`、`/stack`、`/sessions`（在自己的应用里等待的会话的名字）；`/desktop/presence` 由原生经桥 `desktop.onPresence` 推来（`hooks/usePresence`）；桥 `feed.subscribe`、`character.list`、`desktop.action`、`open.jumpToSession`、`window.close`、`window.onVisibility`、`window.openMain`；`data/runtimeSnapshot`。
- 测试：单测 `console-nav`。

#### `dock`

- 作用：她胸前的悬停按钮：「对话」「说话」（按住或点按录音）、「看屏幕」。实时协作开着时，第三个按钮改为「协作栏」（`desktop.action('collaborate', 'focus')`）。`dock.side` 为 `split` 时，按钮分两列排在她两侧。她跳舞时不出现。按钮不压住气泡里能点的东西：气泡先抬到按钮上方；抬不够时，按钮全放到她另一侧；另一侧也放不下就不打开（`common/desktop-layout.ts` 的 `clearBubble`）。
- 入口：`stack.html#/dock`，`DockRoot.tsx`。
- 数据：桥 `desktop.action`、`desktop.notice`、`window.openMain`；钩子 `useDesktopState`、`usePresence`、`useRegions`。文件里不直接调 agentd。
- 测试：单测 `dock`；e2e `desktop-panels`。

#### `downloads`

- 作用：屏幕右下角的下载小窗：应用更新、组件和语音模型的进度、速度、「取消」和结果。列哪些由外壳的 `common/downloads.ts` 定；有程序全屏或首次设置开着时窗口不出现。
- 入口：`stack.html#/downloads`，`DownloadsRoot.tsx`。
- 数据：桥 `downloads.*`、`app.action('install_update')`、`window.openMain`；钩子 `useRegions`。文件里不直接调 agentd。
- 测试：单测 `downloads-root`；外壳 `downloads`。

#### `collab`

- 作用：协作栏：输入框、麦克风、等你点的卡片和她的回答。状态都在外壳的 `stream/bar.ts`，页面只画它给的整份状态，把高度和接收点击的区域报回去。她操作时页面缩成一小条，写着她在哪个阶段；一个阶段满 5 秒（`WAIT_MS`），改写在等什么和等了几秒，秒数由页面从 `since` 算。倒数、再按一次 Esc 的提示和没提交成功的提示占着这一行时，不写阶段。这一行从一开始就留出最长那句等待的宽度，小条不随阶段变宽变窄。她因为缺权限或没开电脑操作停下时，那句话旁边有「去设置」；这台电脑上没有对应的设置页时不显示（`hasSettingsFor`）。读屏软件最多每 2 秒听到一次新的阶段，不报秒数。窗口是透明的，指针不在卡片上时点击穿过去；她要操作的控件在卡片下面时，`stream/panel.ts` 立即让点击穿过、把窗口移开，操作结束后移回。
- 入口：`stack.html#/collab`，`CollabBar.tsx`。它在自己的会话里打开，语言写在地址里。
- 数据：只有 `window.collaboration`（`protocol/ui-bridge/collaboration.mts`）：`onView` 收状态，`act` 报用户做了什么；没有 `window.agenticComplex`，不调 agentd。
- 测试：`app/electron/test/collaboration-panel.test.ts`（隐藏窗口里的真页面）、`collaboration-bar.test.ts`（规则）；单测 `collab-bar`（阶段、秒数、「去设置」）。

#### `grant`

- 作用：拖进系统设置。系统设置窗口下方的一张卡，带应用图标，用户把图标拖进隐私列表。
- 入口：`stack.html#/grant`，`GrantRoot.tsx`。
- 数据：桥 `grant.onState`、`grant.drag`、`grant.close`。
- 测试：没有直接的单测；外壳一侧在 `app/electron/test/grant-guide.test.ts`。

#### `mood`

- 作用：头顶气泡，一个表情在她头顶出现几秒。不接收指针。
- 入口：`stack.html#/mood`，`MoodRoot.tsx`。
- 数据：桥 `feed.subscribe`（`mood` 事件）、`window.setContentSize`、`desktop.onState`、`hooks/useAnchor`；帧在 `design/moodFrames.generated`。
- 测试：单测 `mood-bubble`。

#### `dance`

- 作用：她在桌面上跳舞时屏幕底部的播放条、播放列表（`DancePanel.tsx`）和歌词。
- 入口：`stack.html#/dance`，`DanceRoot.tsx`。
- 数据：桥 `dance.*`、`dances.*`、`mmd.*`、`avatar.onActionProgress`、`avatar.controlAction`、`avatar.stopAction`、`window.setContentSize`、`window.takeKey`。不调 agentd。
- 测试：单测 `dance-bar`、`dance-shelf`。

#### `photo`

- 作用：拍照。她旁边一张深色面板：姿势（自动和她此刻能摆的）、滤镜、大小（1、1.5、2 倍）、存到哪个文件夹、快门、上次的结果（已保存和像素数，可复制或在文件管理器里显示；或失败原因）和「关闭」。关闭时外壳把姿势和滤镜还原。
- 入口：`stack.html#/photo`，`PhotoRoot.tsx`。
- 数据：桥 `photo.onState`、`photo.pose`、`photo.filter`、`photo.folder`、`photo.capture`、`photo.copy`、`photo.reveal`、`photo.close`。不调 agentd。
- 测试：单测 `photo-overlay`。

#### `water`

- 作用：射流无人机。整页是瞄准区：无人机跟着指针，按住左键喷水，上方只有一个关闭按钮。水是否落在她身上由外壳按她的轮廓判断，页面每报一个落点，外壳的回答只算在那个落点的水上；喷了多久也由外壳累计，渲染器据此让她变湿和躲闪。
- 入口：`stack.html#/water`，`WaterRoot.tsx`；子目录 `water/`（`scene.ts` 管水流和无人机的运动，`hover.ts` 定无人机停在哪，`drone.ts` 画模型，`effects.ts` 画水，`sound.ts` 放声音）。
- 数据：桥 `water.onState`、`water.spray`、`water.close`、`settings.read`。不调 agentd。
- 测试：单测 `water-root`、`water-scene`、`water-sound`、`water-hover`；外壳 `water-overlay.test.ts`。

#### `title`

- 作用：换角色时，用游戏的大区域标题样式显示新角色的名字。不接收指针，不调任何接口。
- 入口：`stack.html#/title?name=…&en=…`，`TitleRoot.tsx`。
- 数据：只读 URL 参数，不用桥。
- 测试：单测 `title-entry`。

#### `visitor`

- 作用：来串门的小龙。它从屏幕一侧跳进来，待 14 秒后跳走，点它就立刻走。
- 入口：`stack.html#/visitor`，`VisitorRoot.tsx`。
- 数据：桥 `visitor.onState`、`visitor.gone`；钩子 `useRegions`。不调 agentd。
- 测试：没有直接的单测；外壳一侧在 `app/electron/test/visitor.test.ts`。

#### 共用代码

- 作用：各桌面面板共用的代码：`hooks/`（如 `useAnchor`、`useDesktopState`、`usePresence`、`useRegions`、`useContentSize`）、`tags/`、`comm/`（她的话的 `commReducer`、`useComm`、`Subtitle`）、`DeskPanel`、`StackErrorBoundary`（`stack.tsx` 用它包住每个面板）、`gl.ts`、`inkBrush.ts`、`resizeLayout.ts`、`reason.ts`。
- 入口：没有入口，由各 `*Root.tsx` 导入。
- 数据：不直接调 agentd。`hooks/usePresence.ts` 收原生转来的 `/desktop/presence`（桥 `desktop.onPresence`），`tags/usePlans.ts` 和 `comm/useComm.ts` 收 `/feed`（桥 `feed.subscribe`）；桥 `window.onAnchor`、`window.setInteractiveRegions`、`window.setContentSize`、`window.openMain`、`desktop.onState`、`desktop.onPresence`、`desktop.onCommand`、`feed.subscribe`；`data/runtimeSnapshot`。
- 测试：单测 `use-regions`、`ink-brush`；e2e `desktop-panels` 检查交互区域和内容尺寸。

### `ui/`

- 作用：基础组件（`ui/index.ts`，如 `Btn`、`Dialog`、`Field`、`Menu`、`Select`、`Table`、`Tabs`、`Toast`）。子目录 `ui/game` 是游戏式部件，`ui/canvas` 是画布、节点、连线、图例、小地图和缩放条，`ui/fx` 是动效。另有钩子 `useRegion`、`useCountdown` 和折叠块 `Fold`。只有一个页面用的部件写在那个页面的目录里。
- 入口：库，从 `ui/index.ts`、`ui/game/index.ts`、`ui/canvas/index.ts`、`ui/fx/index.ts` 导入。
- 数据：不调 agentd，也不调桥。`Fold` 把展开状态存在 sessionStorage `ef.fold:<页面><id>`。
- 测试：单测 `ui-controls`、`ui-overlays`、`region`、`orbit-pad`、`canvas-interaction`、`game-kit`、`shared-frame`、`settings-controls`；e2e `light-text`；`npm run check`。

## 加页面

`src/shell/registry.ts` 用 `import.meta.glob` 收集 `src/pages/*/route.ts`。新页面要两处：在 `protocol/ui-bridge/pages.mts` 的 `PAGES` 加一行（顺序、快捷键、所属插件、是否只在开发者模式出现等，字段见 `Page`；网页和 Electron 菜单都读它），再建目录并导出 `route = pageRoute(id, component)`（`src/shell/types.ts`），`id` 等于目录名。名字写在三种语言的 `common:nav`。

## mock

假桥的 `agentd.request(method, path)` 按 method 和 path 模式（支持 `:name` 段）分发到处理函数。来源是 `src/mock/*.ts`；同一模式后注册的覆盖先注册的。

加 mock：新建 `src/mock/<页面 id>.ts`，导出 `routes: MockRoute[]`。`src/mock/index.ts` 自动收集，不用改。

```ts
import type { MockRoute } from './types';
export const routes: MockRoute[] = [
  { method: 'GET', path: '/agent/runs/:id', handler: ({ params, query }) => ({ status: 200, body: { id: params.id } }) },
];
```

共享的 mock 数据（`src/mock/fixtures/`）：

- 「现在」固定在 2026-10-29 14:32:10 本地时间（`NOW`）。时间都是本地时间的毫秒数，用 `at(h, m, s)` 写。
- 同一事实只写一处，别处派生：审批和提问写在 `wire/work.ts` 的 `WIRE_APPROVALS`、`WIRE_INTERACTIONS`，总览和任务的端点直接返回它们，桌面卡片栈用的 `PENDING` 由它们派生。
- 取单条用 `pick(LIST, id)`，找不到时抛错。

## 桥

- `getBridge()`：外壳注入了 `window.agenticComplex` 就用原生桥，否则用假桥。
- 原生能力只经桥拿。按 `bridge.capabilities` 的能力位降级（如 `filesOrFolderPicker`、`computerUse`），不按平台名分支；不写 AppKit、macOS 路径或 WebKit 专有接口。

## 演示边界

演示代码是 `src/mock/**`、`src/bridge/fake/**` 和名为 `demo*` 或 `*Demo*` 的文件（`src/shell/demo.ts` 除外）。`vite build --mode app` 的包里不许有它们：`vite.config.ts` 的 `no-sample-data` 插件遇到一个就让构建失败，并打印它的路径。页面时钟用 `src/bridge/clock.ts` 的 `appNow()`，假桥加载时把它钉在 fixtures 的 `NOW`。

## 字体许可

界面的文字只打包一种字体（公式另用 KaTeX 自带的字体，见 `features/markdown/`）：HarmonyOS Sans SC（可变字体，wght 40–900），文件原样放在 `src/assets/fonts/harmonyos-sans/`，由 `src/design/base.css` 的 `@font-face` 引入；`src/design/tokens.css` 的 `--ef-font-*` 先用它，再退到 PingFang SC 和系统字体；`--ef-font-mono`（代码、命令、改动对比、日志、路径和 id）先用系统自带的等宽字体（Menlo、Consolas），其中的中文仍用 HarmonyOS Sans SC。日语界面例外：`base.css` 让假名、汉字和全角符号先用系统的日文字体（Hiragino Sans、Yu Gothic UI、Meiryo，合称 `EF Japanese`）。许可是 HarmonyOS Sans Fonts License Agreement，原文是 `public/licenses/HarmonyOS-Sans-LICENSE.txt`，随构建产物一起发布。字体随构建打包，不走在线字体服务。

## 路由契约

`npm --prefix web run check:routes` 检查网页发给 agentd 的每个「方法 + 路径」（`src/` 里 `agentd.request` 和把路径转交给它的函数，以及 mock 路由）：桥接受这个路径，它在 `protocol/ui-bridge/routes.json` 里，执行到这个调用的每个面板都在 `surfaces` 里。读不出的路径和没有面板执行到的调用也算问题。有任何问题时以 1 退出。
