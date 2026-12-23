# 网页 UI

[English](web-ui.en.md) · [文档索引](../README.md)

## 概览

`web/` 是 React + TypeScript 写的界面，跑在 [Electron 外壳](shell.md)的窗口里。它有两个入口：控制面板 `main.html` 和桌面浮层 `stack.html`。在 app 里，页面经外壳注入的原生桥 `window.agenticComplex` 调外壳和 agentd；在浏览器里打开时，页面用假桥和 `src/mock/` 的数据。构建产物装进 web-ui 组件。构建和测试命令见[开发](../development.md#网页)。

## 构建约束

- 发行构建用 PATH 上的 `node`（主版本 ≥ 24）。每次先 `npm ci --ignore-scripts --prefer-offline`（按 `package-lock.json` 重装 `node_modules`），再 `vite build --mode app`，平铺出 `main.html`、`stack.html` 和 `assets/`（页面清单是 `release.py` 的 `WEB_PAGES`，门禁的 web-build 套件查同一份），装进 web-ui 组件的 `payload/ui/`。
- 产物里不能有 `data:font`：app 的 CSP 只许 `agentic-complex-ui:` 的字体，所以 `vite.config.ts` 设 `assetsInlineLimit: 0`，`tools/release/release.py` 构建后检查。

## URL 状态

主窗口是 hash 路由：`main.html#/<页面 id>?state=loading|empty|error&still=1&demo=<名>&theme=light|dark`。

- `useDemo()`（`src/shell/demo.ts`）读这 4 个参数，各页用它切演示状态。
- `still=1`：页面布局（`src/shell/Layout.tsx`）给 `<html>` 加 `still` 类冻结动画；假桥的 feed 不推事件。
- 主题默认跟随系统：`src/shell/useSystemTheme.ts` 读 `prefers-color-scheme`（设置里的应用主题经 Electron `nativeTheme` 改变它），主窗口和桌面浮层都写 `<html data-theme>`。`theme=light|dark` 只给截图和调试用，优先于系统。
- `demo=palette` 打开 ⌘K 搜索。
- 各页在 `src/pages/<id>/demos.ts` 中声明可供预览的状态名称和 URL 参数。

## 界面规则

- 主题跟随系统深浅，没有默认深色。两套主题各只有 4 级面色 `canvas / base / raised / overlay`，各配一个 `-fg`。
- 字号只用角色令牌（`font: var(--ef-t-…)`）：H1 18/26/600（页头，每页 1 个）、H2 15/22/600、H3 13/20/600 后接 [n]、正文 14/22、行标题 14/20/500、表格 13/20（数字 tnum 右对齐）、元信息 12/18 text-2、数字和键帽 11/14（只能是数字或拉丁字母）、等宽 12/18，大数字用数字字体（`--ef-font-num`，每页最多 2 处）。中文不小于 12px，任何文字不小于 11px；text-3 只给禁用和占位。
- 英文标签用 Title Case；只有模块根标题（如 `// SETTINGS`）全大写；中文字距 0。
- 间距只用 4 / 8 / 12 / 16 / 24 / 32 / 48：页边距 24，区块之间 32，区块内 16，行内 12，控件之间 8；2、6、20、40、64 只留给描边和图表内部。
- 面板直角、1px `line-subtle` 描边、不嵌套。阴影只给浮层（对话框、菜单、提示、下拉、桌面浮层），页内一律用描边。
- `#FFF100`（`--ef-accent`）只做主按钮、页签选中和焦点环；每个视图最多 1 个黄色主按钮。按钮是胶囊形，其余面板直角。
- 贴图：装饰贴图只写在 `:global(html[data-art])` 下，引用 `url('/art/common/<key>.png')`。`src/ui/CharacterArt.tsx` 在 app 带美术目录时给 `<html>` 加 `data-art`；没有美术的构建（包括公开版）显示 CSS 替身。要着色的单色贴图用 `mask` 加颜色令牌。
- 游戏件贴图：白色模板在页面同源的 `game-ui/kit/` 下。`src/ui/kit/sprites.ts` 只在 app 里加载 `game-ui/kit/mission_icon.png`，加载成功就给 `<html>` 加 `data-kit`。只有 `src/ui/**` 能写 `html[data-kit]` 和 `/game-ui/kit/`，页面只经 ui 部件用贴图；没有贴图时部件用自己的 CSS 画法。

## 文字用量

- 说明句每块最多 1 行、不超过 30 字，只写会改变用户决定的信息；界面行为的说明放进 InfoTip（ⓘ）。
- 不上屏：issue 编号、「未核实」「需新增」「需要后端」、内部字段名、中英双语标签。缺数据显示「—」，悬停提示「后台暂不提供」。
- 空状态是一行原因加一个动作；空图表不画坐标轴。同一视图里同一事实只出现一次。
- 原始报告三段式（`features/trace/RawFold`）：不超过 3 行的摘要，然后是图或表，最后是折叠的原文（CodeBlock，预览不超过 20 行，带「全部 N 行」）。JSON 渲染成键值表；日志先显示各级别的条数。

## 界面语言

- 界面有简体中文、English、日本語三种。设置 › 通用 › 界面语言（config.json `ui_language`）可选一种，或跟随系统：取系统首选语言里第一个本应用支持的语言，任何中文都按简体中文，都不支持时用英文。回复语言为「跟随对话」时，角色回复从它开始，后台的固定提示（提醒、用量提醒等）也用它。
- 屏幕上的文字，包括外壳的菜单、对话框和通知，都在 `protocol/i18n/<zh-Hans|en|ja>/<命名空间>.json`，一个区域一个命名空间，以 zh-Hans 为源。`npm run i18n:types` 生成 `protocol/i18n/resources.d.ts`，键名写错或漏传 `{{占位}}` 时 `tsc` 报错。
- 页面用 `useTranslation('<命名空间>')` 或 `i18next.t('<命名空间>:<键>')` 取文字，不在模块加载时填表。一句话是一个带占位的键，不拼片段。英文复数用 `_one`/`_other` 加 `count`。日期和数字用 `intlLocale()`（`src/i18n.ts`）格式化。
- 页面起始语言取 URL 的 `lang=zh-Hans|en|ja`（截图和测试用），否则取外壳的语言。之后的切换以 `<html lang>` 到达（预加载设置）；`src/shell/LanguageRoot.tsx` 随之重挂整页，React Query 重新读取外壳和 agentd 发来的文字。

## 检查

- `npm run check` 核对三语资源的键、占位符和生成类型，再运行 TypeScript 检查，最后运行 `scripts/check-shared-parts.mjs --strict`：页面样式自己画了共享件（按键、行、对话框、页签、标题、标签、卡片）时以 1 退出，例外写在 `scripts/check-shared-parts.exceptions.json`。
- `npm run e2e:smoke` 逐个打开含 `route.ts` 的页面，检查主内容可见、非空且无页面错误。设置 `EF_SHOTS=1` 可保存截图。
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
  pages/    <id>/route.ts + Page.tsx：home overview chat tasks inbox memory character features diag settings onboarding（mmd、observe、pipeline、trace 四个目录没有 route.ts，是被「角色」「总览」「记忆」「诊断」引用的模块，不是页面）
  surfaces/ stack/（浮层卡片栈） desktop/（各桌面面板的根组件：bubble dock chip cmd console camera resize photo annotate title grant cards；命令环在 cmd/ring）
  guide/    页面导览
  i18n.ts  i18n/  locales/  显示语言的切换和各语言的资源块
  assets/   fonts/（随包的字体）
  data/     跨页共享的 agentd 查询
  ui/       基础组件
  charts/   图表
  features/ 跨页复合件：approval character codex delivery error fix help kernel message task trace usage
  domain/   状态联合类型、实体类型和时间格式等
  mock/fixtures/  共享的 mock 数据
tests/      unit/（vitest）  e2e/（Playwright）  fixtures/catalog/（只给测试的组件目录挂载页）
scripts/    i18n.mjs  check-boundary.mjs  check-shared-parts.mjs  route-contract.ts
```

## 模块速查

按目录顺序，每个模块四行：作用、入口、数据、测试。代码路径相对 `web/src/`，`scripts/` 相对 `web/`。单测名指 `web/tests/unit/<名>.test.ts(x)`，e2e 名指 `web/tests/e2e/<名>.spec.ts`。「组件目录」指 `tests/fixtures/catalog/index.html`。`e2e:smoke` 指 `npm run e2e:smoke`，它打开每个带 `route.ts` 的页面。

### `scripts/`

- 作用：网页的检查脚本。`i18n.mjs` 核对三语资源，加 `--write` 时生成 `resources.d.ts`。`check-boundary.mjs` 查演示边界。`check-shared-parts.mjs` 查页面样式自己画的共享件。`route-contract.ts` 查网页发给 agentd 的路由。
- 入口：`web/package.json` 的 `check`、`check:boundary`、`check:parts`、`check:routes`、`i18n:types`。`vite.config.ts` 用 `check-boundary.mjs` 的 `inside()` 判断演示模块。
- 数据：读 `src/**`、`protocol/i18n/`、`protocol/errors/errors.json`（`i18n.mjs` 用它核对 `errors` 命名空间）、`protocol/ui-bridge/routes.json` 和 `check-shared-parts.exceptions.json`。
- 测试：单测 `check-boundary`、`check-shared-parts`、`route-contract`、`i18n-check`。

### `bridge/`

- 作用：通往外壳和 agentd 的唯一入口。`protocol.ts` 是桥的类型和能力位。`agentd.ts` 包装 agentd 请求。`agentd-routes.generated.ts` 是生成的路由表。各区域有带类型的辅助函数。`fake/` 是假桥。
- 入口：`main.tsx` 和 `stack.tsx` 先调 `loadFakeBridge()`。之后各处用 `bridge/index.ts` 的 `getBridge()`：有 `window.agenticComplex` 就用原生桥，否则用假桥。
- 数据：`protocol/tools/gen_routes.py` 从 `agent/agentd/route_registry.py` 生成路由表，也生成 `protocol/ui-bridge/routes.json`。假桥在 `bridge/fake/agentd.ts` 分发请求，示例端点在 `bridge/fake/endpoints.ts`。页面时钟是 `bridge/clock.ts` 的 `appNow()`。
- 测试：单测 `agentd-calls`、`agentd-routes`、`agentd-connection`、`agentd-errors`、`bridge-shared-streams`、`platform-text`、`fake-character-import`、`wire-fixtures`；`npm run check:routes`。

### `charts/`

- 作用：图表组件 `BracketMeter`、`ChartBox`、`ChartState`、`LineChart`、`NodeChain`。内部件有表格切换（`ChartTable.tsx`）、形状标记（`StateMark.tsx`）和比例尺，另有 `useWidth`。
- 入口：库，从 `charts/index.ts` 导入。`useWidth` 不在 `index.ts` 里，`pages/diag` 从 `charts/useWidth` 直接导入。
- 数据：只用 props。
- 测试：单测 `linechart-marks`；组件目录里的 `*.demos.tsx`。

### `data/`

- 作用：跨页共享的 agentd 查询和 React Query 配置。agentd 恢复后重读失败的查询，换角色后重读，访问权限变化时重置。
- 入口：库。`main.tsx` 调 `createQueryClient`、`refetchFailedWhenAgentdUp`、`rereadOnCharacterSwitch`、`resetOnAccessChange`。
- 数据：agentd `/feed`、`/blacklist`、`/conversations`、`/diag/state`、`/episodes`、`/memory`、`/release-mail`、`/codex/updates`、`/agent/tasks` 等；桥 `agentd.connection`、`app.info`、`app.onRuntime`、`character.list`、`feed.subscribe`。
- 测试：单测 `agentd-up-refetch`、`agentd-connection`、`query-client-offline`、`character-switch-reread`、`runtime-query`、`runTools`、`release-mail-data`、`shared-reads-fresh`、`cross-page-reads`。

### `design/`

- 作用：设计令牌和全局 CSS。`tokens.json` 是来源，`gen-tokens.ts` 生成 `tokens.css`（提交，不手改）。`base.css` 用 `@font-face` 引入 HarmonyOS Sans。另有 `keyboardFocus.ts` 和 `gameClips.generated.ts`。
- 入口：`main.tsx` 和 `stack.tsx` 最先导入 `tokens.css` 和 `base.css`。`npm run gen:tokens` 重新生成 `tokens.css`。
- 数据：只有静态文件。
- 测试：单测 `tokens`；`light-parts` 读 `tokens.css`；`game-kit`、`fx-idle` 导入 `gameClips.generated.ts`；e2e `part-states` 查焦点环。

### `domain/`

- 作用：共享的领域层：状态联合类型、实体类型、线上格式适配（`adapt/`、`wire/`）、时间和数字格式、错误和回复失败的文字、语音状态、待处理项和日程。
- 入口：库，从 `domain/index.ts` 导入。
- 数据：不发请求。适配器对应 agentd 的返回形状，如 `/attention/summary`、`/character/runtime`、`/trace/turns`、`/approvals`、`/agent/interactions`。`voiceReasons.generated.ts` 是生成的。
- 测试：单测 `domain`、`domain-adapt`、`format-tokens`、`markers`、`reply-failure`、`voice-state`、`wire-units`、`request-bodies`。

### `features/approval/`

- 作用：审批卡和提问卡：`ApprovalCard`、`DecisionBar`、`DecisionReceipt`、`DiffPreview`、`QuestionBox`、`WaitMeter` 和危险规则的文字。
- 入口：库，从 `features/approval/index.ts` 导入。发请求的 `decide.ts` 不在 `index.ts` 里，要单独导入；`pages/tasks/actions.ts` 和 `pages/overview/useOverviewActions.ts` 导入它。桌面卡片栈、气泡、任务页、每日简报和主页的 `Disc.tsx` 使用这个模块。
- 数据：`decide.ts` 发 `POST /approvals/:id/decision` 和 `POST /agent/interactions/:id/answer`。回答需要继续时，它读 `GET /agent/interactions`，再发 `POST /agent/interactions/:id/continue`。
- 测试：单测 `approval-view`、`approval-session`、`approval-session-stack`、`approval-source`、`approval-content-preview`、`dangerous-approve`、`deny-reason`、`question-one-tap`、`role-approval-order`、`features-decision`、`bubble-confirm`；e2e `feature-composites`（组件目录里的 `ApprovalCard`）、`today`、`task-detail`。

### `features/character/`

- 作用：角色复合件：`ImportRun`、`MotionEditDialog`、`Transport`、`ViewCube`，以及钩子 `useHostCharacter`、`useImportState`、`useMotionLibrary`、`usePreview`。文字表在 `labels.ts`、`tables.ts`，模型转换在 `conversion.ts`。
- 入口：库，没有 `index.ts`。页面直接导入各文件，如 `pages/mmd`、`pages/home`。
- 数据：桥 `character.import`、`character.listImportedMotions`、`character.removeMotion`、`character.renameMotion`、`avatar.controlAction`、`avatar.onActionProgress`、`avatar.preview.*`、`mmd.onSync`、`mmd.syncState`、`capabilities.avatar`；`data/runtimeSnapshot`。
- 测试：单测 `character-labels`、`character-preview`、`model-import`、`action-transport`、`character-page`。

### `features/codex/`

- 作用：应用内手册的数据和视图。它读 `docs/manual`（排障条目在 `docs/manual/trouble/`）、`docs/guides`、`docs/notices` 和 `protocol/plugins/plugins.generated.mts`。视图有 `MarkdownView`、`CodexSchematic`，网站链接在 `site.ts` 和 `links.ts`。
- 入口：库。`index.ts` 只导出 `CodexSchematic`、`SHOWCASE_ITEMS` 和 `CodexGoal`，`pages/features` 从这里导入。其他使用者直接导入各文件（`data.ts`、`MarkdownView.tsx`、`links.ts`、`site.ts`）：`features/help`、设置分组 `Services.tsx`、`shell/CmdPalette.data.ts`、`data/releaseMail.ts`、`pages/inbox`、`pages/onboarding`。
- 数据：构建时导入 `docs/` 的文件（Markdown 用 `?raw`，图片在 `docs/images`）和 `protocol/ids.json`。不调 agentd，也不调桥。
- 测试：单测 `codex-schematic`、`markdown-view`、`manual`、`help-panel`。

### `features/delivery/`

- 作用：交付结果的复合件：`failedChecks`（`ArtifactChecks.tsx`）和 `useDeliveryVisibility`。
- 入口：库，从 `features/delivery/index.ts` 导入。
- 数据：不调 agentd，也不调桥。
- 测试：单测 `task-detail`。

### `features/error/`

- 作用：共享的错误提示 `ErrorNotice` 和 `errText`。
- 入口：库，从 `features/error/index.ts` 导入。
- 数据：不调 agentd，也不调桥。
- 测试：单测 `error-notice`、`agentd-errors`、`trace-views`；组件目录里的 `ErrorNotice.demos.tsx`。

### `features/fix/`

- 作用：修复按钮和它们的操作：`FixCard.tsx` 的按钮行 `FixActions` 和操作表 `OPS`、读屏测试面板 `LookPanel` 和 `appOps`。
- 入口：库。`features/fix/index.ts` 只导出 `FixCard.tsx`。`LookPanel` 和 `appOps` 要按路径导入：`features/help/TroubleTab.tsx` 用 `LookPanel`，`features/error/ErrorNotice.tsx` 用 `appOps`。
- 数据：agentd `/capabilities`、`/say/look/preview`、`/say/look`、`POST /voice/test`、`POST /model/test`；错误表 `protocol/errors/errors.json`；桥 `app.action`、`app.info`、`app.runtime`、`logs.errors`、`character.list`、`supervisor.restart`；`data/runtime`。
- 测试：单测 `fix-card`、`fix-look`；e2e `fix-card`。

### `features/help/`

- 作用：「公告」窗。它在当前页上方显示公告、手册和报错的处理办法。
- 入口：外壳的 `CmdPalette.tsx`、设置分组 `Services.tsx` 和 `Model.tsx`、`pages/home/Page.tsx`、`pages/features/Detail.tsx`、`features/message/GuideActions.tsx` 调 `help/open.ts` 的 `openHelp` 打开它。外壳的 `Layout.tsx` 监听 `OPEN_HELP` 事件，懒加载并挂上 `HelpPanel`。对话页和角色语音页用 `TroubleLink` 从一条失败打开对应的排障文章。
- 数据：agentd `/say`（`ManualTab.tsx`）；桥 `logs.errors`、`open.url`；`data/releaseMail`。
- 测试：单测 `help-panel`、`fix-look`；e2e `help-panel`。

### `features/kernel/`

- 作用：`KernelChain`，显示内核链；另有 `kernelNodes`、`kernelBreak`、`kernelFix`，算出链上的节点、断点和修复命令。
- 入口：库，从 `features/kernel/index.ts` 导入。设置页的 `groups/Kernel.tsx`、`groups/KernelCard.tsx`、`groups/KernelSteps.tsx`、`useKernelActions.ts` 和对话页的 `useChatData.ts` 使用它。
- 数据：不调 agentd，也不调桥。
- 测试：单测 `settings-model`；组件目录里的 `KernelChain.demos.tsx`。

### `features/labelTable.ts`

- 作用：`labelTable()` 是模块级的文字表。每次查表时才取值，所以跟随显示语言。
- 入口：辅助模块。`pages/mmd/labels.ts`、`pages/diag/model.ts`、`pages/diag/NowPanel.tsx` 导入它。
- 数据：无。
- 测试：没有单测直接导入它。

### `features/message/`

- 作用：消息的富文本：`MessageText`、`MessageCode`、`GuideActions`、`LinkConfirm`。对话页、任务页和桌面气泡共用。
- 入口：库。`features/message/index.ts` 只导出 `MessageText` 和 `messageBlocks`；`GuideActions`、`LinkConfirm` 的 `LinkCard` 和 `MessageImage` 要按路径导入。
- 数据：agentd `/say`（`GuideActions.tsx`）；桥 `clipboard.writeText`、`open.url`。
- 测试：单测 `message-text`、`chat-messages-rich`、`talk-float`、`help-panel`。

### `features/task/`

- 作用：任务复合件：`RejectBox`、`StopConfirm`、任务动作的类型 `TaskAction`（`actions.ts`）和决定失败的代码（`decideFail.ts`）。
- 入口：库，从 `features/task/index.ts` 导入。
- 数据：不调 agentd，也不调桥。`TaskAction` 由页面执行。
- 测试：单测 `stopped-task-features`、`task-views`；组件目录里的 `RejectBox`、`StopConfirm`。

### `features/trace/`

- 作用：`CodeBlock` 和 `RawFold`，即原始报告三段式：摘要、图或表、折叠的原文。
- 入口：库，从 `features/trace/index.ts` 导入。
- 数据：桥 `clipboard.writeText`。
- 测试：单测 `diag-raw-fold`；组件目录里的 `CodeBlock`、`RawFold`。

### `features/usage/`

- 作用：组件负载条。它取两次 `supervisor.usage` 读数，按应用部件分出 CPU、内存和 GPU。`ComponentsLoad.tsx` 导出钩子 `useLoad` 和视图 `LoadPanel`、`UsagePanel`。
- 入口：库。设置页的 `LoadStrip.tsx`、`groups/Components.tsx` 和诊断页的 `NowView.tsx`、`procText.ts` 使用它。
- 数据：桥 `supervisor.usage`。
- 测试：单测 `components-load`、`load-readouts`。

### `guide/`

- 作用：页面导览。`tours.ts` 的步骤指向 `data-guide` 锚点。`engine.ts` 算下一步、卡片位置和键名。`GuideLayer`、`GuideRun` 画导览。`narrate.ts` 用她的声音读导览台词。
- 入口：`shell/Layout.tsx` 挂 `GuideLayer`。`features/help/ManualTab.tsx`、`features/help/HelpPanel.tsx`、`features/message/GuideActions.tsx` 和 `pages/features/Detail.tsx` 也使用它。
- 数据：桥 `guide.state`、`guide.mark`、`avatar.state`、`settings.read`；agentd `/capabilities`、`/characters/:id/voice`、`/characters/:id/voice/breeze`、`/characters/:id/binding`、`/voice/preview`（`narrate.ts`）；`data/roster`。
- 测试：单测 `guide`、`guide-narrate`、`manual`、`settings-wiring`；e2e `guide` 打开每个导览的每一步。

### `i18n.ts`、`i18n/`、`locales/`

- 作用：显示语言的切换。文字在 `protocol/i18n/<zh-Hans|en|ja>/<命名空间>.json`。`locales/<语言>.ts` 把一种语言打成一个代码块。`i18n.ts` 定起始语言（URL 的 `lang=`），提供 `intlLocale()`，并跟随 `<html lang>`。`i18n/unmask.ts` 把遮蔽标记换成显示语言。
- 入口：`main.tsx` 和 `stack.tsx` 导入 `i18n.ts`。语言变化时 `shell/LanguageRoot.tsx` 重挂整页。
- 数据：设置项 `ui_language` 经外壳传来。不调 agentd。
- 测试：单测 `i18n-check`、`i18n-key-screens`、`i18n-language`、`settings-i18n-keys`、`unmask`、`pronoun`；`npm run check`。`npm run i18n:types` 重新生成 `protocol/i18n/resources.d.ts`。

### `mock/`

- 作用：只给浏览器演示用的数据。多数 `mock/*.ts` 导出 `routes: MockRoute[]`，`index.ts` 用 `m.routes ?? []` 收集。不导出 `routes` 的文件（如 `types.ts`、`respond.ts`、`runtime.ts`、`plugins.ts`、`onboarding.ts`）放辅助代码或共享数据。`mock/fixtures/` 有固定的 `NOW`、`PENDING` 和 `pick()`。
- 入口：没有 `window.agenticComplex` 时经假桥加载。演示边界把它挡在 `vite build --mode app` 的包外。
- 数据：它本身就是数据。每条路由必须在 `protocol/ui-bridge/routes.json` 里。
- 测试：单测 `demo-fidelity`、`wire-fixtures`、`route-contract`、`check-boundary`；`npm run check:routes`、`npm run check:boundary`。

### `pages/character/`（角色）

- 作用：角色名册、外观和服装、角色包导入、动作、语音、人设、设置和 MMD 面板。
- 入口：`main.html#/character`；`order` 15，快捷键 `⌘4`。MMD 面板挂 `pages/mmd` 的 `MmdPage`。
- 数据：agentd `/character/state`、`/character/state/history`、`/agent/tasks`、`/motions/library`（`api.ts`）、`/character/runtime`（`PackageImport.tsx`）；每个角色的 `/characters/:id/binding`（`PersonaPane.tsx`）、`/characters/:id/mod-settings`（`modSettingsTable.ts`）、`/characters/:id/voice`（`VoicePane.tsx`）、`/characters/:id/voice/breeze` 和 `/characters/:id/voice/references`（`BreezeVoice.tsx`）、`/characters/:id/profile`（`Operator.tsx`）、`/characters/:id/motion-graph`（`graph/graph.ts`）；桥 `avatar.*`、`character.*`、`files.pickFile`、`settings.save`、`settings.onChange`、`services.read`、`supervisor.restart`、`app.action`；`data/agentdConnection`、`data/characterSwitch`、`data/roster`、`data/runtimeSnapshot`。
- 测试：单测 `character-*`（`character-labels`、`character-switch-reread` 除外，它们不导入本页）、`char-*`、`motion-*`、`settings-simplify`、`her-motions`、`head-strip`、`mod-settings`、`model-import`、`outfit-import`、`package-import`；e2e `character`、`character-chain`、`character-fit`、`character-strip-grip`、`narrow-page-overlaps`、`nav`；`e2e:smoke`。

### `pages/chat/`（对话）

- 作用：对话列表、消息流、输入框和旁支回复。
- 入口：`main.html#/chat`；`order` 20，快捷键 `⌘2`。`pluginsAny` 是 `light_ai`、`harness_bridge`，经 `Gate.tsx` 的 `ChatGate` 打开。
- 数据：agentd `/state`、`/chat/prewarm`、`/agent/jobs`、`/conversations`、`/agent/scopes`、`/agent/tasks`、`/agent/runs`、`/agent/interactions`、`/tasks`、`/trace/turns`（`useTurnData.ts`，轮次标签和「轮次详情」）、`/feed`，`/model/settings` 经 `pages/settings/api.ts` 的 `readModels`；桥 `agentd.connection`、`feed.subscribe`、`files.pickFile`、`files.release`、`character.switchTo`、`desktop.action`、`desktop.onState`、`avatar.onState`、`logs.errors`；localStorage `ef.chat.seenTurns.<id>`（`useChatData.ts`）。
- 测试：单测 `chat-*`（`chat-messages-rich` 除外，它测 `features/message`）、`approval-session-feed`、`cross-page-reads`、`backend-readouts`；e2e `chat`、`fix-card`、`head-strip-scroll`、`shortcuts`、`guide`；`e2e:smoke`。

### `pages/diag/`（诊断）

- 作用：给开发者用。「现在」和「回看」（对话轮次、事件线、行为决策、日志）在同一组页签里。开发者模式关闭时，它的 URL 转到主页。
- 入口：`main.html#/diag`；`order` 110，`devOnly`。它挂 `pages/trace` 的 `TraceView`。
- 数据：agentd `/diag/state`、`/trace/decisions`、`/trace/turns`、`/trace/turns/:id`、`/capabilities`、`POST /voice/reset`；`/character/state` 和 `/character/state/history` 经 `pages/character/api.ts`；桥 `diag.subscribe`、`supervisor.state`、`supervisor.restart`、`avatar.onStats`、`avatar.details`、`permissions.status`、`app.info`、`logs.errors`、`app.onRuntime`、`clipboard.writeText`；`data/agentdConnection`、`data/diag`、`data/runtime`。
- 测试：单测 `diag-*`、`gate-stats-poll`、`process-readings`、`voice-state`；e2e `narrow-shared-ui`、`light-text`；`e2e:smoke`。

### `pages/features/`（功能）

- 作用：所有插件画在一张画布上，分区排列，前置条件用连线表示，旁边是详情。`?view=list` 改成卡片列表。
- 入口：`main.html#/features`；`order` 75，快捷键 `⌘6`。
- 数据：agentd `/observation/paused`、`POST /plugins/install`、`POST /plugins/install/:token`、`PUT /plugins/:id`、`DELETE /plugins/:id`；`/character/runtime` 经 `pages/settings`（`SettingsBody`、`useSettings`）；插件表经 `shell/pluginTable.ts` 读 `/plugins`；桥 `desktop.onState`、`logs.sources`、`files.pickFile`、`files.pickFolder`。
- 测试：单测 `features-canvas`、`features-components`、`features-cost-voice`、`features-detail`、`features-user-plugins`、`plugins-gating`、`power-pages`、`dance-switch`；e2e `features-canvas`、`narrow-shared-ui`；`e2e:smoke`。

### `pages/home/`（主页）

- 作用：游戏式的手表菜单：她的状态、第一条审批、待处理数、通往主要页面的大按键、动作和页面按键、时钟条和横幅。
- 入口：`main.html#/home`；`order` 5，快捷键 `⌘0`。
- 数据：agentd `/health`；第一条审批和待处理数来自 `pages/overview/useOverview`（`/agent/snapshot`），审批经 `useOverviewActions` 决定；`/character/state` 经 `pages/character/api.ts`；桥 `agentd.connection`、`desktop.onState`、`capabilities.avatar`；`data/memory`、`data/releaseMail`、`data/roster`、`data/runtimeSnapshot`。
- 测试：单测 `home`、`home-idle`、`home-list`、`home-onboarding-fixes`、`home-right-list-perf`、`fx-idle`；e2e `home`、`today`、`inbox`；`e2e:smoke`。

### `pages/inbox/`（信箱）

- 作用：游戏式的信箱。每个应用版本一封信，内容来自 GitHub 发行说明。
- 入口：`main.html#/inbox`；`order` 78，没有快捷键。
- 数据：经 `data/releaseMail.ts` 的 `useReleaseMail` 读 agentd `/release-mail`、`/release-mail/sync`、`/release-mail/read`，用桥 `app.info` 定当前版本；桥 `app.action`、`clipboard.writeText`、`open.url`。
- 测试：单测 `inbox-page`、`inbox-notes`、`home`、`release-mail-data`；e2e `inbox`；`e2e:smoke`。

### `pages/memory/`（记忆）

- 作用：页签「档案」（默认）、「项目」、「回顾」。开发者模式下多一个「管线」。
- 入口：`main.html#/memory`；`order` 30，快捷键 `⌘3`。`pluginsAny` 是 `light_ai`、`daily_brief`、`screen_awareness`。「管线」挂 `pages/pipeline` 的 `PipelineView`。
- 数据：agentd `/memory`、`/memory/tasks`、`/memory/paused`、`/memory/export`、`/memory/runs`、`/memory/facts`、`/episodes`、`/observation/sources`；桥 `feed.subscribe`、`files.saveAgentdExport`、`settings.onChange`；`data/accessReset`、`data/episodes`、`data/memory`、`data/roster`。
- 测试：单测 `memory-page`、`memory-owner`、`memory-power`、`memory-views`、`memory-votes`、`plugins-gating`、`power-shell-pages`、`home-list`；e2e `window-dismiss`、`light-text`、`guide`；`e2e:smoke`。

### `pages/mmd/`

- 作用：角色页的 MMD 面板：舞台预览、时间线、桌面播放条、舞蹈库和视频动捕页签。
- 入口：没有 `route.ts`。`pages/character/Page.tsx` 挂 `MmdPage`，URL 是 `main.html#/character?pane=mmd`。
- 数据：桥 `mmd.list`、`mmd.detail`、`mmd.dropScan`、`mmd.scan`、`mmd.importScan`、`mmd.setMedia`、`mmd.pickScanAudio`、`avatar.playAction`、`avatar.stopAction`、`avatar.playPlaylist`、`avatar.stopPlaylist`、`avatar.playlistState`、`avatar.onActionProgress`、`avatar.preview`、`avatar.actions`、`avatar.details`、`character.getPlaylist`、`character.setPlaylist`、`files.pickFile`、`mocap.startLive`、`mocap.stopLive`、`mocap.pushFrame`、`mocap.captureVideo`、`mocap.listSources`；agentd `/components`（`MocapTry.tsx`）；`data/roster`。
- 测试：单测 `mmd-page`、`mmd-import`、`mocap`、`character-playlist`、`dance-switch`、`import-progress`、`action-transport`；e2e 用 `character?pane=mmd` 打开它：`narrow-pages`、`narrow-page-overlaps`、`character-fit`、`light-text`、`layout-rules`、`overflow-guard`。

### `pages/observe/`

- 作用：观察相关的部件：观察简报的列表、单条、隐藏和生成，片段详情和证据，简报健康度。它自己没有页面。
- 入口：没有 `route.ts`。`pages/overview`（`DayView.tsx`、`DayTimeline.tsx`、`useEpisodeSheet.ts`）和 `pages/pipeline` 导入它。
- 数据：agentd `/task-understanding`、`POST /task-understanding/:id/correct`、`/blacklist`、`/context/activity`、`DELETE /context/items/:type`、`/observation/briefs`、`GET`/`DELETE /observation/briefs/:id`、`GET /episodes/:id/evidence`、`DELETE /episodes/:id`；桥 `feed.subscribe`；`data/accessReset`、`data/blacklist`、`data/diag`、`data/memory`。
- 测试：单测 `observe-actions`、`observe-briefs-feed`、`observe-model`、`briefs`；没有直接的 e2e。

### `pages/onboarding/`（首次设置）

- 作用：原生引导窗口打开的页。每一行保存的值和设置页相同。
- 入口：原生引导窗口打开 `main.html#/onboarding`；`order` 90，`nav: false`。
- 数据：agentd `/character/runtime`、`/character/local-kernels`（`useGuideSettings.ts`）；经 `pages/settings/api.ts` 读 `/model/settings`、存 `PUT /character/runtime`、发 `POST /model/test`，并用设置页的 `useSettingsModel`；桥 `onboarding.*`、`settings.read`、`settings.save`、`permissions.*`、`services.read`、`app.action`、`app.onRuntime`、`desktop.onState`；`data/diag`。
- 测试：单测 `onboarding-page`、`onboarding-agentd-acceptance`、`onboarding-blocker`、`onboarding-import`、`onboarding-voice`、`home-onboarding-fixes`；e2e `onboarding`；`e2e:smoke`。

### `pages/overview/`（每日简报）

- 作用：类似屏幕使用时间的统计页，分一天、7 天、30 天。URL 带 `range=` 和 `date=`。页内嵌入观察简报和片段时间线。
- 入口：`main.html#/overview`；`order` 10，快捷键 `⌘1`。`plugin` 是 `daily_brief`，经 `Gate.tsx` 的 `OverviewGate` 打开。
- 数据：agentd `/brief/day`、`/brief/range`、`/memory/sessions`、`/agent/snapshot`、`/agent/runs`、`/sessions`、`/diag/state`、`/attention/summary`、`/conversations/:id/turns`（`loadBrief.ts`）；桥 `feed.subscribe`、`supervisor.restart`、`agentd.connection`、`character.list`；`data/conversations`、`data/diag`、`data/episodes`、`data/memory`、`data/roster`、`data/runTools`、`data/runtime`。
- 测试：单测 `overview-day`、`overview-header`、`overview-stats`、`overview-trace-fixes`、`overview-wiring`、`episode-sheet`、`brief-stats`、`today`；e2e `overview`、`today`、`command-palette`、`computer-use-banner`、`nav`、`shell-appearance`、`narrow-shared-ui`；`e2e:smoke`。

### `pages/pipeline/`

- 作用：记忆页的「管线」页签，给开发者用。观察 → 理解 → 整理 → 记忆库几站排成一行，选一站看详情。
- 入口：没有 `route.ts`。`pages/memory/Page.tsx` 挂 `PipelineView`。
- 数据：agentd `/summary/runs`、`/memory/runs`、`/diag/observations/:id`（`ObsRecord.tsx`）；桥 `clipboard.writeText`；复用 `pages/observe` 的数据和动作；`data/diag`、`data/episodes`、`data/memory`。
- 测试：单测 `pipeline-model`、`pipeline-page`；e2e `light-text` 打开 `memory?view=pipeline`。

### `pages/settings/`（设置）

- 作用：分组的设置行，每组是 `groups/` 下的一个文件（如 `General`、`Model`、`Kernel`、`Speak`、`Services`、`Keys`、`Components`、`Data`、`About`）。页面有搜索、应用栏、离开提示和游戏式的方向键光标。
- 入口：`main.html#/settings`；`order` 80，快捷键 `⌘,`。
- 数据：多数 agentd 请求经 `pages/settings/api.ts`，如 `/character/runtime`、`/live/*`、`/model/settings`、`/model/catalog`、`/motion/settings`、`/mocap/settings`；其余由 `groups/Components.tsx`、`groups/BreezeModels.tsx`、`groups/WebAccess.tsx`、`groups/SpeakService.tsx` 和 `useSettingsData.ts` 自己发；负载读数经 `features/usage`（桥 `supervisor.usage`）；桥 `services.read`、`services.save`、`components.list`、`files.pickFile`、`files.pickFolder`、`desktop.action`、`capabilities.*`；localStorage `ef.settings.pendingRestart`（`pendingRestart.ts`）和 `ef.settings.voiceRunMode`（`groups/Services.tsx`）；`data/accessReset`、`data/agentdConnection`、`data/blacklist`、`data/diag`、`data/runtime`、`data/runtimeSnapshot`。
- 测试：单测 `settings-*`（`settings-controls` 测 `ui/`，`settings-simplify` 测角色页，除外）、`char-settings-*`、`speak-when`、`companion-proactive`、`breeze-models-plugins`、`process-readings`、`kernel-routes`、`kernel-steps`、`pi-settings`、`load-readouts`、`readouts-devmode`、`model-hooks`、`feature-state`；e2e `settings`、`settings-foot-tone`、`shortcuts`、`narrow-shared-ui`；`e2e:smoke`。

### `pages/tasks/`（任务）

- 作用：页签「进行中」「定时」「已完成」。左边是列表，右边是详情，底栏放动作。URL 带 `tab=`、`sel=`、`create=`。
- 入口：`main.html#/tasks`；`order` 40，快捷键 `⌘5`。`pluginsAny` 是 `personal_agent`、`coding_sessions`，经 `Gate.tsx` 的 `TasksGate` 打开。
- 数据：agentd `/sessions`、`/sessions/:id/lines`、`/desktop/sessions/seen`、`/agent/artifacts/revert`、`/agent/jobs`、`/commitments`、`/agent/scopes`、`/schedules`、`/feed`；每个任务读 `/agent/tasks/:id/steps`、`/agent/tasks/:id/files`、`/agent/runs`、`/agent/runs/:id/items`（`useTasksData.ts`）；动作发 `/tasks/:id/cancel|continue|accept|reject`、`/agent/tasks/:id/accept|reject`、`/agent/runs/:id/cancel`、`/agent/interactions/:id/dismiss`（`actions.ts`）和 `/agent/deliveries/:id/presented|viewed|opened`（`deliveryCalls.ts`）；`/character/runtime` 经 `data/runtime`；桥 `feed.subscribe`、`files.pickFolder`、`clipboard.writeText`、`open.artifact`、`open.jumpToSession`、`open.revealInFinder`、`capabilities.nativeFilePicker`、`capabilities.revealInFinder`；`data/conversations`、`data/runTools`、`data/runtime`、`data/tasksBase`。
- 测试：单测 `tasks-drafts`、`tasks-load`、`tasks-model`、`tasks-page-fixes`、`tasks-session-lines`、`tasks-steps`、`tasks-wiring`、`task-detail`、`task-views`、`schedules`、`plugin-off`、`plugin-prerequisites`；e2e `task-detail`、`coding-task-review`、`window-dismiss`、`narrow-shared-ui`；`e2e:smoke`。

### `pages/trace/`

- 作用：诊断页的「对话轮次」「事件线」「日志」页签。
- 入口：没有 `route.ts`。`pages/diag/Page.tsx` 挂 `TraceView`。
- 数据：agentd `/trace/turns`、`/trace/turns/:id?with_text=1`、`/agent/runs/:id/items`（`trace/data.ts`）；轮次列表的行来自 `pages/chat/useTurnData.ts` 的 `useTraceRows`（`/trace/turns?since=…`）；「事件线」读 `/trace/events`（`bridge/traceEvents.ts`）；另用 `pages/diag` 的 `useDiagStream`；桥 `logs.sources`、`logs.read`、`app.info`、`app.action`、`clipboard.writeText`；`data/conversations`。
- 测试：单测 `trace-views`、`trace-drawer`、`trace-lanes`、`log-poll`、`log-report`、`trace-events`、`trace-page`；e2e 用 `diag?tab=turns|lanes|logs` 打开它：`narrow-shared-ui`、`light-text`、`layout-rules`、`overflow-guard`。

### `shell/`

- 作用：主窗口的框架：布局、命令栏、底栏、⌘K 面板、hash 路由（TanStack Router）、页面注册表、导航和页标题、演示参数 `useDemo`、提示条、快捷键、插件开关、开发者模式、系统主题、`LanguageRoot`、`ErrorPage` 和 `ComputerUseBanner`。
- 入口：`main.html` 加载 `main.tsx`，它调 `shell/router.ts` 的 `createAppRouter()`。`shell/registry.ts` 用 `import.meta.glob` 收集 `pages/*/route.ts`。
- 数据：agentd `/agent/tasks`、`/tasks`、`/sessions`、`/memory`、`/conversations`（⌘K 搜索），`/observation/quiet`、`/character/runtime`、`/capabilities`、`/say`、`/agent/jobs`、`/agent/jobs/:id/cancel`、`/agent/runs/:id/cancel`、`/tasks/:id/cancel`、`POST /plugins/:id/actions/:action`（⌘K 动作），`/capabilities`（`Layout.tsx`，结果交给 `plugins.ts`；静音、开会或暂停变化时，它让每日简报重读 `/diag/state`），`/plugins`（`pluginTable.ts`）；桥 `settings.read`、`settings.save`、`settings.onChange`、`window.onRoute`、`desktop.onState`、`app.look`、`app.lookTarget`、`app.openQuickInput`、`app.onRuntime`、`computerUse.stop`、`avatar.stopSpeech`、`supervisor.restart`、`clipboard.writeText`；localStorage `ef.devMode`（`shell/devMode.ts`）；URL 参数见「URL 状态」。
- 测试：单测 `shell-chrome`、`shell-ground`、`shell-live-state`、`command-palette-shell`、`cmdpalette-keys`、`layout-capabilities`、`layout-lazy`、`layout-observation`、`layout-palette`、`error-page`、`toast-undo`、`prefetch`、`native-route`、`palette-plugin-actions`、`computer-use-banner`、`plugins-gating`；e2e `nav`、`command-palette`、`shortcuts`、`shell-appearance`、`computer-use-banner`、`layout-rules`、`smallest-window`。

### `surfaces/desktop/`：各面板

每个桌面面板由原生按 hash 加载：`stack.html#/<名>`。`stack.tsx` 的 `ROOTS` 表只懒加载该面板的 `<Name>Root.tsx`。

#### `annotate`

- 作用：她在别的应用窗口上画的标注：框、圈、箭头、标签、指针、线、弧、路径、笔迹、高亮、手、便签、草图（种类表在 `protocol/ui-bridge/annotations.mts`）。只有关闭按钮接收点击。
- 入口：`stack.html#/annotate`，`AnnotateRoot.tsx`。
- 数据：桥 `annotate.onState`、`annotate.dismiss`、`desktop.notice`；笔刷在 `inkBrush.ts`。
- 测试：单测 `annotate`、`ink-brush`。

#### `bubble`

- 作用：她头边的气泡：审批纸卡、她的话或想法、通知条（提醒、失败、结果、用量、语音提示）。通知按优先级一次显示一条。快速输入以「通讯窗」打开。气泡也画卡片栈的 `AvatarLoading` 和 `VoiceHint` 卡。
- 入口：`stack.html#/bubble`，`BubbleRoot.tsx`；子目录 `bubble/`。
- 数据：agentd `/desktop/inbox/unread`、`/feed`、`/turn/cancel`、`/feedback`、`/say`、`/agent/scopes`、`/character/runtime`、`POST /commitments/:id/seen`（提醒卡关闭时）；`/desktop/presence` 由原生经桥 `desktop.onPresence` 推来（`hooks/usePresence`）；桥 `desktop.onCommand`、`desktop.say`、`desktop.action`、`feed.subscribe`、`stack.collapse`、`window.releaseKey`、`window.openMain`、`avatar.stopSpeech`、`character.list`；localStorage `ef.bubble.shownThoughts`（`bubble/shownThoughts.ts`）；`data/reminders`。
- 测试：单测 `bubble-*`、`comm-reducer`、`talk-float`、`voice-hint-card`、`quick-input-voice`、`selection-actions`、`desktop-power`；e2e `bubble`、`bubble-cards`、`bubble-speech`、`command-ring`、`shell-appearance`、`desktop-panels`。

#### `camera`

- 作用：调整镜头。在她身上拖动、滚轮或捏合；面板上有视角方块、预设、角度、俯仰、距离和「取消」「完成」。
- 入口：`stack.html#/camera`，`CameraRoot.tsx`。
- 数据：桥 `camera.*`、`camera.onState`。不调 agentd。
- 测试：单测 `camera-overlay`、`camera-overlay-schema`。

#### `cards`

- 作用：和角色打牌。她桌上的二十一点 HUD：手牌扇面、座位、结算、商店和遗物报告。部件在 `surfaces/desktop/cards/` 和 `GameCard.tsx`。
- 入口：`stack.html#/cards`，`CardsRoot.tsx`。
- 数据：agentd `/play/blackjack`、`/play/blackjack/start`、`/play/blackjack/act`、`/play/blackjack/leave`、`/play/blackjack/shop`（`cards/api.ts`）；每一步的播报来自 `/feed`；桥 `cards.onSeat`、`feed.subscribe`、`character.list`（她的名字、头像和立绘）；`data/runtimeSnapshot`。
- 测试：单测 `cards-overlay`、`card-rainbow`；e2e `cards-dialogs`、`cards-panels`、`cards-rainbow`。

#### `chip`

- 作用：她身边的状态列。它标出她在做什么：免打扰、已静音、录音、思考或执行、观察桌面、专注、后台任务、显卡负载高、完成。断开时显示插头，点它重启 agentd。旁边是 `TaskTrack`。
- 入口：`stack.html#/chip`，`ChipRoot.tsx`。
- 数据：桥 `avatar.onGpuLoad`、`window.onPointer`、`window.setContentSize`、`window.openMain`、`desktop.action`、`desktop.notice`、`desktop.onState`（`useDesktopState`）、`supervisor.restart`；`watchStack`（`bridge/stackCards.ts`）读 agentd `/stack?watched=1` 和桥 `stack.onCards`、`feed.subscribe`，给出待审批数、录音和看屏标记；`useComm`、`useRitual`、`TaskTrack` 也用 `feed.subscribe`；共用钩子 `usePresence` 收桥 `desktop.onPresence`；插件开关来自 `shell/plugins` 的 `usePlugins`。
- 测试：单测 `status-chip`、`task-track`、`status-column`；e2e `desktop-panels`。

#### `cmd`

- 作用：她的命令环，由原生命令打开和关闭。子目录 `cmd/ring`（`CommandRing`、`RingSlot`）、`cmd/input`（`QuickInput`、附件、选区）和 `cmd/actions.ts`。「控制台」是另一个面板。
- 入口：`stack.html#/cmd`，`CmdRoot.tsx`。
- 数据：agentd `/character/runtime`、`POST /plugins/:id/actions/:action`（`cmd/input/QuickInput.tsx`；输入的话经桥 `desktop.say` 发出）、`PUT /observation/quiet`、`PUT /observation/meeting`（`cmd/ring/run.ts`）；`/desktop/presence` 由原生经桥 `desktop.onPresence` 推来（`hooks/usePresence`，`CmdRoot.tsx` 和 `cmd/input/QuickInput.tsx` 调用）；桥 `desktop.onCommand`、`desktop.action`、`desktop.say`、`desktop.notice`、`avatar.actions`、`avatar.playAction`、`avatar.playPlaylist`、`character.getPlaylist`、`window.close`、`window.onVisibility`、`window.openMain`、`supervisor.restart`。
- 测试：单测 `command-ring`、`quick-input-plugins`、`window-attachment`；e2e `command-ring`。

#### `console`

- 作用：菜单栏图标下的「控制台」，自己是一个面板，由原生命令打开和关闭。内容在 `cmd/console`（`ConsoleSlot`、`Tiles`、`Parts`、`model`）。
- 入口：`stack.html#/console`，`ConsoleRoot.tsx`。
- 数据：agentd `/desktop/inbox/read`、`/desktop/inbox`；`/desktop/presence` 由原生经桥 `desktop.onPresence` 推来（`hooks/usePresence`）；桥 `feed.subscribe`、`character.list`、`desktop.action`、`window.close`、`window.onVisibility`、`window.openMain`；`data/runtimeSnapshot`。
- 测试：单测 `console-nav`、`console-status-cells`；e2e `menu-bar`。

#### `dock`

- 作用：她胸前的悬停按钮：「快速输入」、「说话」（按住或点按录音）、「给她看」。实时协作开着时，第三个按钮改为「协作栏」（`desktop.action('collaborate', 'focus')`）。分屏模式画两列。
- 入口：`stack.html#/dock`，`DockRoot.tsx`。
- 数据：桥 `desktop.action`、`desktop.notice`、`window.openMain`；钩子 `useDesktopState`、`usePresence`、`useRegions`。文件里不直接调 agentd。
- 测试：单测 `dock`；e2e `desktop-panels`。

#### `grant`

- 作用：拖进系统设置。系统设置窗口下方的一张卡，带应用图标，用户把图标拖进隐私列表。
- 入口：`stack.html#/grant`，`GrantRoot.tsx`。
- 数据：桥 `grant.onState`、`grant.drag`、`grant.close`。
- 测试：单测 `grant-guide`。

#### `photo`

- 作用：拍照。她下方一条深色栏：快门、上次的结果（已保存，可复制或在文件管理器里显示；或失败原因）和「关闭」。
- 入口：`stack.html#/photo`，`PhotoRoot.tsx`。
- 数据：桥 `photo.onState`、`photo.capture`、`photo.copy`、`photo.reveal`、`photo.close`。不调 agentd。
- 测试：单测 `photo-overlay`。

#### `resize`

- 作用：调整大小。围住她的括号，和一张卡：「大小」「地面高度」滑块，「恢复默认」「取消」「完成」。
- 入口：`stack.html#/resize`，`ResizeRoot.tsx`。
- 数据：桥 `resize.*`、`resize.onState`；布局在 `resizeLayout.ts`。
- 测试：单测 `resize-overlay`。

#### `title`

- 作用：换角色时，用游戏的大区域标题样式显示新角色的名字。不接收指针，不调任何接口。
- 入口：`stack.html#/title?name=…&en=…`，`TitleRoot.tsx`。
- 数据：只读 URL 参数，不用桥。
- 测试：单测 `title-entry`。

#### 共用代码

- 作用：各桌面面板共用的代码：`hooks/`（如 `useAnchor`、`useDesktopState`、`usePresence`、`useRegions`、`useContentSize`）、`tags/`、`comm/`（通讯窗的 `commReducer`、`useComm`、`Subtitle`）、`DeskPanel`、`TaskTrack`、`inkBrush.ts`、`resizeLayout.ts`、`types.ts`。
- 入口：没有入口，由各 `*Root.tsx` 导入。
- 数据：不直接调 agentd。`hooks/usePresence.ts` 收原生转来的 `/desktop/presence`（桥 `desktop.onPresence`），`TaskTrack.tsx` 和 `comm/useComm.ts` 收 `/feed`（桥 `feed.subscribe`）；桥 `window.onAnchor`、`window.setInteractiveRegions`、`window.setContentSize`、`window.openMain`、`desktop.onState`、`desktop.onPresence`、`desktop.onCommand`、`feed.subscribe`；`data/runtimeSnapshot`。
- 测试：单测 `use-regions`、`desktop-runtime`、`status-column`、`ink-brush`；e2e `desktop-panels` 检查交互区域和内容尺寸。

### `surfaces/stack/`

- 作用：桌面卡片栈的模型和部件：`StackCard` 模型（审批、提问、原生通知）、`CardFrame`、`HudCard`、`StackErrorBoundary`、栈卡 `AvatarLoading` 和 `VoiceHint`，以及 `useStackActions`、`useHover`、`useSeenReceipt`。
- 入口：没有自己的窗口。`BubbleRoot.tsx`、`ChipRoot.tsx`、`bubble/CommWindow.tsx`、`bubble/useBubbleCards.ts`、`stack.tsx` 和 `mock/stack.ts` 使用它。`stack.tsx` 用 `StackErrorBoundary` 包住每个面板。
- 数据：`useStackActions.ts` 发 agentd `/desktop/sessions/seen`、`POST /approvals/:id/decision`、`/agent/interactions/:id/answer`、`/agent/interactions/:id/dismiss`、`/tasks/:id/accept|reject|continue`、`/agent/tasks/:id/accept|reject`、`/agent/jobs/:id/resume`；`useSeenReceipt.ts` 发 `POST /commitments/:id/seen`；桥 `stack.decide`、`open.jumpToSession`、`open.revealInFinder`、`open.runInTerminal`、`files.pickFolder`、`clipboard.writeText`、`supervisor.restart`、`window.onPointer`、`window.setInteractiveRegions`、`window.openMain`；`data/reminders`。
- 测试：单测 `seen-receipt`、`stack-reminders`、`use-hover`、`voice-hint-card`、`approval-session-stack`、`dangerous-approve`、`role-approval-order`、`error-page`。

### `ui/`

- 作用：基础组件（`ui/index.ts`，如 `Btn`、`Dialog`、`Field`、`Menu`、`Select`、`Table`、`Tabs`、`Toast`）。子目录 `ui/game` 是游戏式部件，`ui/canvas` 是画布、节点、连线、小地图和缩放条，`ui/fx` 是 `GlowLayer`、`MaskSweep`、`RadialFill`、`Stage3D` 和动效，`ui/kit` 是游戏件贴图。另有钩子 `useRegion`、`useControlled`、`useCountdown` 和折叠块 `Fold`。
- 入口：库，从 `ui/index.ts`、`ui/game/index.ts`、`ui/canvas/index.ts`、`ui/fx/index.ts` 导入。多数部件有 `<Name>.demos.tsx`，在组件目录里查看（非 `app` 构建）；`PageIssues`、`GridHatch`、`Slab`、`StateGlyph` 没有。
- 数据：不调 agentd，也不调桥。`Fold` 把展开状态存在 sessionStorage `ef.fold:<页面><id>`。`CharacterArt.tsx` 设 `html[data-art]`，`ui/kit/sprites.ts` 设 `html[data-kit]`。
- 测试：单测 `ui-controls`、`ui-overlays`、`region`、`pop`、`orbit-pad`、`canvas-geometry`、`canvas-interaction`、`game-kit`、`game-kit-css`、`game-stepper`、`kit-load`、`light-parts`、`shared-frame`、`toast-undo`、`settings-controls`、`catalog`（组件目录列出 `ui/game` 的示例）；e2e `base-components`、`part-states`、`light-text`、`narrow-shared-ui`；`npm run check:parts`。

## 加页面

`src/shell/registry.ts` 用 `import.meta.glob` 收集 `src/pages/*/route.ts`。新页面只要建目录并导出 `route`（类型 `PageRoute`，见 `src/shell/types.ts`）：`id` 等于目录名，`path` 为 `/<id>`，另有 `title`（标题；`src/shell/nav.ts` 的 `PAGE_NAME` 列出的页改用 `common:nav` 里显示语言的名字，见 `pageTitle`）、`en`（只给 ⌘K 搜索用，不上屏）、`order`、`component`，可选的 `icon`、`hotkey`、`nav: false`（只能经 URL 打开，不进侧栏和 ⌘K）、`devOnly: true`（只在开发者模式下进侧栏、⌘K 和快捷键）、`plugin` 或 `pluginsAny`（所属插件关闭时菜单和 ⌘K 标「已关闭」）；页面 demo 写在 `src/pages/<id>/demos.ts`，非 `app` 构建才收。不用改任何共享文件。

## 组件目录

非发行构建的 `tests/fixtures/catalog/index.html#?c=<Name>&d=<demo>` 可单独查看组件。省略 `d` 展示该组件全部示例。`window.__EF_CATALOG__` 列出组件和示例名称。

## mock

假桥的 `agentd.request(method, path)` 按 method 和 path 模式（支持 `:name` 段）分发到处理函数。来源依次是 `src/bridge/fake/endpoints.ts` 的示例端点（`/health`）和 `src/mock/*.ts`；同一模式后注册的覆盖先注册的。

加 mock：新建 `src/mock/<页面 id>.ts`，导出 `routes: MockRoute[]`。`src/mock/index.ts` 自动收集，不用改。

```ts
import type { MockRoute } from './types';
export const routes: MockRoute[] = [
  { method: 'GET', path: '/agent/runs/:id', handler: ({ params, query }) => ({ status: 200, body: { id: params.id } }) },
];
```

共享的 mock 数据（`src/mock/fixtures/`）：

- 「现在」固定在 2026-10-29 14:32:10 本地时间（`NOW`）。时间都是本地时间的毫秒数，用 `at(h, m, s)` 写。
- 同一事实只写一处，别处派生：`PENDING`（审批、提问和复核）是总览、任务待处理和桌面卡片栈的唯一来源。
- 取单条用 `pick(LIST, id)`，找不到时抛错。

## 桥

- `getBridge()`：外壳注入了 `window.agenticComplex` 就用原生桥，否则用假桥。
- 原生能力只经桥拿。按 `bridge.capabilities` 的能力位降级（如 `hotkeys`、`nativeFilePicker`），不按平台名分支；不写 AppKit、macOS 路径或 WebKit 专有接口。

## 演示边界

演示代码是 `src/mock/**`、`src/bridge/fake/**`、`*.demos.ts(x)` 和 `src/` 下任何名为 `demos.ts` 的文件（如 `src/pages/*/demos.ts`、`src/surfaces/stack/demos.ts`）。边界外的模块不许 import 边界内的模块（静态 import、`import type`、`import()` 和 `import.meta.glob` 都算），这样 `vite build --mode app` 打出的包里没有演示数据。页面时钟用 `src/bridge/clock.ts` 的 `appNow()`，假桥加载时把它钉在 fixtures 的 `NOW`。

`npm run check:boundary` 检查这条规则。固定的例外写在 `scripts/check-boundary.mjs` 的 `EXCEPTIONS` 里并注明理由；其余越界的 import 都按 `文件:行` 列出并以 1 退出。

## 字体许可

界面只打包一种字体：HarmonyOS Sans SC（可变字体，wght 40–900），文件原样放在 `src/assets/fonts/harmonyos-sans/`，由 `src/design/base.css` 的 `@font-face` 引入；`src/design/tokens.css` 的各个 `--ef-font-*` 都先用它，再退到 PingFang SC 和系统字体。许可是 HarmonyOS Sans Fonts License Agreement，原文是 `public/licenses/HarmonyOS-Sans-LICENSE.txt`，随构建产物一起发布。字体随构建打包，不走在线字体服务。

## 路由契约

`npm --prefix web run check:routes` 检查网页发给 agentd 的每个「方法 + 路径」（`src/mock/*.ts` 的 mock 路由，以及 `src/` 里 `agentd.request` 和已知包装函数的字面路径）：都在 `protocol/ui-bridge/routes.json` 里、所属的类不被桥拒绝、发起的面板在 `surfaces` 里。有任何问题时以 1 退出。
