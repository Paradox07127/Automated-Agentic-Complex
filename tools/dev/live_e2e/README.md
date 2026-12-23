# 实时协作端到端实测

用真东西跑一遍屏幕协作并量出来：开发控制台起的真外壳（agentd、渲染器、helper）、真实实时模型（Mini）、本工具自建的目标窗口、在真协作栏里输入请求，结果从日志、agentd 的记录和目标窗口的辅助功能树独立读回。在 macOS 有人登录的桌面会话里跑；Windows 构建主机见下面「Windows 构建主机」。

```sh
bash tools/platform/gpu-lock.sh live-e2e \
  python3 -I tools/dev/live_e2e/run.py --scenario all --repeats 3 --out <输出目录> [--work <临时目录>]
```

`--scenario` 取 `open`、`ask`、`act-one`、`act-many`、`stop`、`ask-while-acting`、`yield`、`dormant-wake` 或 `all`。它会自己起、停开发控制台，所以开发控制台不能已经在跑（端口 `48780`、`48790` 和调试端口 `48797` 都要空着）。要在 gpu 锁下跑，并且后台运行；构建外壳和渲染器的那段时间另外持有 `private-build` 锁。

## 它启动什么、改什么

- 用 `swiftc` 编出两个小程序放进 `--work`：目标窗口 `LiveE2EFixture.app`（bundle id `local.live-e2e.fixture`，无 Dock 图标；窗口「Live E2E Fixture」里有 `Back`、`Next`、`Reset` 三个按钮、一个 Notes 输入框和大字的 `Step N of 12`；每次按键带时间写进自己的账本）和读回工具 `ax`（辅助功能树、前台应用、窗口列表，及按下外壳对话框的按钮）。
- 起 `tools/dev/dev_console.py --attention`，外壳参数加 `--remote-debugging-port=48797`（只听 127.0.0.1，运行结束即关）和 `--open-desktop-command=ring@20`（外壳启动 20 s 后用快捷键同一条路径打开轮盘）。
- 运行前把开发控制台的 `support/config.json` 改为 `live_provider` = `gpt-realtime-2.1-mini`、`live_scope` = `window` 并开 `screen_live`、`screen_reading`、`computer_use`、`screen_awareness`；把 `agentd-state/blacklist.json` 改为「只读允许名单」且名单里只有目标窗口，所以会话和代操作都看不到、碰不到别的窗口。两个文件的原样先存进 `--work/backup/`，结束时（包括失败）放回。

## 每个场景做什么

| 场景 | 做法 | 量什么 |
|---|---|---|
| open | 每次重启外壳；轮盘出现后在轮盘页面按数字键选「玩法」再选「协作」；首次说明框用辅助功能按「开始协作」 | 到协作栏窗口出现、文字就绪、agentd 会话开启的毫秒数；输入框和窗口焦点；目标窗口是否仍在前台 |
| ask | 栏里输入「这个窗口里有几个按钮？」回车 | 到受理、第一句可见文字、出声；回答是否与读回的按钮数（3，不含标题栏圆钮）一致 |
| act-one | 「点击 Next」 | 宣布行、首次派发、目标收到点击、核实、结果行；读回步数；有没有确认卡 |
| act-many | 「一直点击 Next，直到显示 Step 12 of 12」 | 核实步数、目标收到点击数、进度行数和时间、总用时、模型坏行与忽略行、最后读回步数 |
| stop | 同上，目标收到第三次点击后输入「等等」 | 「等等」回车到最后一次点击；之后又点了几次；会话是否仍开着；「等等」这一句的去向由谁定、耗时 |
| ask-while-acting | 同 act-many，目标收到第三次点击后输入「现在到第几步了？」回车 | 提问后目标又收到几次点击；最后读回的步数；提问回车到最后一次点击、到栏里出现回答（第一条点出步数的回答）的毫秒数；回答是否在操作结束（最后一次点击）之后；会话是否仍开着；这段时间的模型请求数；提问这一句的去向和分段。「操作没被打断」= 最后读回到第 12 步且提问后点击数 > 0。提问会取消操作时这里如实记「否」，不算工具出错 |
| yield | 同 act-many，目标收到第三次点击后，目标窗口自己把指针移到自己的空白角并点一次（模拟用户自己的输入）；目标窗口不在前台或那一点不归它时不发，记「未运行」 | 用户点击到她恢复点击的毫秒数（`poke_to_resume_ms`）、让开期间目标收到的点击数（`presses_while_yielding`）、多点次数（`extra_presses`）、最后读回的步数 |
| dormant-wake | 先点一下输入框（它保持焦点），空闲到会话待命，再等 10 s，然后在栏里按一次 Shift，再输入一句；10 s 内没醒就记下焦点和状态，改为点一下输入框 | 空闲到待命的秒数、待命时收到的帧和开流次数、按键唤醒与否、按键到醒来、到请求受理 |

一个请求算结束，要同时满足：`/live/state` 的 `phase` 是 `sharing`、`waiting` 或 `dormant`（agentd 的 `live/session.py` `_state`：没有请求在跑，也没有进度提示或卡片），并且栏里在回车之后出现了回答或结果（不是空、「发送中…」、进度行或卡片）。agentd 已空闲而栏里 10 s 都没有回答，也算结束，并记进备注。`phase` 是 `review` 或 `manual` 时栏里有卡片、输入框藏起来：本工具像提问的用户那样点卡片的按钮（代操作场景里点测试窗口的确认卡按「执行」，别的确认卡按「取消」，代填卡按「关闭」），记下卡片文字和按了什么，再接着等。

输入的文字没进到输入框时，先记下输入框（值、只读、禁用、是否显示、焦点在哪）、栏的状态行、`/live/state` 的 `phase` 和是否待命、桌面上哪个窗口有焦点，栏里有卡片就先按上面的规则答掉，再重试一次；还不行才记「未运行」。

每次还记：`/live/state` 的用量差（请求、输入 / 图像 / 缓存 / 输出 token）、`unknown` 结果、拒绝原因，以及这段时间 agentd 和外壳日志里所有 WARNING / ERROR 行。总预算 60 次模型请求，每次场景开始前按上限估算，超了就记「未运行：预算」。

## 没测到什么

- 除 `yield` 外，键盘鼠标不经过系统窗口服务。协作栏一直不是键盘窗口，所以「用户点协作栏让它成为键盘窗口」和提交时焦点交还的等待都没测到。
- 轮盘由外壳的启动参数打开，不是右键点角色。Windows 上不弹首次说明框，读回来自测试窗口自己写的状态文件。

## 规则

- 只操作自己建的目标窗口和开发控制台自己的窗口；不碰已安装的 `Agentic Complex.app`（端口 `48800`）和别的 app。
- 协作栏和轮盘的按键、点击、文字都通过 Chrome DevTools 协议直接发给外壳的那个页面，其他 app 收不到。点击目标窗口的只有被测的代操作本身，和 `yield` 的模拟用户点击：每次重复由目标窗口发一次系统级的指针移动和点击（Windows `SendInput`，macOS `CGEvent`），落在它自己的空白角，只在它在前台且那一点归它时才发。所以跑 `yield`（含 `all`）时别动桌面。
- 只截目标窗口（`screencapture -x -o -l <窗口号>`），不截整屏，不录屏。
- 不打印、不保存 API 密钥；只读 agentd 的 `ui-runtime.json` 来查 `/live/state`。
- 结束时用协作栏的「结束协作」结束会话，再按自己启动的进程号停开发控制台和目标窗口。
- 某个场景没法如实驱动（例如输入没进到栏里），就记「未运行」和原因，不拿别的东西顶替。

## Windows 构建主机

在 Mac 上，先对同一个任务做 `private/remote/winhost.py sync`、`build --target web`、`build --target electron`（默认任务名 `live-e2e`，都加 `--task live-e2e`），再：

```sh
python3 -I tools/dev/live_e2e/winrun.py --scenario all --repeats 3 --out <输出目录> [--wait-for-key <秒>] [--timeout <秒>]
```

`winrun.py` 经 winhost 的 W0 执行器在主机登录用户的控制台会话里跑 `run.py`，跑完把 `<任务>\e2e-out` 取回成 `<输出目录>/e2e-out`，最后一行是一个 JSON，带 `exit`、`left`（任务留下的进程数，必须是 0）和各场景结果。和 macOS 的不同：

- 目标窗口是 `fixture/fixture.cs`：Windows PowerShell 5.1 的 `Add-Type -OutputType WindowsApplication` 编成 `LiveE2EFixture.exe`（WinForms，按钮经 UI 自动化可「调用」），窗口的 app id 是 `livee2efixture.exe`。读回用它自己的账本和状态文件，截图由它自己画（`DrawToBitmap`）。
- 外壳由 `run.py` 按 `run --electron` 的方式直接起（`electron.exe app\electron --config ...`，测试用纯文字角色库，不起渲染器），结束时经调试端口 `Browser.close`，一分钟不退就结束它自己的进程树。
- 支持目录固定为 `<root>\shared\live-e2e-support`，跨运行、跨任务保留（`winhost.py clean` 不删它）。`config.json`、agentd 的屏蔽名单都写在这里，不恢复；首次说明框记为已同意。
- 协作专用的模型密钥由 agentd 用 DPAPI 存在这个目录的 agentd 状态里，只能由主机登录用户在控制台会话里保存。没有密钥时，打开轮盘、找到「协作」之后就停，记「未运行：没有实时模型密钥」。要保存一次：带 `--wait-for-key 900` 跑，在主机上打开这次外壳的设置「实时桌面协作」填 OpenAI API Key，保存后运行接着走；以后的运行都沿用它。

## 读报告

输出目录里有 `report.json`（每次重复的指标、栏里每次状态变化、journal 每一步、目标账本、读回树，以及各场景中位数）、`report.md`（每个场景一张表，最后列日志里的警告和错误）、`shots/`（每次结束时目标窗口的截图）和 `console.log`（开发控制台的输出）。

- 「回车 → …」的时间是本工具按下回车到协作栏页面里文字变化（页面时钟）或目标窗口账本的时间，同一台机器的墙钟；「提交 → …」取自 agentd 自己的计时（journal 结束步的 `timings_ms`）。
- 每个请求场景的表都有 agentd 自己的分段（`report.json` 每次重复的 `metrics` 里同名，`median` 里有各场景中位数）：「去向由谁定」是 journal `route` 步的 `by`（`local` 本地规则、`model` 路由模型、`fallback` 路由模型没给答案时用本地规则），「去向耗时 ms」是它的 `route_ms`（只有问过路由模型才有，否则「—」），中位数一栏写各取值的次数；「发出请求 → 首 token」是 `send_to_first_token`（发给模型到第一个 token），「提交 → 首 token」是 `request_to_first_token`（含取帧和排队），「提交 → 首次派发」「提交 → 核实」「提交 → 开始播放」是 `submit_to_first_action`、`submit_to_verified`、`submit_to_playback`。没有的记「—」。`stop` 和 `ask-while-acting` 的这些列取后一句（「等等」、提问）自己的请求。
- 「提交 → 开始播放」先取结束步的 `submit_to_playback`，没有时取 journal 在播放晚于请求结束时补写的 `playback` 步。「回车 → 开始出声」是回车之后 agentd 收到的第一个渲染器 `playback.started` 事件。开会话时本工具只读一次 agentd 的 `/diag/state` 的 `mouth_voice`（`voice`、`character_voice`、`muted`），写进 `report.json` 的 `speech`；agentd 能出声（有语音中继、角色有声线、没静音）时，每次结束后最多再等 10 s 播放回执。`report.md` 开头有一行「语音输出」：开或关、依据，以及多少次请求有播放回执。本工具不改语音设置；关着时这两列都是「—」。底模还没下载好时 `mouth_voice` 看起来是开的，但回复只显示不出声，表现为「开」而 0 次播放回执。
- 协作栏的状态每 50–100 ms 轮询一次进度，开窗类的毫秒数有这个粒度。
- `sessions` 是 agentd 的 `live session summary` 和外壳的 `collaboration ended` 行，可以和各场景的用量差对账。
