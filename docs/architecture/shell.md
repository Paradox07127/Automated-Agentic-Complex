# Electron 外壳与平台 helper

[English](shell.en.md) · [文档索引](../README.md)

`app/electron` 是产品唯一的外壳。它读 `--config` 指的 config.json，监督 agentd、渲染器、平台 helper 和外置服务，在自己的窗口里承载 `web/` 的网页 UI。进程之间怎么通信见[仓库与运行架构](overview.md)，网页一侧见[网页 UI](web-ui.md)。

## 外壳做什么

- 页面经自定义协议 `agentic-complex-ui://app/` 提供，CSP 在 `src/common/ui.ts`。主窗口加载 `main.html`，桌面浮层加载 `stack.html`。找不到页面文件时，打包的 app 在主窗口显示「启动准备失败」页，从仓库启动的显示「界面资源缺失」页；托盘仍在。
- 主窗口最小 900 × 600，「界面缩放」大于 100% 时按比例变大，不超过屏幕的工作区；改缩放时，已经打开而小于它的窗口一起放大（`src/main/main-window.ts`）。
- 主窗口第一次打开时才创建。关闭只是隐藏，2 分钟后释放；页面里有没发出的文字、打开的对话框或进行中的导入时（`web/src/shell/pageInUse.ts`），每 2 分钟再问一次。
- 点菜单栏图标打开的控制台列出后台服务、角色和语音的状态，平台 helper 出问题时多一格「系统联动」；缺组件时界面上的文字见[发行组件 §3](../components.md#3-缺组件时)。
- 页面里的 `window.agenticComplex` 把每个 op 经 IPC 送到主进程。主进程按 `protocol/ui-bridge/ops.json` 核对面板和 op 名，再交给 `src/main/ops/` 里的处理函数。不许这个面板用的 op 回 `op_not_allowed`，没有处理函数的回 `not_implemented`。处理函数回什么由页面的桥类型定（`web/src/bridge/protocol.ts`，经 `src/common/op-types.ts`），编译器核对。

## 源码布局

| 目录 | 内容 |
|---|---|
| `src/common/` | 两端共用的纯逻辑：op 校验与分发、页面里的桥、C3 帧格式、放置、设置项与热键、卡片源、桌面浮层的摆放规则 |
| `src/main/` | 主进程：`index.ts`（窗口、托盘、协议、IPC），以及 agentd 与渲染器的监督、C3 一端、放置、组件解析 |
| `src/main/ops/` | 每个 op 命名空间一个文件；处理函数只经 `context.ts` 的 `OpsContext` 碰 Electron，测试换成假的 |
| `src/main/desktop/` | 桌面浮层的面板窗口和装配 |
| `src/main/preview/` | 角色页预览的会话、取片段和窗口一侧 |
| `src/main/agentd/`、`helper/`、`renderer/`、`services/` | 各子进程的监督和客户端：agentd（C6）、平台 helper（C12）、渲染器（C3）、外接的语音 / 动作 / 动捕 / 模型服务 |
| `src/main/placement/`、`give-way/`、`interaction/`、`camera/`、`surfaces/` | 她站在哪、什么时候让路、点到她时做什么、镜头和拍照、挡住她的窗口 |
| `src/main/attention/`、`context/`、`timeline/` | 屏幕感知：采样最前面的窗口、读窗口文字、写时间线 |
| `src/main/control/` | 电脑操作：检查 agentd 的 `control.request` 后交给 helper |
| `src/main/stream/` | 实时桌面协作和动捕跟跳的画面 |
| `src/main/*-overlay.ts`、`overlays.ts`、`title/`、`grant/` | 只在需要时出现的浮层窗口，见[桌面浮层](#桌面浮层) |
| `src/main/commands/`、`hotkeys/`、`menus/`、`notify/`、`handover/`、`onboarding/` | 命令、热键、菜单和托盘、系统通知、拖文件给她、首次设置窗口 |
| `src/main/platform/` | 平台差异：默认目录、浮层窗口选项、坐标换算、helper 路径 |
| `native/mac/` | macOS 的 Node-API 插件 `preview.m`：角色页预览的客户端、`setPreventsActivation` 和不附在窗口上的消息框（`showAlert`：Electron 自己的框在回答之前会占住主进程） |
| `native/win/` | Windows 的角色页预览插件 `preview.cpp` |
| `src/preload/` | 在页面世界里装桥；主窗口里还接收预览帧 |
| `test/` | `node --test` 单测；`e2e-headless.test.ts` 只在设了 `AAC_ELECTRON_E2E=1` 时运行 |

`tools/qa/layer_guard.py` 检查分层：`src/common/` 不 import `electron`、`node:*`、`src/main/` 和 `src/preload/`；`src/preload/` 不 import `src/main/`；只有 `src/main/platform/` 写平台名，只有它的 `index.ts` 读当前平台。它也检查 agentd 各包之间的 import 方向。

## 构建产物

`npm --prefix app/electron run build` 先跑 `tsc --noEmit`，再由 `build.mjs` 用 esbuild 打出 `dist/main.mjs`（ESM）和 `dist/preload.cjs`（沙盒里的 preload 只能是一个 CommonJS 文件）。它还编出当前系统的预览插件 `dist/native/preview.node`。

`build.mjs` 往 `dist/main.mjs` 里写构建时的值：检出的提交（`git rev-parse --short=10 HEAD`）、发行 profile 的 `ui_art` 和 `game_ui` 目录、更新用的仓库地址、错误报告发往的地址，和报告里可以写出的 agentd 文件、异常、路由和模型名。C3 `hello.build.git` 取提交，没有时为 `unknown`。`agentic-complex-ui://app/art/` 从 `ui_art` 读。`agentic-complex-ui://app/game-ui/` 是游戏界面贴图（界面零件的贴图、牌桌的牌面、商店图标和 HUD 件）：仓库启动时从 `game_ui` 读，app 里从页面的 `game-ui/` 读；没有时零件是平面方块，牌桌不显示牌。公开 profile 只有 `ui_art`。

牌桌、椅子这些各角色共用的 3D 道具在一个道具包 `cardtable.acchar` 里，不在角色包里，也不在安装包里。打包版里它是可下载组件 `props.cardtable` 载荷里的 `cardtable.acchar`；仓库启动时是环境变量 `AAC_PROPS` 指的文件，没设时是 `<检出>/.local/props/cardtable.acchar`。这个文件在时，外壳每次启动渲染器都带上 `--agentic-complex-props <绝对路径>`，agentd 开牌桌时外壳发 C3 `room`（`open: true`），渲染器打开这个道具包里的牌桌；牌桌的浮层同时出现，她坐好前页面不让开局。文件不在时不带这个参数，开牌桌的回执是失败。

## 开发模式

`--dev-web-server <url>` 让页面改从 vite 开发服务器取：

- 只在从仓库启动时生效（app 包里没有 `distribution.json`）。打包的 app 带上它时记一行 `DEV_WEB ignored` 并照旧读 web-ui 组件。
- 只接受 `127.0.0.1` 或 `localhost` 上带端口的 http 源。
- 页面仍在 `agentic-complex-ui://app/` 上，真桥、来源检查和导航守卫都不变。协议把请求经 `net.fetch` 转给 vite；`art/`、`game-ui/` 和 `characters/` 仍由外壳自己供。
- vite 的回答带开发 CSP：脚本和样式加 `'unsafe-inline'`，`connect-src` 放开 vite 的 HMR websocket。vite 要带 `EF_DEV_HMR_PORT=<端口>` 启动（`web/vite.config.ts`），因为协议 URL 里没有端口。
- 每个页面文档在 `companion.log` 记一行 `DEV_WEB <页面> <- <vite 地址> <状态>`。

`--quit-after <秒>`（1–600）到时记一行 `QUIT_AFTER …`，再像托盘的「退出 Agentic Complex」一样退出。`--no-push-to-talk` 不建按住说话；`--no-attention` 不采样用户的窗口、不注册全局热键，也不建电脑控制；同时带 `--control` 时仍建电脑控制（它只读 agentd 点名的那个窗口）；同时带 `--windows-of <进程号>` 时她只避让、坐上那个进程的窗口。开发控制台默认带这两个参数，见[开发](../development.md#开发运行dev-console)。

## 从 app 包启动

`Contents/Resources/distribution.json` 存在就是从 app 包启动（`src/main/packaged.ts`），不存在就按仓库启动。从 app 包启动时：

1. config.json 在支持目录里。
2. 第一次启动写一个空角色库 `character-libraries/seed-<构建号>/current.json`，构建号取自 `distribution.json` 的 `buildVersion`。以后每次启动，agentd 就绪后在后台删掉角色库里没有角色用到的文件；上次有导入中途停下时，外壳先用 `character_tool.py prune` 把它收拾好再启动别的。
3. config.json 新建时设置都用默认值；已有时保留用户设置。app 自带部分的路径不写进去，每次启动由 `src/main/components.ts` 给出；早先版本写下的删掉。整份先按 `parseConfig` 校验，变了才原子替换（权限 0600）。读不成 JSON 的旧文件先复制成 `config.json.unreadable`，再用默认值写一份新的。
4. 页面从 web-ui 组件的 `ui/` 提供，helper 是 `Contents/MacOS/ac-helper`。

## 桌面浮层

桌面浮层都是透明、无边框、无阴影的窗口，各加载 `stack.html` 的一个路由。跟着她走的有六个（`src/main/desktop/assembly.ts`）：

| 面板 | 路由 | 层级（高于角色窗口） | 内容 |
|---|---|---|---|
| 气泡 | `#/bubble` | 1 | 她的话、快速输入；她隐藏或被全屏挡住时改成菜单栏下的字幕条 |
| 悬停按钮 | `#/dock` | 2 | 指针停在她身上时出现在她身侧的按钮 |
| 命令层 | `#/cmd` | 弹出菜单一级 | 快捷轮盘、镜头与动作，一次一层 |
| 控制台 | `#/console` | 弹出菜单一级 | 菜单栏图标下的卡片 |
| 头顶气泡 | `#/mood` | 1 | feed 的 `mood` 事件（agentd `character/mood_bubble.py`）给出的表情，贴着她头顶；不接收指针，头顶没有空位时不显示；「头顶气泡」关着时不建 |
| 状态小图标 | `#/chip` | 1 | 气泡旁的圆点；指针在她或这一列上时（状态里的 `dock.over`）才列出正在进行的事；她隐藏或「状态图标」关着时不建 |

其余的只在用到时出现：

| 路由 | 窗口 | 什么时候在 |
|---|---|---|
| `#/camera`、`#/photo` | `camera/overlay.ts`、`camera/photo-overlay.ts` | 调整全身或半身、拍照时 |
| `#/annotate` | `annotation-overlay.ts` | 她在别的窗口上画标注时 |
| `#/cards` | `cards-overlay.ts` | 牌桌开着时 |
| `#/dance` | `dance-overlay.ts` | 她在桌面上跳舞时 |
| `#/downloads` | `downloads-overlay.ts` | 有下载在进行时，在主显示器右下角 |
| `#/water` | `water-overlay.ts` | 用户在用无人机朝她喷水时，盖住她所在的那块屏幕 |
| `#/collab` | `stream/panel.ts` | 实时桌面协作时；它有自己的桥，碰不到别的功能 |
| `#/grant` | `grant/guide.ts` | macOS 上带用户给系统权限时 |
| `#/title` | `title/overlay.ts` | 换角色时；没有桥，名字写在 URL 里 |
| `#/visitor` | `visitor-overlay.ts` | feed 的 `visitor` 事件（agentd `character/visitor.py`）叫来小龙时，在她那块屏幕离她远的下角；点它就走，不取键盘；「傻龙串门」关着、她隐藏或有全屏应用时不来 |

- macOS 上面板是 `type: 'panel'` 加 `setPreventsActivation`，显示在所有 Space 和全屏 app 之上（`platform/index.ts` 的 `overlayOptions`、`makeOverlay`）。
- 面板平时点穿，显示着时带 `forward`（`setIgnoreMouseEvents(true, {forward: true})`），系统把鼠标移动也转发给它；藏着时不带。Windows 上只要有一个窗口带 `forward`，整台电脑的每次鼠标移动都要先经过主进程的主线程，它一忙，用户在别的程序里的鼠标也会顿，所以那里显示着的面板也只在指针离它的交互区 200 点以内时才带，离开到 240 点外去掉；它不接点击时（全部点穿、头顶的心情）不带。指针在页面报的交互区里才接点击：主进程在跟随时钟每跳一次时查（每秒至少 30 次），带 `forward` 时在转发来的每次鼠标移动时也查，点得再快也接得住。页面经 `window.setInteractiveRegions`、`window.setContentSize` 报交互区和内容大小。
- 位置跟着她走：身体框和脸来自 C3 的 `hit_capsules`，是否在走来自 `moving`；她在走、被拖或镜头在转时跟随时钟每秒 60 次，其余时候 30 次；规则在 `common/desktop-follow.ts` 和 `common/desktop-layout.ts`，算出的锚点推给页面的 `window.onAnchor`。她的头进了另一块屏幕，浮层立刻跟过去。用户正在某个浮层里打字或指着它时，浮层都留在原处，用完或它所在的屏幕没了再跟过去。移动超过 240 点或换了屏幕时，浮层在原处淡出、到新位置淡入（`panel.ts`，各 120 ms），其间点击落到后面的窗口，近处才滑动。她还有一部分在屏幕上就不算离屏；她占满屏幕时，气泡和悬停按钮留在她的脸和胸口旁；还没收到她的位置时（最多等 10 秒），只排用户打开的输入框和命令层；气泡页等到那时才加载，卡片不会在看不见时就到了时间。状态列给别的浮层让位：它自己的位置（包括用户拖到的位置）压着气泡、悬停按钮、协作面板、标注或下载小窗时，它去最近的空位，用户正在对话窗里打字时也一样；让开后回到原位。气泡不会因此离开她：她身边的位置压着协作面板、标注或下载小窗时，它最多滑开 240 点，再不够就留在她身边。
- 卡片由 agentd 出（`daemon/stack_view.py`：审批、提醒和各类提示），页面读 `GET /stack`，之后跟 feed 的 `stack` 事件；普通问题只计数，在任务页处理，新完成的结果另给外壳一行标题，用于提示音和系统通知。feed 里只留最新一份 `stack`。外壳的 `common/stack-source.ts` 也读 `GET /stack`，只管菜单栏计数、提示音和系统通知，并自己发几种卡（按住说话的提示、拖给她的东西、通知）。读取期间来了 `stack` 事件时，读到的旧结果丢弃。
- 键盘：面板平时不取焦点；打开命令层时面板直接成为 key。成为 key 用面板窗口的 `focus()`，不激活本 app，前台 app 不变。她的提问卡和快速输入的输入框在每次按下时用 `window.takeKey` 取键盘（从本 app 的另一个窗口点回来，光点一下拿不到），不算打开快速输入。`window.releaseKey` 交还键盘。快速输入开着时，在它、她、状态列和悬停按钮以外点一下（按下后移动不超过 6 点），外壳发 `leaveInput`（`from: 'outside'`）；框有键盘时再按快捷键也发（`from: 'hotkey'`）。关不关由页面定：`outside` 只关空的输入框，`hotkey` 都关，草稿保留。
- 拖动：页面报 `drag: true` 的交互区可以拖动面板。松手时离默认位置不到 12 pt 回到默认位置；离她的身体框超过 400 pt 就钉在那里；否则记下相对她的一侧和间距（最多 240 pt），之后跟着她走都保持这个偏移。偏移跨启动保留，按 `desktopPanelOffset.v3.<面板>` 存在支持目录的 `desktop-offsets.json`。

## 托盘与菜单

macOS 菜单栏图标和 Windows 托盘图标都由左键开关控制台，提供对话、消息和角色切换。桌面浮层中，只有显示着的控制台和快捷轮盘能调用 `character.switchTo`。右键先收起控制台，再打开原生菜单，提供显隐、恢复、设置、更新和退出等操作。没有桌面浮层时，左键也打开原生菜单（`desktop/tray.ts`）。

## 角色页预览

macOS 上主窗口的角色页的预览由桌面渲染器进程（`MacOS/AgenticComplexMetalAvatar`）提供，经 Mach port rendezvous 与 Electron 主进程连接：主进程用 `<bundle id>.preview.<pid>` 注册（check in）端口名，渲染器从 `--agentic-complex-preview-rendezvous` 参数取得这个名字并查找它；帧是 IOSurface。预览不需要把渲染器放进 Electron.app，开发控制台起的外壳与打包版走同一条路径。

主进程把每帧的 IOSurface 用 `sharedTexture.importSharedTexture` 导入，经 `sendSharedTexture` 交给主窗口，preload 把它画进页面报的矩形。窗口隐藏、最小化或页面隐藏预览时发 `pause`，回来时发 `resume`。Windows 上预览走渲染器的 C3 连接（`src/main/preview/pipe.ts`），帧是 NT 句柄。

预览按桌面的渲染比例画；离开屏幕 20 秒后释放连接，服务断开而页面仍在显示时每秒重连一次，最多 20 次；这期间还在载入的预览继续等：重新去连后 15 秒没有第一帧，报 `preview_first_frame_timeout`；连上又断、20 次用完，报 `preview_disconnected`。

画面设置改了，预览不重新装载她：主进程发 `look`，渲染端给已经装好的她换上，舞接着跳（`src/main/preview/session.ts`）。她装载时才用得上的设置（`look.build`）改了才重新装载，装好后回到原来的位置，播放或暂停照旧。

## 桌面上的舞

`src/main/ops/avatar.ts` 的 `PlaylistHost` 管播放队列。设置、装包等要求渲染器重启时，播放器（`src/common/playlist.ts`）留着这一次播放、跳到的位置和它在队列里的位置，她回来后用 `play_action` 的 `at_s` 从那里接着放，原来暂停着的带上 `paused`，停在那里不出声。这期间队列、插到下一支的舞和剩余支数照常可以改。队列的下一支已经在制作时，改为放那一支。跳着的舞已从队列里删掉也接着放，之后从它原来的位置接着放队列；接着放的舞还没报出位置又重启一次，仍从那里接着放。不在队列里、单独放的舞由 `PlaylistHost` 自己留着。用户点了停止（重启前一刻点的也算）、隐藏了她、另放了一支，渲染器没起来，或 60 秒内没回来，就不接着放。渲染器自己崩溃时不接着放，外部智能体让她跳的舞也不接着放：agentd 已经告诉它舞断了。

跳到一半开关舞蹈自带的镜头时，`mmd.setMedia` 同时告诉桌面和预览：预览收到 `camera`；桌面在打开时收到 `camera`，关掉时收到 `view`，里面是存下的机位，没有存就是正面全身。渲染端用 0.8 秒从一个镜头过到另一个。

按舞记的画面和机位在 `dances` 的存档里（`protocol/ui-bridge/dances.mts` 的 `looks`、`views`）。有自己画面的舞开始时，`src/main/renderer/dance-look.ts` 把它盖在存下的设置上发 `set_render`，跳完发回平常的。机位随 `play_action` 的 `view` 给渲染端，只用在跟着她走的镜头上；跳到一半改机位发 `control_action` 的 `view`；正用着自带镜头的舞不发，画面不动。预览里拖滑杆时，`avatar.preview.look` 把还没存的值盖上去，不写设置；页面换了一支舞就丢掉这些值。拍照面板里选的滤镜在面板开着时一直有效，不管哪支舞开始或结束。

## 平台 helper

`ac-helper` 是外壳和系统之间的一层：macOS 版是 Swift 写的 `app/helpers/mac`，Windows 版是 C++ 写的 `app/helpers/windows`（`ac-helper.exe`）。主进程启动它，经 stdin 和 stdout 用 C12 的 NDJSON 协议对话；stderr 是它的日志。helper 只调系统 API、回原始读数，策略都在主进程。

- macOS：AppKit 的 op 和各种 watch 在主线程上跑，helper 一直跑着主线程的 run loop；其余 op 在并发队列上跑。
- macOS 的语音识别器在 `Voice.swift` 的 `Mic.recognizer` 一处选定：macOS 26 起是系统的（`AppleSpeech.swift`），之前是 SenseVoice（`SenseVoice.swift`），规则和 Windows 的 `ops_voice.cpp` 相同。SenseVoice 经 sherpa-onnx 在 CPU 上跑，第一次用到时才加载动态库；模型由 agentd 的 `/recognizer/model` 下载到它状态目录旁的 `voice-models/`，外壳启动 helper 时用 `AC_HELPER_MODELS_DIR` 告诉它这个目录。外壳用 `platform/index.ts` 的 `usesSenseVoice` 判断同一件事，改动时两处一起改。
- Windows：除 `hello`、`cancel`、`shutdown` 外，每个请求在自己的线程上跑；开关同一种监听的请求和开关按住说话的请求例外，按收到的顺序一个跑完再跑下一个，排队中的也不会被 `cancel` 撤掉（`ax.watch` 除外）。一把锁管 stdout 和在途请求的集合，所以每个请求恰好有一个回答：来自处理函数、`cancel`（`cancelled`）或 `shutdown`（先对所有在途请求回 `cancelled`，再回自己）。
- Windows 版用自己写的约 400 行 JSON 解析器，不引第三方单头文件：C12 要分清 `1` 和 `1.0`、拒绝 NaN 和过深嵌套、原样传 UTF-8，也省去第三方代码的许可和更新管理。

## 平台 helper 与权限

- 系统的权限框写的是 app（helper 的责任进程），不是 helper。从终端启动 helper 时，授权算在终端上。
- `permissions.status` 把 helper 的读数换成网页的取值（`src/main/ops/permissions.ts`）：`notApplicable` 换成 `unsupported`；系统分不出屏幕录制和辅助功能是被拒绝还是没问过，所以没允许时，这次运行里问过的是 `denied`，没问过的是 `notDetermined`。通知权限 Electron 读不到，由 helper 读：macOS 上是 app 的通知授权，`permissions.request` 由 helper 弹出系统询问（helper 不在 `.app` 里运行时读数是 `notApplicable`）；Windows 上是 app 的 toast 设置，关掉时是 `denied`，`permissions.request` 回 `unsupported`，只能在系统设置里改。Windows 上网页只列麦克风和通知两项。
- `permissions.openSettings` 打开系统设置的对应页。macOS 上屏幕录制和辅助功能两页先调一次 helper 的 `permissions.request`，app 才会出现在那一页的列表里。Windows 上只有麦克风（`ms-settings:privacy-microphone`）和通知（`ms-settings:notifications`）两页，其他页回 `failed`。

## 坐标系

- 放置空间（`src/common/placement.ts`）是一个全局空间，y 向上，主屏在前。
- C3：macOS 上是 AppKit 点、y 向上，和放置空间相同；Windows 上是物理像素、y 向下，外壳经 `screen.dipToScreenRect` 换算再把 y 取负（`src/main/platform/screens.ts`）。
- helper：原点在主屏左上、y 向下。主进程按平台换成 C3 坐标：macOS 上翻成 AppKit 坐标，Windows 上不变（`common/attention.ts` 的 `HelperY`）。

## 隐私规则

attention 采样（每 2 秒一拍，读前台窗口、标题和输入计数）：

- 黑名单 `<agentd_state_dir>/blacklist.json` 按 bundle、app 名、域名及子域、标题里的词过滤。外壳自己的进程和自己的 bundle 总是隐藏。
- 平时只问 Chrome（Windows 上还有 Edge）的网址和无痕状态。可能无痕的窗口不带标题：别的浏览器，和认不出程序的 Windows 商店应用；前台是无痕窗口时整个前台记为 `<hidden>`；无痕状态未知的浏览器只发 app 和 bundle id。
- 哪些应用算浏览器只有一份名单：`protocol/C12-platform-helper/ops.json` 的 `browsers`，外壳、agentd 的「浏览网页」分类和 macOS helper 都用它生成的表。要加一个浏览器就加在那里；名单里没有的应用，它的窗口当作不是无痕的。
- 安全输入时不发标题。标题原样发给 agentd，由它遮蔽、截短后再存（见 [agentd](agentd.md)）。
- 被隐藏的前台窗口在鼠标下时，鼠标下的窗口也隐藏。
- agentd 回答屏幕采集开着之前、以及回答暂停之后，外壳只发粗粒度一拍，不读标题、不装 AX 监听、不录时间线。

屏幕上下文（读前台窗口的文字、OCR、截图）：

- 黑名单（含自己的进程）、无痕、无痕状态未知的浏览器、安全输入时不读也不发。
- 密码控件的节点不发。文字和标题原样发给 agentd，由它遮蔽后再存。
- 保存设置后外壳只发一次 `POST /settings/changed`；agentd 重读 config.json，用户收窄同意范围时撤回已发的内容。
- 读选区时，剪贴板里标了保密或临时的内容不读。
- 每次读窗口文字、OCR、截图前后和每次发送前再查一次暂停；期间暂停了就丢掉这次结果。用户主动发起的屏幕识读不受观察暂停影响。

带 `--no-attention` 启动时以上采样都不建，helper 收不到读窗口的请求；同时带 `--windows-of <进程号>` 时只采窗口场景，helper 只列那个进程的窗口，不读标题、控件和输入。

## 电脑控制

`src/common/computer-control.ts` 是插件开关、快照和请求检查的纯规则，`src/main/control/` 调 helper。agentd 一侧的租约和撤销见[工具网关](tool-gateway.md)。外壳一侧的规则：

- 打开「屏幕识读」或「电脑操作」就是同意，不逐窗口或逐会话授权：任一项开着就能读（观察、读值），「电脑操作」开着才能动手。窗口图片另要 `share_screenshots`（「附带截图」）开着，关着时 `desktop_observe` 只回控件，带 `image_withheld: "screenshots_off"`；用户正在共享的窗口用共享画面，不看这个开关。功能关着时回 `disabled`，文案说明去「功能」打开哪一项；同时在执行的请求超过 4 个时回 `bridge_busy`。
- 快照 60 s 过期，绑定会话和窗口，每个会话对一个窗口只留最近一张；每次动作后，这个会话的全部快照和各会话对这个窗口的快照都作废。
- 浏览器窗口每次读和每次动手前都用带 `window_id` 的 `browser.front_tab` 重新问网页：确定是无痕窗口回 `private_window`，读不到网址回 `page_unreadable`，读得到网址而无痕状态未知时照常。桌面协作的画面用同一条规则决定遮不遮一个浏览器窗口。黑名单里的 app、网站和窗口标题回 `blacklisted`；有标题规则而读不到标题时也回 `blacklisted`。外壳自己的进程不能当目标。窗口变了回 `target_changed`。
- 用户自己按键、点击或滚动时手上的动作立即中止（`user_paused`）、快照作废，下一次动作要先重新观察。helper 不给输入监控时不执行动作（`input_monitor_unavailable`）。密码控件、安全输入、前台和遮挡由 helper 判断。
- 停止（主窗口顶栏的「停止」）、agentd 的 `desktop_cancel` 和用户接管立即打断：在途请求回 `stopped`，已发给 helper 的 `control.act` 收到 C12 `cancel`；停止之前开始的 run 到结束为止、own 会话到 agentd 释放它为止，一律回 `stopped`。

## 全局热键

外壳在桌面浮层起来之后用 Electron 的 `globalShortcut` 注册这些热键，设置里可以改。

| config.json 键 | 默认 | 作用 |
|---|---|---|
| `hotkey_quick_input` | `control+option+space` | 打开快速输入 |
| `hotkey_look` | `control+option+l` | 屏幕识读：读前台窗口并回答 |
| `hotkey_toggle_avatar` | `control+option+h` | 显示或隐藏角色 |
| `hotkey_click_through` | `control+option+p` | 临时全部点穿 |
| `hotkey_radial_menu` | `control+option+r` | 打开或收起快捷轮盘 |
| `hotkey_selection` | `control+option+s` | 读取选中文字，随快速输入发出 |
| `hotkey_talk` | 空 | 点按语音输入：按一下开始，再按一下发送（按住说话可用时才注册） |
| `voice_hotkey` | macOS `right_option`，Windows `right_control` | 按住说话（经 helper 注册） |

空值不注册。注册失败（被别的程序占用或不是热键）的名字在设置页标出，启动时合成一条系统通知，同一次运行不重复；保存一个注册不了的键时再通知一次。带 `--no-attention` 时一个都不注册。

## 按住说话

`src/common/push-to-talk.ts` 组合 helper 的 op：

- agentd 在运行、helper 握过手时用 `voice_hotkey` 注册。单键（`right_option`，Windows 上还有 `right_control`）按满 0.15 s 才开始；组合键立即开始。
- 麦克风已允许就开始录音，没决定时先弹系统框、这次不录。权限、识别模型和输入设备都在时，`mic.start` 前先 `POST /speech/hold`（`on: true`，每 4 s 再发一次；agentd 过 10 s 没收到就自己放开），再发 C3 `stop_speech`：她不出声，这一回合照常进行。麦克风等 hold 有了回音才打开，最多等 0.1 s，免得录进她最后的声音。agentd 没有接受 hold 时，被切断的那一句不会再说，所以这次按下就和短按一样打断她。录音提示在 `mic.start` 发出时才出现；还没到这一步就松开，这次什么也没录，提示说语音输入没能启动，按住不到 0.3 s 的则说太短。
- helper 报 `speech.started`（Apple 的识别器认出字、SenseVoice 的语音检测听到人声；`began_at` 不早于发出 `stop_speech` 的时刻；更早的可能是录进去的她自己的声音，只留在录音里）、松开后识别出文字、短按（不到 0.3 s）或按 Esc 时打断她：C3 `stop_speech` 加 `POST /turn/cancel`（`reason: "barge_in"`），每次按下最多一次。其他结束方式发 `on: false`，她从被打断的那一句重新说起。
- `mic.start` 要等识别器就绪才回话，麦克风在这之前已经在录。这时松开就发 `mic.pause`，之后的声音不收，已录的照样识别；`mic.start` 回话前又按下就接着录。
- 松开后按住不到 0.3 s 或没有识别出文字就不发，否则 `POST /say`（`source: "voice"`）。每次发送带一个新的 `Idempotency-Key`，连接断了用同一个键再发一次。
- 按下那一刻（按一下说话是第一次按下）记下前台窗口，发送时作为 `look_window` 带上。这句话问到屏幕上的东西（agentd 的 `about_screen` 按中、英、日的字词判断），她就先读这个窗口的文字和控件再回答；没问到就不读，只把窗口的 pid 和编号写进这一轮的材料，模型要看时自己调 `desktop_observe`。窗口的来源：观察开着时取最近一次注意力采样的前台窗口；观察暂停（免打扰、她被隐藏，或 agentd 还没回过）时当场向助手读一次，这一窗只给这一轮用。「屏幕识读」关着、前台是外壳自己的窗口、或读不到窗口号或 pid 时不带。黑名单、无痕窗口和安全输入由 agentd 和读屏路径拒绝，这一回合照常回答，只是没有屏幕内容。
- 页面上的四个麦克风按钮（悬停按钮、对话页、快速输入、协作栏）只报 `down`、`up`、`end`，规则都在 `PushToTalk.button`：按住 0.3 s 以上，松开就结束；更早松开就继续听，到 helper 的 `mic.silence`、再按一次或 Esc 为止；一次最长 2 分钟。
- 协作进行时，按键和悬停按钮的录音写进协作栏（`stream/bar.ts`），不发 `/say`；协作栏听完一句就发出；上一句还在路上时，这一句接着自动发，中间静过音、开过会或锁过屏就留给用户自己发。一句发出后没收到回音，它在下一句开始前用原来的编号单独再发一次，agentd 不会做两遍；打字写的，或之后按过停止、暂停过的，等用户自己发，编号不变；录音结束的消息没送到时，每 2 s 再发一次。打开「协作时一直听我说」（`live_open_mic`）后，协作栏自己录：认出第一个字才告诉 agentd，任何别的录音都先于它；她出声时、出声后 0.3 s 内（系统能从录音里去掉电脑自己的声音时照常听），以及静音、待命、暂停、有卡片、用户在输入框里写字或留着文字、锁屏、开会、整个应用被隐藏、别的程序在用麦克风时，麦克风关着；协作栏还没画出来时也关着。
- 协作范围是「当前窗口」时，每次看都向助手现读哪个窗口在最前，不用心跳上一次的读数。画面只有这个窗口和它自己的菜单、弹出框、对话页（`frames.ts` 的 `partOf`）：盖在上面、没有标题的同应用窗口，和系统说属于它的窗口（`windows.list` 的 `belongs_to`，直接属于或经过别的窗口）。别的窗口都遮住，包括同一个应用的另一份文稿，和系统没说属于谁的对话框。前台的窗口或网页变了，或者有一次读取被拒绝，在那之前拍的画面不送出：等下一张；屏幕静止时等 0.3 秒。在 macOS 上，屏幕静止、手上那帧还按上一个区域裁着时，外壳请助手重出一帧（`HelperDisplays.refresh`）。别的应用在两次看之间到过最前，也算变了（助手的 `workspace.changed`）。共享整个屏幕时，只有屏上可能有、或可能有过被排除的内容才这样做：两次看之间到过最前的应用，可能开过一个已经关掉的窗口；开始采集之前先看一次，被排除的窗口在第一张画面之后才移开，那张也不送。
- 用户结束协作时，外壳先停掉共享和操作监听，再告诉 agentd（`LiveStream.withdraw`）；agentd 没收到，它下一次说协作还开着时，外壳再请它结束，不重新共享。
- 协作里她正在做什么、上一个请求因为缺什么而结束，都由 agentd 给出（`live.notice` 和 `/live/state` 里的 `step`、`need`）。`LiveStream` 丢掉比本次协作最新一步更早的，其余交给协作栏，页面从 `BarView.step` 和 `need` 读到，写成一行字。一个阶段接在另一个后面时，满 0.3 s（`STAGE_MS`）才显示；要用户动手的（`user`、`count`）马上显示；请求结束后不再有阶段。她边做边说的话只随面板的私下读取而来，通知里除了阶段还有别的变化时外壳才再读一次。协作栏的动作 `settings` 打开能补上所缺权限的地方：辅助功能和输入监控是系统设置里的那一页（macOS），电脑操作是功能页。用户的输入让她让路时，外壳告诉 agentd 是哪一种（`kind`：`move`、`drag`、`press`、`scroll`、`key`）。
- 协作的画面（`stream/frames.ts`）：她的一步从发出到助手答复之间不送画面。之后送出的第一张，要么拍摄时间晚于答复，要么截屏已经停稳 0.3 s（`PUSH_LAG_MS`），那时最后一张就是现在的屏幕：静止的屏幕不会再送新画面。画面里已经排除的窗口不再遮，重新可以显示的窗口照旧遮到新画面到来；窗口只是关掉时不重新配置截屏。她自己的窗口刚打开、盖住正在操作的窗口时，最多等 1 s（`LEAVE_OUT_MS`），让截屏先把它排除。
- 协作里什么时候出新图（`preload/capture.ts` 的 `difference`）：媒体页把现在的画面和上次送出的那张按送给模型的大小相减，有一处不同就出，多一个字、打一个勾也算。只有文字光标不同：它在一个地方第一次闪出一张，接着闪不再出。光标和字母 l 一样是一条细竖线，所以同一个地方的细竖线变了以后留满 1.5 s（`BLINK_MS`）就不当作闪，也出；1.5 s 里没变过的细竖线再变，马上就出。
- 协作里多久看一次屏幕（`stream/frames.ts`）：她做事时每 0.1 s 一次（`BUSY_MS`），没在做事时每 0.5 s 一次（`IDLE_MS`）；画面一变就马上看，不等到下一次：截屏送来新画面，媒体页先自己比，真的变了才告诉外壳（`MEDIA_CHANGED`），macOS 上助手推来的画面和 Windows 上 Chromium 的轨道都是这样；屏幕不动时没有新画面，也就不多看。一直在变的屏幕（放视频、滚动）最多接连马上看 5 次（`AT_ONCE`），之后还是按原来的间隔看，这段时间媒体页不替外壳比。
- 每张协作画面带上 `changed`：主视图里有多少个 32×32 像素的方格和上一张不同，细长的一条（一行字、进度条、光标）算 0，没有比过是 `null`。agentd 用它分清画面是在动，还是只有一个小图标在转。
- 协作画面的大小（`common/capture.ts` 的 `desktopLayout`）：主视图的长边，按点（100% 缩放时的像素）算是那块屏长边的 1.05 倍，11 号字也认得出；至少 1568 像素，但不超过屏幕自己的像素。其他屏幕在右边排成一条，最宽 320 像素。整张画面不超过 agentd 给的上限，放不下时主视图缩小。
- 用户的操作（`withActivity`）只在最前面的窗口正在共享，或协作栏在最前面时附上；助手没报出窗口标题的操作不记。
- 对话页和快速输入里的麦克风走桥 `desktop.dictate`：同一套录音，识别出的文字或失败原因只回给那个输入框，不发 `/say`、不记前台窗口、不进协作栏；她旁边只出带按钮的卡片（下载识别模型、没有麦克风权限）。

## 屏幕识读

`hotkey_look`、悬停键「看屏幕」、主页上的「屏幕识读」键和 ⌘K 的「搜索」 都走 `ContextCapturer.look`，只要「屏幕识读」开着，不需要「屏幕感知」：

- 当场向助手读一次前台窗口；前台是外壳自己的窗口时，取 `windows.list` 里它后面的第一个窗口。
- `lookRefusal` 先判断能不能读：黑名单和安全输入一律拒绝；控件走 `control.observe`，要辅助功能权限，屏幕识读不用它读浏览器；控件读不了时要「附带截图」开着、不是无痕（或分不清是不是无痕的）浏览器窗口。观察暂停（免打扰、她被隐藏）不挡用户主动发起的识读；锁屏或显示器睡眠时不读。浏览器窗口的网址和无痕状态当场问浏览器，因为换标签页不换窗口号；读到文字或截到图之后再查一次这个窗口，变了就不发。拒绝时不发请求：桌面入口在气泡里写原因，主窗口用提示条写。
- 能读就发 `POST /say`：`text` 是「请查看当前窗口」，`look: true`，`look_window` 带窗口号、pid、应用和标题。agentd 先读控件，读不到再要这个窗口的截图；应用和标题只用来对黑名单，不写进轨迹。
- 对话页的「附带当前屏幕识读」和要屏幕的插件动作（快速输入的「/」和 ⌘K）发送前经 `app.lookTarget` 取同一个窗口，随这一句的 `look_window` 发出；同样的规则拒绝时这一句不发，写明原因。快速输入附着窗口时，插件动作带的是附着的那个窗口，由 agentd 和读屏路径判断能不能读。

## 外置服务

TTS（`tts_api` GPT-SoVITS 接口、`tts_openai` OpenAI 兼容接口、`tts_breeze` Breeze 服务）、动作生成服务 ARDY/Kimodo（`motion`）、视频动捕服务（`mocap`）和兼容 OpenAI 的模型 API（`llm`）在 agent 之外运行。config.json 的 `services.<id>` 描述每个服务，「功能」页和「设置 › AI 引擎」改写它。

- 字段：`mode`、`url`、`command`（argv 数组）、`cwd`。没写的字段取默认值，未知字段和类型不对的字段使 config.json 不通过校验（`src/common/config.ts` 的 `serviceRecord`）。旧版本存的 `ssh` 记录按 `url` 读，地址不变。
- 四种接法由 `mode` 决定：`off` 关闭；`app` 只给 `motion` 和 `mocap`（它们的默认值），由 agentd 运行装好的组件 `service.motion`、`service.mocap`，见[角色包工具和动作生成](characters.md)；`url` 直连 `url`，外壳不起进程；`local` 由外壳在本机运行 `command`。
- 校验：`url` 是 http、https、ws 或 wss 地址。`local` 下 `url` 必须是回环地址并写端口，`command` 不能为空。`llm` 走 http 时只许回环地址，别的主机要用 https。
- 进程管理（`src/main/services/supervisor.ts` 的 `ServiceSupervisor`，每个服务一个）：`local` 下用 runtime.python 跑 `app/Resources/parent_watch.py`，由它在 `cwd` 里运行 `command`，端口开始监听才算在运行。外壳退出时进程一起退出。
- 端口已被占用时状态是「端口 <端口> 被占用」。`cwd` 不存在时状态是「工作目录不存在 <cwd>」。
- 崩溃后按 agentd 的退避重启。停止时先 SIGTERM，4 s 后 SIGKILL。
- 外壳管理的服务（`local`）的输出写进 `logs/services.log`；`app` 模式由 agentd 运行，输出追加到状态目录的 `motion-run/logs/server.out`、`mocap-run/logs/server.out`。
- bridge op（`protocol/ui-bridge/ops.json`，实现在 `src/main/ops/services.ts`）：`services.read` 读 config.json 里的各个记录，没写的取默认值；`services.save` 存一个记录，并重启这个服务；语音服务的记录由运行中的 agentd 重读，其他的重启 agentd；`services.start`、`services.stop`、`services.restart` 启停一个服务。`app.runtime` 的 `services` 给出各服务的状态。
- agentd 自己从 config.json 读服务、插件开关和 `voice_provider`，外壳不作为参数传（C9）。

## 单实例与页面守卫

- 每个支持目录一个外壳：`app.requestSingleInstanceLock` 在 `userData` 设到 `<支持目录>/electron` 之后取锁，所以带不同 `--config` 的运行互不阻挡。取不到锁时记 `LOCKED …` 并以 0 退出。
- 页面守卫（`src/main/web-guard.ts`）：导航只放行 `agentic-complex-ui://app`，http(s) 链接交给系统浏览器；页面不能开新窗口；右键菜单只在可编辑处和有选中文字时出现。
- 页面的错误级控制台消息写进页面日志目录的 `ui.log`：每分钟最多 60 条，每条截到 4096 个字符，满 1 MiB 时移到 `ui.log.1`。

## 日志与错误记录

- `<支持目录>/logs/` 下的 `.log` 超过 20 MiB 时移到 `.log.1`（只留一代）：外壳启动时看一次，运行中至多每分钟看一次；子进程开着的（`avatar.log`、`agentd.log` 等）复制到 `.1` 后原地清空，子进程接着从头写。
- 错误记录 `logs/error.jsonl`（`src/common/error-record.ts`），每行一个 JSON：`{t, component, code, message, detail?, turn_id?, trace_id?, req?, stage?, exit?, cause?, errno?, errors?, pid?, up?, engine?, build?, count}`。`t` 是 ISO 时间；`component` 是 `shell`、`renderer-link`、`bridge`、`page`、`agentd`、`host`、`helper` 之一；`message` 截到 300 字符，`detail` 截到 500。不写提示词、工具输入、op 参数和密钥。
- 出错的位置和原因（`protocol/errors/fault.ts`，agentd 的是 `infra/fault.py`）：`errors` 是异常链，根因在前，每段 `{type, at}`，`at` 是应用自己代码的 `文件:行:列`，原生代码是 `模块+0x偏移`，最里层在前；`cause`、`stage` 取自 `protocol/errors/faults.json`；`errno` 是系统或 SQLite 的错误名，原生进程的是 Vulkan 的错误名或 `HR_<HRESULT>`；`exit` 是退出码或信号；`build` 是 `<版本>[-<构建>]+<提交>`。
- 同一 (`component`, `code`, `message`, `stage`, `exit`, `cause`, `errno`, 位置) 第一次出现时立即写一行，`count` 为 1；之后 60 s 内的重复在这一分钟结束时合成一行，`count` 是重复次数，持续重复时每分钟一行。一种错误的总次数是各行 `count` 之和。外壳退出时写出还没写的次数。
- `code` 只用下表（`ERROR_CODES`）：

| code | 谁写 | message |
|---|---|---|
| `op_failed` | bridge：页面调用的 op 失败 | `<op> <bridge 错误码>`，`req` 是 op；原因是外壳自己的一句固定文案时，`detail` 是它的文案键（如 `appMain:shared.disconnected`），其余原因可能含隐私，不写 |
| `host_exit` | host：渲染器自己退出（非 0 或被信号结束） | `status=<n>` 或 `signal=<n>`，`detail` 是这次运行输出里最后一行 `error:` |
| `host_message_rejected` | renderer-link：渲染器发来不合 C3 的消息 | `type=<类型> why=<字段或原因>` |
| `permission_denied` | helper：缺系统权限 | `<权限> <op>`，权限是 `accessibility`、`screenRecording`、`inputMonitoring`、`microphone`，`req` 是 op |
| `page_exception` | page：页面抛出的异常（错误边界接到的和未捕获的） | `[<路由>: ]<类型: 消息>`，`detail` 是组件栈第一帧或来源 |
| `shell_exception` | shell：主进程里没接住的异常或 Promise 拒绝 | `<消息>`，`detail` 是第一个栈帧 |
| `shell_process_gone` | shell：外壳的页面、GPU 或 utility 进程自己结束（正常退出、被别的程序结束和 app 退出时的不记），`req` 是哪个页面或进程；主进程上一次运行时崩溃，下次启动按转储补记；页面卡住 10 秒以上没有恢复 | `<类型> <原因> status=<n>`、`main <异常>` 或 `page <界面> unresponsive` |
| `agentd_exit` | agentd：agentd 自己退出 | `status=<n>` 或 `signal=<名字>`，`detail` 是它最后一段 traceback 或 `error:` 行 |
| `agentd_unresponsive` | agentd：agentd 就绪后 60 秒没有回答，被外壳结束后重启 | `no /health answer for 60 s: ` 后接 `status=<n>` 或 `signal=<n>` |
| `helper_exit` | helper：平台 helper 自己退出，或因为不回应、发来不合协议的消息被外壳结束 | `status=<n>` 或 `signal=<名字>`，`detail` 是它 stderr 的末尾或被结束的原因，`req` 是没有回应的 op |
| `switch_failed` | shell：角色切换失败 | `<原角色> -> <目标角色> <code>`，`code` 取自 `protocol/errors/errors.json`，`detail` 是它的细节；`stage` 是在等新渲染器连上（`hello`）还是等它回答（`waiting_for_reply`） |
| `preview_failed` | shell：角色页实时预览失败 | `<角色> <code>`，`code` 同上 |
| `startup_failed` | agentd、host、shell：agentd 拒绝启动，渲染器启动后没有应答，或安装版自己没能准备好 | `<部分> <原因>` |
| `install_failed` | shell：更新没能检查、下载或装上（`stage` 是哪一步） | `update`，`detail` 是原因 |
| `part_failed` | host、helper：画面程序或系统助手的一部分出错，其余照常运行 | 部分的名字（`protocol/errors/faults.json` 的 `parts`），或助手的 op、事件；`req` 同值，`detail` 是错误原文 |
| `internal_error` | agentd：导入、舞蹈、换装等命令行工具因自己的错误结束 | `<脚本> <命令>`，`detail` 是它 stderr 的末尾 |
| `import_failed` | shell：角色包没导入 | `<code>`，`code` 同上 |

- 降噪：同一连接上的 `rejected type=… why=…` 每种每分钟至多一行，跳过的条数记在下一行的 `(+N more)`。`desk: <面板> frame` 每个面板每分钟至多一行（最新的位置），角色页预览的帧率行每次加载第一条之后每分钟至多一行。
- 系统或用户结束的进程不记：退出方式在 `protocol/errors/faults.json` 的 `outside_exits` 里，或者 Windows 发出结束会话的询问、或有进程以 `session_exits` 里的方式退出后 2 分钟内，又没有留下自己的错误（报错堆栈、`error:` 行或崩溃）。supervisor 的日志里仍有 `exit child=` 一行。
- 画面程序和系统助手出错后继续运行时，在自己的日志里写一行 `fault <部分> <Unix 秒>: <错误>`。外壳（`src/main/child-faults.ts`）在每次发错误报告之前和退出时读出新的行，记成 `part_failed`。只写程序自己的错，角色包内容和用户文件的问题写普通日志。
- 外壳接住错误后继续运行的地方调用 `log.ts` 的 `slip(error)`：程序自己的错（`TypeError`、`ReferenceError`、`RangeError`）记成 `shell_exception`，网络、文件和拒绝不记。内置引擎 Pi 的运行脚本（`pi_runner.mjs`）按同样的规则用 `fault` 帧告诉 agentd 错误的类型和它在脚本里的位置，agentd 记成 `internal_error`；模型返回的错误不算。
- 「复制诊断信息」只给结构化摘要：版本、构建、平台、各子进程状态码、`error.jsonl` 和 `agentd-error.jsonl` 里每个错误码的次数和最近一次时间、崩溃转储的文件名；不含日志原文和错误 detail。
- 错误报告（`src/main/reports.ts`）：启动 1 分钟后和之后每小时，把两份错误记录里新出现的错误做成报告发出去，每处错误每天一次、每天最多 10 份。报告由 `src/common/report.ts` 逐个值重新生成：值要在编进这个构建的表里，或是范围内的数字，记录里的文字一律不用。进程退出、切换角色、画面和本地模型的错误另带电脑配置、内存和模型版本：`src/main/machine-log.ts` 在渲染器运行、角色没隐藏、开关开着时每 10 秒读一次内存占用，留 70 分钟，退出时存进 `logs/memory.json`；报告用出错的进程最后一次、60 秒以内的读数，写成档位；进程刚启动就出错、没有读数时，只写整机的。首次告知还没显示过、开关关着、读不出设置或从源码运行时不发。状态和最近 30 天发出的报告在 `logs/reports.json`；打开开关时这个文件写不进去，就把打开的时间记在 `config.json`（`error_reports_from`）。接收端在 `tools/report-server/`。
- 崩溃转储（`src/main/crash.ts`）：Electron 的 crashReporter 把主进程、页面、GPU 和 utility 进程的转储写到 `logs/crashes`，不上传，只留最新 3 份；「删除所有本地数据」也删它们。

## 退出

SIGTERM 和 SIGINT 每次收到都调 `app.quit()`，和托盘的「退出 Agentic Complex」走同一条路：`will-quit` 先停渲染器、agentd 和 helper（`src/main/index.ts`）。Electron 自己的处理器只接第一次信号，之后恢复默认动作，子进程还没停完时第二个信号会直接杀掉主进程。Electron 的处理器在主脚本第一次运行之后才装上，所以外壳在 `app.whenReady()` 之后再装自己的。Windows 上没有可接的 SIGTERM。

导出到用户选的位置的文件（`src/main/files.ts` 的 `saveAt`）先写在它旁边，写完整才换掉原来的；退出时等正在写的写完。

## Windows 差异

- 渲染器是 `efw.exe`。Windows 上没有 app 包，从仓库启动时要显示角色画面，config.json 必须写 `avatar_executable`。外壳连渲染器建的命名管道，经 `--agentic-complex-host-socket` 告诉它管道名。
- 用角色库（`character_catalog`）时，外壳启动只读 `current.json` 条目里的 `name`、`gender`、`render`、`vulkan_frame`、`worn_by`，包由渲染器自己打开；其余角色资料由 agentd 的 `GET /characters` 给，agentd 重启时外壳沿用上一次的回答。`vulkan_frame` 为假的角色在 Windows 上不渲染，和纯文字角色一样。
- 切角色：外壳给渲染器传 `--character-catalog <库>/current.json`，渲染器每次 `set_character` 时重读它，在进程内换角色，不重启；切到或切出纯文字角色时重启。当前角色的包变了（导入、删除动作或外观，换新版），外壳发带 `reload` 的 `set_character`：旧的一份画到新的一份就绪，再淡出淡入（各 0.2 秒）；载入失败才重启渲染器。
- 换角色不留空帧（两个系统相同，`hc_switch`）：旧角色照常画、动、说话，直到新角色完全就绪，连第一帧也在屏幕外画过；这时她手上的动作才结束（`character_switch`），她离开，她最后一帧的下一帧就是新角色。新角色 18 秒内没有就绪，或载入失败，旧角色原样留在桌面上。
- 提前加载：在角色页点一个头像，确认框还没打开，外壳就发 `prepare_character`（`character.prepare`），内容与 `set_character` 里的外观部分相同；渲染器在屏幕外把她做好，不作回答，agentd 不变。确认后，外观一样就用这一份，还没做完就等它做完。取消、离开页面、改点别人（不带 `id`，或换成那一位）、她被隐藏、渲染器断开连接，或 60 秒没有人用，这一份就释放。纯文字角色、正在显示的角色和换角色进行中不提前加载；加载失败不提示，确认后照常报告。圆环、控制台、对话和托盘没有确认这一步，切换时才加载。
- 来到和离开桌面（两个系统相同）：从菜单或页面隐藏她时，`set_visible` 带 `leave`，渲染器先画完她离开的效果（最多 0.5 秒），再隐藏窗口、处理后面的 `quit`。按快捷键隐藏，或因录屏、开会隐藏时不带它，马上消失。换成另一个角色时，旧角色离开、新角色出现用同样的效果；切到纯文字角色时，外壳在 `quit` 之前也发带 `leave` 的 `set_visible`，但不算她被隐藏。模型画不了这些效果，或**溶解和成形特效**关闭时，隐藏就是直接消失，换角色是淡出淡入（各 0.2 秒，最淡时仍看得见）。
- 用自己的模型做的外观是角色库里单独的一个包，`current.json` 的条目用 `worn_by` 写明归哪个角色，不列进角色。穿上它时渲染器载入这个包，外壳在与渲染器的消息里互换两个 id（`src/main/renderer/link.ts`），其余各处仍用角色的 id；渲染器自己连 agentd 时也用角色的 id，从包里 `character.json` 的 `origin.worn_by` 读到，所以她照常说话、做动作。agentd 从 `body_id` 得知现在是哪个身体，动作从那个包里取。载入失败时她换回自己的样子。
- 「录屏或共享屏幕时把她藏起来」（`hide_on_screen_capture`）有三档：`always`（macOS 默认）、`together`（只有 Windows 有，也是它的默认）、`never`。Windows 上改它经 `set_render` 的 `hide_on_capture` 马上生效；`together` 只在实时桌面协作共享屏幕期间排除她（`src/main/renderer/captures.ts`），渲染器确认之前遮住她；`never` 时整个协作期间都遮住她。「游戏日常」用 MaaEnd 时，不管选哪一档都排除她：它看着整个屏幕玩。
- 不带 `--config` 时的默认目录：支持目录 `%APPDATA%\local.agenticcomplex.companion`，agentd 状态目录 `%LOCALAPPDATA%\Agentic Complex\agentd`，页面日志 `%LOCALAPPDATA%\Agentic Complex\Logs`。
- Windows helper 用 Win32/UI Automation 实现全部 op 类别，包括按住说话（`ops_voice.cpp`）、电脑控制（`ops_control.cpp`）、辅助功能读取（`ops_uia.cpp`）和 OCR（`ops_ocr.cpp`）。
- 前台在放视频时，外壳用 `ax.video_rect` 问视频在窗口里的哪一块，她只让开那一块，两个系统相同，和「屏幕感知」开没开无关；她隐藏、锁屏或睡眠时不问。答 null 时按整扇窗算。Windows helper 只认 Chromium 内核的网页（Chrome、Edge、Electron 应用）：UI Automation 不区分视频和网页里别的方块，它用 IAccessible2 的标签名辨认。前台窗口是浏览器的，它先用 `browser.front_tab` 的同一套判断（`browser_private.h`）看浏览器给窗口起的名字：是无痕窗口或认不出时不找，答 null；找完前台换了窗口也答 null。
- 角色页预览走 C3 的 `preview` 消息，帧是共享纹理，句柄由 `native/win/preview.cpp` 复制过来；安装器和更新由 Velopack（`vpk pack`）生成，不签名。

## 给 helper 加 op

macOS（`app/helpers/mac`）：

1. 写好 op，加进 `Ops.handlers`。
2. 在 `protocol/C12-platform-helper/examples/ok-*.ndjson` 里写一条请求，`Tests/replay.py` 会发出它并核对回答；请求能碰到别的程序时，在 `aim` 里改成指向回放自己。回放按 `ops.json` 里每个 op 的 `platforms` 取 op 列表。
3. `ops.json` 改了时跑 `python3 -I protocol/tools/gen_all.py --write`，它重新生成 `OpTable.generated.swift` 和 Windows 的 `src/ops_table.generated.h`。

Windows（`app/helpers/windows`）：

1. 在 `src/ops_win32.cpp`（或新的 `src/*.cpp`，`build.bat` 全部编译）里写 `Outcome my_op(const json::Value& params)`。`params` 已通过 `ops.json` 的检查。返回 `success(result)` 或 `failure(code, message)`；错误码用 C12 的通用码或该 op 的 `errors`，消息里不放 op 读到的内容。
2. 加进 `find_handler` 的表。从此 `hello` 列出它；在此之前它回 `unsupported`。
3. 回放按 `ops.json` 里每个 op 的 `platforms` 取 op 列表。
4. `ops.json` 改了时用 `python3 -I protocol/tools/gen_all.py --write` 重新生成 `src/ops_table.generated.h`。
5. 碰 UI Automation 的 op 在 `src/uia.h` 的两个 MTA 线程上跑（一个读窗口、收事件，一个只读焦点）并自己设超时；打开监听或设备的 op 在回 `shutdown` 之前停掉。
